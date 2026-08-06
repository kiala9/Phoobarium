use crate::{
    db::{self, IncomingTrack, ScanRejection},
    error::{ApiError, ApiResult},
    lyrics,
    models::LibraryScanResult,
    rpc::BridgeRpc,
};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use rusqlite::Connection;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    fs::Metadata,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, UNIX_EPOCH},
};
use walkdir::WalkDir;

const INSPECTION_BATCH_SIZE: usize = 200;
const SUPPORTED_CANDIDATE_EXTENSIONS: &[&str] = &[
    "aac", "aif", "aiff", "alac", "ape", "cue", "dff", "dsf", "flac", "m4a", "m4b", "mp3", "mp4",
    "ogg", "opus", "tak", "tta", "wav", "wma", "wv",
];

#[derive(Debug, Clone)]
struct MediaCandidate {
    path: PathBuf,
    file_size: u64,
    modified_at: String,
}

pub struct LibraryScanner {
    database: Arc<Mutex<Connection>>,
    rpc: BridgeRpc,
    watcher: Mutex<Option<RecommendedWatcher>>,
    /// Roots with a watcher-triggered scan in flight, mapped to whether
    /// another pass was requested while it ran. Copying an album produces a
    /// stream of filesystem bursts; without this, each burst spawned another
    /// full reconciliation back-to-back and the commits monopolized the
    /// database connection for the whole copy.
    active_scans: Mutex<HashMap<String, bool>>,
}

pub fn schedule_reconcile(scanner: Arc<LibraryScanner>) {
    tauri::async_runtime::spawn(async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        while !scanner.backend_connected() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        if !scanner.backend_connected() {
            tracing::info!("startup media reconciliation deferred until the backend is available");
            return;
        }
        if let Err(error) = scanner.reconcile_all_roots().await {
            tracing::warn!(%error, "startup media reconciliation could not start");
        }
    });
}

impl LibraryScanner {
    pub fn new(database: Arc<Mutex<Connection>>, rpc: BridgeRpc) -> Arc<Self> {
        Arc::new(Self {
            database,
            rpc,
            watcher: Mutex::new(None),
            active_scans: Mutex::new(HashMap::new()),
        })
    }

    /// Runs a watcher-triggered scan for `root_id`, coalescing repeat
    /// requests: if a scan is already in flight, remember to run exactly one
    /// more pass after it finishes instead of stacking another task.
    fn spawn_coalesced_scan(self: &Arc<Self>, root_id: String) {
        {
            let mut active = self.active_scans.lock();
            if let Some(rerun) = active.get_mut(&root_id) {
                *rerun = true;
                return;
            }
            active.insert(root_id.clone(), false);
        }
        let scanner = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            loop {
                if let Err(error) = scanner.scan_root(&root_id).await {
                    tracing::warn!(
                        %error,
                        root_id = %root_id,
                        "filesystem reconciliation failed"
                    );
                }
                let rerun = {
                    let mut active = scanner.active_scans.lock();
                    match active.get_mut(&root_id) {
                        Some(rerun) if *rerun => {
                            *rerun = false;
                            true
                        }
                        _ => {
                            active.remove(&root_id);
                            false
                        }
                    }
                };
                if !rerun {
                    break;
                }
            }
        });
    }

    pub async fn scan_root(&self, root_id: &str) -> ApiResult<LibraryScanResult> {
        let (record, generation_id) = {
            let database = self.database.lock();
            let record = db::get_library_root(&database, root_id)?
                .ok_or_else(|| ApiError::not_found(format!("unknown library root: {root_id}")))?;
            if !record.root.enabled {
                return Err(ApiError::invalid("the selected library root is disabled"));
            }
            let generation_id = db::begin_scan_generation(&database, root_id)?;
            (record, generation_id)
        };

        // #region agent log
        let dbg_scan_started = std::time::Instant::now();
        crate::debuglog::log(
            "H-B",
            "scanner.rs:scan_root",
            "scan_root begin",
            serde_json::json!({ "rootId": root_id, "generationId": generation_id }),
        );
        // #endregion

        let root_path = record.path.clone();
        let candidates =
            match tauri::async_runtime::spawn_blocking(move || enumerate_media(&root_path)).await {
                Ok(Ok(candidates)) => candidates,
                Ok(Err(error)) => {
                    self.fail_scan(&generation_id, root_id, &error)?;
                    return Err(error);
                }
                Err(error) => {
                    let error = ApiError::new("library_scan_failed", error.to_string());
                    self.fail_scan(&generation_id, root_id, &error)?;
                    return Err(error);
                }
            };
        let discovered_files = candidates.len() as u64;
        let (cached, cached_rejections) = {
            let database = self.database.lock();
            (
                db::cached_tracks_for_root(&database, root_id)?,
                db::cached_rejections_for_root(&database, root_id)?,
            )
        };
        let candidate_by_path = candidates
            .iter()
            .map(|candidate| (normalized_path(&candidate.path), candidate))
            .collect::<HashMap<_, _>>();
        let cached_stamps = cached
            .iter()
            .map(|track| {
                (
                    normalized_path(Path::new(&track.path)),
                    (track.file_size, track.modified_at.clone()),
                )
            })
            .collect::<HashMap<_, _>>();
        let rejected_stamps = cached_rejections
            .iter()
            .map(|rejection| {
                (
                    rejection.path_key.clone(),
                    (
                        Some(rejection.file_size),
                        Some(rejection.modified_at.clone()),
                    ),
                )
            })
            .collect::<HashMap<_, _>>();
        let mut known_stamps = rejected_stamps.clone();
        known_stamps.extend(cached_stamps.clone());
        let cached_track_count = cached.len() as u64;
        let removed_cached_path = cached_stamps
            .keys()
            .any(|path| !candidate_by_path.contains_key(path));
        let removed_rejected_path = rejected_stamps
            .keys()
            .any(|path| !candidate_by_path.contains_key(path));
        let changed_paths = candidates
            .iter()
            .filter(|candidate| {
                known_stamps
                    .get(&normalized_path(&candidate.path))
                    .is_none_or(|(size, modified)| {
                        *size != Some(candidate.file_size)
                            || modified.as_deref() != Some(candidate.modified_at.as_str())
                    })
            })
            .map(|candidate| normalized_path(&candidate.path))
            .collect::<HashSet<_>>();
        let unchanged = cached
            .into_iter()
            .filter(|track| {
                let path = normalized_path(Path::new(&track.path));
                candidate_by_path.contains_key(&path) && !changed_paths.contains(&path)
            })
            .collect::<Vec<_>>();
        let mut inspected: Vec<IncomingTrack> = Vec::new();
        let changed_candidates = candidates
            .iter()
            .filter(|candidate| changed_paths.contains(&normalized_path(&candidate.path)))
            .collect::<Vec<_>>();

        tracing::info!(
            root_id,
            discovered_files,
            cached_tracks = cached_track_count,
            cached_rejections = cached_rejections.len(),
            changed_files = changed_candidates.len(),
            removed_cached_path,
            removed_rejected_path,
            "prepared managed-library reconciliation"
        );

        if changed_candidates.is_empty() && !removed_cached_path && !removed_rejected_path {
            let rejected_files = cached_rejections.len() as u64;
            db::complete_unchanged_root_scan(
                &self.database.lock(),
                &generation_id,
                root_id,
                discovered_files,
                cached_track_count,
                rejected_files,
            )?;
            tracing::info!(
                root_id,
                cached_tracks = cached_track_count,
                "managed-library reconciliation reused the persistent cache"
            );
            // #region agent log
            crate::debuglog::log(
                "H-B",
                "scanner.rs:scan_root",
                "scan_root end (cache reused)",
                serde_json::json!({
                    "rootId": root_id,
                    "generationId": generation_id,
                    "totalMs": dbg_scan_started.elapsed().as_millis() as u64,
                }),
            );
            // #endregion
            return Ok(LibraryScanResult {
                generation_id,
                root_id: root_id.into(),
                state: "completed".into(),
                discovered_files,
                imported_tracks: cached_track_count,
                rejected_files,
                message: Some("persistent metadata cache reused".into()),
            });
        }

        if !changed_candidates.is_empty() && !self.rpc.is_connected() {
            let error = ApiError::new(
                "backend_not_ready",
                "the managed foobar2000 backend is offline; scan was not committed",
            );
            self.fail_scan(&generation_id, root_id, &error)?;
            return Err(error);
        }

        for batch in changed_candidates.chunks(INSPECTION_BATCH_SIZE) {
            // #region agent log
            let dbg_batch_started = std::time::Instant::now();
            // #endregion
            let result = match self
                .rpc
                .call_with_timeout(
                    "media.inspectPaths",
                    json!({
                        "paths": batch
                            .iter()
                            .map(|candidate| candidate.path.to_string_lossy())
                            .collect::<Vec<_>>()
                    }),
                    Duration::from_secs(30),
                )
                .await
            {
                Ok(result) => result,
                Err(error) => {
                    self.fail_scan(&generation_id, root_id, &error)?;
                    return Err(error);
                }
            };
            // #region agent log
            crate::debuglog::log(
                "H-C",
                "scanner.rs:inspectPaths",
                "inspect batch finished",
                serde_json::json!({
                    "rootId": root_id,
                    "batchSize": batch.len(),
                    "rpcMs": dbg_batch_started.elapsed().as_millis() as u64,
                }),
            );
            // #endregion
            let parsed = serde_json::from_value::<Vec<IncomingTrack>>(result.clone())
                .or_else(|_| {
                    result
                        .get("tracks")
                        .cloned()
                        .ok_or_else(|| {
                            serde_json::Error::io(std::io::Error::other("missing tracks"))
                        })
                        .and_then(serde_json::from_value)
                })
                .map_err(|error| {
                    ApiError::new(
                        "bridge_payload_invalid",
                        format!("media.inspectPaths returned invalid tracks: {error}"),
                    )
                });
            let mut tracks = match parsed {
                Ok(tracks) => tracks,
                Err(error) => {
                    self.fail_scan(&generation_id, root_id, &error)?;
                    return Err(error);
                }
            };
            for track in &mut tracks {
                if let Some(candidate) =
                    candidate_by_path.get(&normalized_path(Path::new(&track.path)))
                {
                    track.file_size = Some(candidate.file_size);
                    track.modified_at = Some(candidate.modified_at.clone());
                }
            }
            lyrics::enrich_tracks(&mut tracks);
            inspected.append(&mut tracks);
        }

        let accepted_paths = unchanged
            .iter()
            .chain(inspected.iter())
            .map(|track| normalized_path(Path::new(&track.path)))
            .collect::<HashSet<_>>();
        let rejections = candidates
            .iter()
            .filter_map(|candidate| {
                let path_key = normalized_path(&candidate.path);
                (!accepted_paths.contains(&path_key)).then_some(ScanRejection {
                    path_key,
                    file_size: candidate.file_size,
                    modified_at: candidate.modified_at.clone(),
                })
            })
            .collect::<Vec<_>>();
        let rejected_files = rejections.len() as u64;
        // #region agent log
        let dbg_before_lock = std::time::Instant::now();
        let mut dbg_database_guard = self.database.lock();
        let dbg_lock_wait_ms = dbg_before_lock.elapsed().as_millis() as u64;
        let dbg_commit_started = std::time::Instant::now();
        let dbg_commit_result = db::commit_root_scan(
            &mut dbg_database_guard,
            &generation_id,
            root_id,
            &inspected,
            &unchanged,
            &rejections,
            discovered_files,
            rejected_files,
        );
        drop(dbg_database_guard);
        crate::debuglog::log(
            "H-A",
            "scanner.rs:commit_root_scan",
            "incremental commit finished",
            serde_json::json!({
                "rootId": root_id,
                "generationId": generation_id,
                "changedTracksWritten": inspected.len(),
                "membershipOnlyTracks": unchanged.len(),
                "changedFiles": changed_paths.len(),
                "rejections": rejections.len(),
                "lockWaitMs": dbg_lock_wait_ms,
                "commitHeldLockMs": dbg_commit_started.elapsed().as_millis() as u64,
                "scanTotalMs": dbg_scan_started.elapsed().as_millis() as u64,
                "ok": dbg_commit_result.is_ok(),
            }),
        );
        let imported_tracks = dbg_commit_result?;
        // #endregion
        Ok(LibraryScanResult {
            generation_id,
            root_id: root_id.into(),
            state: "completed".into(),
            discovered_files,
            imported_tracks,
            rejected_files,
            message: None,
        })
    }

    pub fn backend_connected(&self) -> bool {
        self.rpc.is_connected()
    }

    pub async fn reconcile_all_roots(&self) -> ApiResult<()> {
        let roots = db::list_library_roots(&self.database.lock())?;
        for root in roots.into_iter().filter(|root| root.enabled) {
            if let Err(error) = self.scan_root(&root.id).await {
                tracing::warn!(
                    %error,
                    root_id = %root.id,
                    "startup media reconciliation failed"
                );
            }
        }
        Ok(())
    }

    fn fail_scan(&self, generation_id: &str, root_id: &str, error: &ApiError) -> ApiResult<()> {
        db::fail_scan_generation(
            &self.database.lock(),
            generation_id,
            root_id,
            &error.to_string(),
        )
    }

    pub fn refresh_watchers(self: &Arc<Self>) -> ApiResult<()> {
        let roots = db::list_library_root_records(&self.database.lock())?;
        let scanner = Arc::clone(self);
        let (sender, receiver) = std::sync::mpsc::channel::<notify::Result<notify::Event>>();
        let mut watcher = notify::recommended_watcher(move |event| {
            let _ = sender.send(event);
        })
        .map_err(|error| ApiError::new("library_watch_failed", error.to_string()))?;
        for record in roots.iter().filter(|record| record.root.enabled) {
            watcher
                .watch(&record.path, RecursiveMode::Recursive)
                .map_err(|error| {
                    ApiError::new(
                        "library_watch_failed",
                        format!("could not watch {}: {error}", record.path.display()),
                    )
                })?;
        }
        *self.watcher.lock() = Some(watcher);

        // #region agent log
        crate::debuglog::log(
            "H-B",
            "scanner.rs:refresh_watchers",
            "filesystem watcher installed",
            serde_json::json!({
                "watchedRoots": roots.iter().filter(|record| record.root.enabled).count(),
                "paths": roots
                    .iter()
                    .filter(|record| record.root.enabled)
                    .map(|record| record.path.display().to_string())
                    .collect::<Vec<_>>(),
            }),
        );
        let dbg_last_event_log = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        // #endregion

        std::thread::spawn(move || {
            while let Ok(event) = receiver.recv() {
                // #region agent log
                {
                    let now_ms = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|duration| duration.as_millis() as u64)
                        .unwrap_or(0);
                    let last = dbg_last_event_log.load(std::sync::atomic::Ordering::Relaxed);
                    if now_ms.saturating_sub(last) >= 1_000 {
                        dbg_last_event_log.store(now_ms, std::sync::atomic::Ordering::Relaxed);
                        crate::debuglog::log(
                            "H-B",
                            "scanner.rs:watcher",
                            "raw fs event received",
                            serde_json::json!({
                                "isErr": event.is_err(),
                                "kind": event
                                    .as_ref()
                                    .map(|inner| format!("{:?}", inner.kind))
                                    .unwrap_or_else(|error| format!("error: {error}")),
                            }),
                        );
                    }
                }
                // #endregion
                if event.is_err() {
                    continue;
                }
                // Coalesce a burst of filesystem events into one incremental
                // reconciliation pass. The scan itself is generation-atomic.
                std::thread::sleep(Duration::from_millis(700));
                while receiver.try_recv().is_ok() {}
                let roots = match db::list_library_root_records(&scanner.database.lock()) {
                    Ok(roots) => roots,
                    Err(error) => {
                        tracing::warn!(%error, "could not load roots after filesystem event");
                        continue;
                    }
                };
                // #region agent log
                crate::debuglog::log(
                    "H-B",
                    "scanner.rs:watcher",
                    "fs event burst -> spawning scan_root for enabled roots",
                    serde_json::json!({
                        "enabledRoots": roots.iter().filter(|root| root.root.enabled).count(),
                    }),
                );
                // #endregion
                for root in roots.into_iter().filter(|root| root.root.enabled) {
                    scanner.spawn_coalesced_scan(root.root.id);
                }
            }
        });
        Ok(())
    }
}

fn enumerate_media(root: &Path) -> ApiResult<Vec<MediaCandidate>> {
    if !root.is_dir() {
        return Err(ApiError::new(
            "library_root_unavailable",
            format!("media root is unavailable: {}", root.display()),
        ));
    }
    let mut paths = Vec::new();
    let mut sidecars = HashMap::<String, Vec<(String, u64, String)>>::new();
    for entry in WalkDir::new(root).follow_links(false) {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                tracing::warn!(%error, root = %root.display(), "skipping unreadable media path");
                continue;
            }
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let extension = entry
            .path()
            .extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase);
        if extension
            .as_deref()
            .is_some_and(|extension| SUPPORTED_CANDIDATE_EXTENSIONS.contains(&extension))
        {
            let path = entry.into_path();
            match std::fs::metadata(&path) {
                Ok(metadata) => paths.push(MediaCandidate {
                    file_size: metadata.len(),
                    modified_at: modified_stamp(&metadata),
                    path,
                }),
                Err(error) => {
                    tracing::warn!(%error, path = %path.display(), "skipping unreadable media metadata");
                }
            }
        } else if extension
            .as_deref()
            .is_some_and(|extension| matches!(extension, "lrc" | "txt"))
        {
            let path = entry.into_path();
            match std::fs::metadata(&path) {
                Ok(metadata) => sidecars.entry(sidecar_identity(&path)).or_default().push((
                    extension.unwrap_or_default(),
                    metadata.len(),
                    modified_stamp(&metadata),
                )),
                Err(error) => {
                    tracing::warn!(%error, path = %path.display(), "skipping unreadable lyrics sidecar metadata");
                }
            }
        }
    }
    for candidate in &mut paths {
        if let Some(stamps) = sidecars.get_mut(&sidecar_identity(&candidate.path)) {
            stamps.sort();
            for (extension, size, modified) in stamps.iter() {
                candidate
                    .modified_at
                    .push_str(&format!("|{extension}:{size}:{modified}"));
            }
        }
    }
    paths.sort_by(|left, right| {
        left.path
            .to_string_lossy()
            .to_lowercase()
            .cmp(&right.path.to_string_lossy().to_lowercase())
    });
    Ok(paths)
}

fn sidecar_identity(path: &Path) -> String {
    normalized_path(&path.with_extension(""))
}

fn normalized_path(path: &Path) -> String {
    normalized_path_text(&path.to_string_lossy())
}

fn normalized_path_text(path: &str) -> String {
    let mut normalized = path.trim().replace('\\', "/");

    if normalized
        .get(.."file://".len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        normalized.drain(.."file://".len());
        if normalized.starts_with('/') && is_drive_path(&normalized[1..]) {
            normalized.remove(0);
        } else if !is_drive_path(&normalized) && !normalized.starts_with('/') {
            normalized.insert_str(0, "//");
        }
    }

    if normalized
        .get(.."//?/UNC/".len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
    {
        normalized.replace_range(.."//?/UNC/".len(), "//");
    } else if normalized.starts_with("//?/") {
        normalized.drain(.."//?/".len());
    }

    normalized.to_lowercase()
}

fn is_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn modified_stamp(metadata: &Metadata) -> String {
    metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{enumerate_media, normalized_path_text};

    #[test]
    fn media_lookup_key_matches_windows_and_foobar_locations() {
        let expected = "e:/music/album/track.flac";
        assert_eq!(
            normalized_path_text(r"\\?\E:\MUSIC\Album\Track.flac"),
            expected
        );
        assert_eq!(
            normalized_path_text(r"file://E:\MUSIC\Album\Track.flac"),
            expected
        );
        assert_eq!(
            normalized_path_text("file:///E:/MUSIC/Album/Track.flac"),
            expected
        );
        assert_eq!(normalized_path_text(r"E:\MUSIC\Album\Track.flac"), expected);
    }

    #[test]
    fn media_lookup_key_preserves_unc_identity() {
        let expected = "//server/share/album/track.flac";
        assert_eq!(
            normalized_path_text(r"\\?\UNC\SERVER\Share\Album\Track.flac"),
            expected
        );
        assert_eq!(
            normalized_path_text(r"file://SERVER\Share\Album\Track.flac"),
            expected
        );
        assert_eq!(
            normalized_path_text(r"\\SERVER\Share\Album\Track.flac"),
            expected
        );
    }

    #[test]
    fn lyrics_sidecar_changes_media_cache_fingerprint() {
        let directory = std::env::temp_dir().join(format!(
            "phoobarium-scan-sidecar-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let media = directory.join("Artist - title.flac");
        std::fs::write(&media, b"audio").unwrap();
        let before = enumerate_media(&directory).unwrap();

        std::fs::write(media.with_extension("lrc"), b"[00:01.00]line").unwrap();
        let after = enumerate_media(&directory).unwrap();

        assert_eq!(before.len(), 1);
        assert_eq!(after.len(), 1);
        assert_ne!(before[0].modified_at, after[0].modified_at);
        assert!(after[0].modified_at.contains("|lrc:"));

        std::fs::remove_dir_all(directory).unwrap();
    }
}
