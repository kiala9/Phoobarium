use crate::{
    backend,
    db::{self, IncomingTrack, MigrationPlaylistInput},
    error::{ApiError, ApiResult},
    foobar, lyrics,
    models::{MigrationInspection, MigrationStatus, PlaylistSummary},
    pipe,
    rpc::BridgeRpc,
    scanner::LibraryScanner,
    session::{AppPaths, SessionDescriptor},
};
use parking_lot::Mutex;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::AppHandle;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackPage {
    #[serde(default)]
    snapshot_id: Option<String>,
    #[serde(default)]
    tracks: Vec<IncomingTrack>,
    #[serde(default)]
    items: Vec<IncomingTrack>,
    #[serde(default)]
    next_cursor: Option<u64>,
    #[serde(default)]
    complete: bool,
    #[serde(default, rename = "total")]
    _total: u64,
}

impl TrackPage {
    fn take_tracks(mut self) -> Vec<IncomingTrack> {
        if self.tracks.is_empty() {
            self.items
        } else {
            std::mem::take(&mut self.tracks)
        }
    }
}

pub async fn inspect(
    source_path: Option<String>,
    managed_executable: PathBuf,
) -> ApiResult<MigrationInspection> {
    let Some(source_path) = source_path else {
        return Ok(MigrationInspection {
            available: false,
            source_path: None,
            bridge_connected: false,
            requires_temporary_bridge: false,
            estimated_track_count: None,
            playlist_count: None,
            message: "未发现可迁移的旧 foobar2000。".into(),
        });
    };
    let source = foobar::validate_executable(&source_path)?;
    let same_as_managed = managed_executable.is_file()
        && source.canonicalize().ok() == managed_executable.canonicalize().ok();
    if same_as_managed {
        return Ok(MigrationInspection {
            available: false,
            source_path: Some(source.to_string_lossy().into_owned()),
            bridge_connected: false,
            requires_temporary_bridge: false,
            estimated_track_count: None,
            playlist_count: None,
            message: "当前路径是 Phoobarium 私有后端，不需要迁移。".into(),
        });
    }
    let component = foobar::bridge_component_destination(&source)?;
    Ok(MigrationInspection {
        available: true,
        source_path: Some(source.to_string_lossy().into_owned()),
        bridge_connected: false,
        requires_temporary_bridge: true,
        estimated_track_count: None,
        playlist_count: None,
        message: if component.is_file() {
            "迁移会临时替换旧 Bridge、重启旧 foobar，完成后恢复原组件；旧配置不会改动。".into()
        } else {
            "迁移会临时安装 Bridge 并重启旧 foobar，完成后移除临时组件；旧配置不会改动。".into()
        },
    })
}

pub fn start(
    app: AppHandle,
    paths: AppPaths,
    app_version: String,
    database: Arc<Mutex<Connection>>,
    scanner: Arc<LibraryScanner>,
    source_path: Option<String>,
    confirmed: bool,
) -> ApiResult<MigrationStatus> {
    if !confirmed {
        return Err(ApiError::invalid(
            "legacy migration requires explicit confirmation",
        ));
    }
    let source_path =
        source_path.ok_or_else(|| ApiError::not_found("legacy foobar2000 was not configured"))?;
    let source = foobar::validate_executable(&source_path)?;
    let status = db::create_migration_run(&database.lock(), Some(&source.to_string_lossy()))?;
    let migration_id = status
        .id
        .clone()
        .ok_or_else(|| ApiError::new("migration_error", "migration id was not created"))?;
    tauri::async_runtime::spawn(async move {
        match run_temporary_legacy(
            app,
            paths,
            app_version,
            database.clone(),
            source,
            &migration_id,
        )
        .await
        {
            Ok(()) => {
                if let Err(error) = scanner.refresh_watchers() {
                    tracing::warn!(%error, "could not refresh imported media roots");
                }
                if scanner.backend_connected() {
                    let roots = db::list_library_roots(&database.lock()).unwrap_or_default();
                    for root in roots
                        .into_iter()
                        .filter(|root| root.state == "pending_scan")
                    {
                        if let Err(error) = scanner.scan_root(&root.id).await {
                            tracing::warn!(
                                %error,
                                root_id = %root.id,
                                "post-migration verification scan failed"
                            );
                        }
                    }
                }
            }
            Err(error) => {
                tracing::error!(%error, migration_id, "foobar migration failed");
                if let Err(update_error) =
                    db::fail_migration(&database.lock(), &migration_id, &error.to_string())
                {
                    tracing::error!(
                        %update_error,
                        migration_id,
                        "could not persist migration failure"
                    );
                }
            }
        }
    });
    Ok(status)
}

async fn run_temporary_legacy(
    app: AppHandle,
    paths: AppPaths,
    app_version: String,
    database: Arc<Mutex<Connection>>,
    source: PathBuf,
    migration_id: &str,
) -> ApiResult<()> {
    request_legacy_exit(&source);
    let exit_deadline = Instant::now() + Duration::from_secs(5);
    while !backend::managed_process_ids(&source).is_empty() && Instant::now() < exit_deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let remaining_processes = backend::managed_process_ids(&source);
    if !remaining_processes.is_empty() {
        return Err(ApiError::new(
            "migration_source_stop_blocked",
            format!(
                "旧 foobar2000 仍在运行，拒绝替换已加载的 Bridge（进程：{}）",
                remaining_processes
                    .iter()
                    .map(u32::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        ));
    }
    let bridge_install = foobar::install_bridge_at(&app, &source, true)?;
    let descriptor = SessionDescriptor::create_legacy_migration(&app_version);
    let session_file = paths
        .session_file
        .with_file_name(format!("migration-{migration_id}.json"));
    if let Err(error) = descriptor.write(&session_file) {
        if let Err(restore_error) = restore_bridge_with_retry(&bridge_install).await {
            return Err(ApiError::new(
                "migration_bridge_restore_failed",
                format!(
                    "could not create the migration session ({error}); the previous Bridge also could not be restored: {restore_error}"
                ),
            ));
        }
        return Err(error);
    }
    let rpc = BridgeRpc::new();
    let shutdown = Arc::new(AtomicBool::new(false));
    pipe::spawn_migration_endpoint(descriptor.clone(), rpc.clone(), shutdown.clone());

    let mut child = match launch_legacy(&source, &session_file, &descriptor.backend_instance_id) {
        Ok(child) => child,
        Err(error) => {
            let _ = restore_bridge_with_retry(&bridge_install).await;
            let _ = std::fs::remove_file(&session_file);
            return Err(error);
        }
    };
    let connect_deadline = Instant::now() + Duration::from_secs(20);
    while !rpc.is_connected() && Instant::now() < connect_deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let result = if rpc.is_connected() {
        run(database, rpc, migration_id).await
    } else {
        Err(ApiError::new(
            "migration_bridge_timeout",
            "temporary Bridge did not connect to the migration pipe",
        ))
    };

    shutdown.store(true, Ordering::Release);
    let stop_result = stop_legacy_child(&source, &mut child).await;
    let restore_result = restore_bridge_with_retry(&bridge_install).await;
    let _ = std::fs::remove_file(&session_file);
    if let Err(error) = restore_result {
        return Err(ApiError::new(
            "migration_bridge_restore_failed",
            format!("migration finished but the old Bridge could not be restored: {error}"),
        ));
    }
    if let Err(error) = stop_result {
        if result.is_ok() {
            return Err(error);
        }
        tracing::warn!(%error, "legacy foobar process cleanup failed after migration error");
    }
    result
}

async fn restore_bridge_with_retry(install: &foobar::BridgeInstallResult) -> ApiResult<()> {
    let mut last_error = None;
    for attempt in 0..10 {
        match foobar::restore_bridge_component(install) {
            Ok(()) => return Ok(()),
            Err(error) => last_error = Some(error),
        }
        if attempt < 9 {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }
    Err(last_error.unwrap_or_else(|| {
        ApiError::new(
            "migration_bridge_restore_failed",
            "the temporary Bridge could not be restored",
        )
    }))
}

async fn stop_legacy_child(executable: &Path, child: &mut Child) -> ApiResult<()> {
    request_legacy_exit(executable);
    let stop_deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < stop_deadline {
        if child.try_wait()?.is_some() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if child.try_wait()?.is_none() {
        child.kill()?;
        let _ = child.wait();
    }
    Ok(())
}

fn request_legacy_exit(executable: &Path) {
    let mut command = Command::new(executable);
    command.arg("/exit");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = command.spawn();
}

fn launch_legacy(
    executable: &Path,
    session_file: &Path,
    backend_instance_id: &str,
) -> ApiResult<Child> {
    let mut command = Command::new(executable);
    command
        .arg("/hide")
        .env("PHOOBARIUM_SESSION_FILE", session_file)
        .env("PHOOBARIUM_BACKEND_INSTANCE_ID", backend_instance_id);
    if let Some(parent) = executable.parent() {
        command.current_dir(parent);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn().map_err(|error| {
        ApiError::new(
            "migration_source_start_failed",
            format!("could not start legacy foobar2000: {error}"),
        )
    })
}

async fn run(
    database: Arc<Mutex<Connection>>,
    rpc: BridgeRpc,
    migration_id: &str,
) -> ApiResult<()> {
    let roots_value = rpc
        .call_with_timeout("library.getRoots", json!({}), Duration::from_secs(30))
        .await?;
    let roots = parse_roots(&roots_value);
    ensure_not_cancelled(&database, migration_id)?;

    let first = rpc
        .call_with_timeout("library.beginSnapshot", json!({}), Duration::from_secs(30))
        .await?;
    let first_page = parse_page(first)?;
    let snapshot_id = first_page
        .snapshot_id
        .clone()
        .ok_or_else(|| ApiError::new("migration_payload_invalid", "snapshot id is missing"))?;
    let mut cursor = first_page.next_cursor;
    let mut complete = first_page.complete;
    let mut tracks = first_page.take_tracks();
    while !complete {
        ensure_not_cancelled(&database, migration_id)?;
        let page = parse_page(
            rpc.call_with_timeout(
                "library.getPage",
                json!({
                    "snapshotId": snapshot_id,
                    "cursor": cursor.unwrap_or(tracks.len() as u64),
                    "limit": 500
                }),
                Duration::from_secs(30),
            )
            .await?,
        )?;
        cursor = page.next_cursor;
        complete = page.complete;
        tracks.extend(page.take_tracks());
    }
    lyrics::enrich_tracks(&mut tracks);

    let playlist_summaries = parse_playlists(
        rpc.call_with_timeout("playlist.list", json!({}), Duration::from_secs(30))
            .await?,
    )?;
    let mut playlists = Vec::with_capacity(playlist_summaries.len());
    for (source_index, summary) in playlist_summaries.into_iter().enumerate() {
        ensure_not_cancelled(&database, migration_id)?;
        let mut cursor = Some(0_u64);
        let mut complete = false;
        let mut items = Vec::new();
        while !complete {
            let page = parse_page(
                rpc.call_with_timeout(
                    "playlist.getItems",
                    json!({
                        "playlistId": summary.id,
                        "cursor": cursor.unwrap_or(items.len() as u64),
                        "limit": 500
                    }),
                    Duration::from_secs(30),
                )
                .await?,
            )?;
            cursor = page.next_cursor;
            complete = page.complete;
            items.extend(page.take_tracks());
        }
        playlists.push(MigrationPlaylistInput {
            source_index: source_index as u32,
            name: summary.name,
            items,
        });
    }

    ensure_not_cancelled(&database, migration_id)?;
    db::stage_migration(
        &mut database.lock(),
        migration_id,
        &roots,
        &tracks,
        &playlists,
    )?;
    ensure_not_cancelled(&database, migration_id)?;
    db::commit_migration(&mut database.lock(), migration_id)?;
    Ok(())
}

fn ensure_not_cancelled(database: &Arc<Mutex<Connection>>, migration_id: &str) -> ApiResult<()> {
    let status = db::get_migration_status(&database.lock(), migration_id)?;
    if matches!(status.state, crate::models::MigrationLifecycle::Cancelled) {
        Err(ApiError::new(
            "migration_cancelled",
            "migration was cancelled",
        ))
    } else {
        Ok(())
    }
}

fn parse_page(value: Value) -> ApiResult<TrackPage> {
    serde_json::from_value(value.clone())
        .or_else(|_| {
            value
                .get("page")
                .cloned()
                .ok_or_else(|| serde_json::Error::io(std::io::Error::other("missing page")))
                .and_then(serde_json::from_value)
        })
        .map_err(|error| {
            ApiError::new(
                "migration_payload_invalid",
                format!("Bridge returned an invalid page: {error}"),
            )
        })
}

fn parse_playlists(value: Value) -> ApiResult<Vec<PlaylistSummary>> {
    serde_json::from_value(value.clone())
        .or_else(|_| {
            value
                .get("playlists")
                .cloned()
                .ok_or_else(|| serde_json::Error::io(std::io::Error::other("missing playlists")))
                .and_then(serde_json::from_value)
        })
        .map_err(|error| {
            ApiError::new(
                "migration_payload_invalid",
                format!("Bridge returned invalid playlists: {error}"),
            )
        })
}

fn parse_roots(value: &Value) -> Vec<String> {
    let values = value
        .get("roots")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
        .cloned()
        .unwrap_or_default();
    values
        .into_iter()
        .filter_map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .or_else(|| value.get("path").and_then(Value::as_str).map(str::to_owned))
        })
        .collect()
}
