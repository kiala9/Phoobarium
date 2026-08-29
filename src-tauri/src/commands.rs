use crate::{
    artwork, cache_admin, db, equalizer_presets,
    error::{ApiError, ApiResult},
    foobar::{self, BridgeInstallResult, NativeUiResult},
    heartbeat, lyrics,
    models::{
        AlbumPage, ArtistPage, AudioNativePreferencesResult, AudioSettings,
        AudioSettingsApplyResult, AudioSpectrum, BackendDiagnostics, BackendInstallResult,
        BackendRepairResult, BackendStatus, BootstrapPayload, BridgeStatus, CacheDiagnostics,
        CacheOperationResult, DatabaseHealthSnapshot, FoobarDiscovery, HomeSection, LibraryPage,
        LibraryRoot, LibraryScanResult, LibrarySummary, LibraryTrackLocation, LyricsPayload,
        MigrationInspection, MigrationStatus, Palette, PlaybackContext, PlaybackLastSession,
        PlaybackProgressRecord, PlaybackResumeItem, PlaybackResumeRecord, PlaybackSource,
        PlaybackStatus, PlayerCommand, PlayerState, PlaylistItemsPage, PlaylistSummary, QueuePage,
        QueuePayload, QueueSettings, TopArtistItem, Track,
    },
    pipe, scanner,
    state::AppState,
};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use tauri::{AppHandle, Emitter, State};

const DEFAULT_PAGE_LIMIT: u32 = 50;
const MAX_PAGE_LIMIT: u32 = 500;
const BRIDGE_QUEUE_CHUNK_SIZE: usize = 500;
const BRIDGE_QUEUE_RPC_TIMEOUT: Duration = Duration::from_secs(30);
const CURRENT_PRESERVING_QUEUE_CAPABILITY: &str = "player.queue.current-preserving-replace";

#[tauri::command]
pub fn get_app_bootstrap(state: State<'_, AppState>) -> ApiResult<BootstrapPayload> {
    let database = state.database.lock();
    let library = db::summary(&database)?;
    let recently_added = db::list_tracks(&database, "recent", None, 0, 6)?.items;
    let favorites = db::list_tracks(&database, "favorites", None, 0, 6)?.items;
    let quiet_hours = db::search_tracks(&database, "Quiet", 0, 6, "tracks")?.items;
    drop(database);
    let configured_foobar_path = state
        .settings
        .read()
        .foobar_path
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned());

    Ok(BootstrapPayload {
        app: state.app_info(),
        player: state.player.lock().clone(),
        bridge: state.pipe.bridge.read().clone(),
        backend: state.backend.status(),
        library,
        library_roots: db::list_library_roots(&state.database.lock())?,
        home_sections: vec![
            HomeSection {
                id: "recently-added".into(),
                title: "Recently added".into(),
                subtitle: Some("Fresh arrivals in your library".into()),
                items: recently_added,
            },
            HomeSection {
                id: "favorites".into(),
                title: "Favorites".into(),
                subtitle: Some("The records you keep returning to".into()),
                items: favorites,
            },
            HomeSection {
                id: "quiet-hours".into(),
                title: "Quiet hours".into(),
                subtitle: Some("Low-light listening".into()),
                items: quiet_hours,
            },
        ],
        palettes: vec![
            Palette {
                id: "nocturne".into(),
                name: "Nocturne".into(),
                colors: vec![
                    "#0B0D10".into(),
                    "#171B21".into(),
                    "#E7DDCC".into(),
                    "#BC795A".into(),
                ],
            },
            Palette {
                id: "oxide".into(),
                name: "Oxide".into(),
                colors: vec![
                    "#10100F".into(),
                    "#27231E".into(),
                    "#E6D5B8".into(),
                    "#A95C45".into(),
                ],
            },
            Palette {
                id: "tide".into(),
                name: "Tide".into(),
                colors: vec![
                    "#091013".into(),
                    "#132126".into(),
                    "#DAE5E1".into(),
                    "#5D9791".into(),
                ],
            },
        ],
        configured_foobar_path,
    })
}

#[tauri::command]
pub fn get_bridge_status(state: State<'_, AppState>) -> BridgeStatus {
    state.pipe.bridge.read().clone()
}

#[tauri::command]
pub fn backend_get_status(state: State<'_, AppState>) -> BackendStatus {
    state.backend.status()
}

#[tauri::command]
pub fn backend_get_diagnostics(state: State<'_, AppState>) -> ApiResult<BackendDiagnostics> {
    let (database_state, quick_check) = match state.database_health() {
        db::DatabaseHealth::Healthy => ("healthy", "ok".to_string()),
        db::DatabaseHealth::IntegrityCheckFailed { reason } => {
            ("integrity_check_failed", reason.clone())
        }
        db::DatabaseHealth::ReadOnly { reason } => ("read_only", reason.clone()),
        db::DatabaseHealth::Unavailable { reason } => ("unavailable", reason.clone()),
    };
    let backend = state.backend.status();
    let bridge = state.pipe.bridge.read().clone();
    let mut capabilities = state.rpc.capabilities();
    capabilities.sort();
    capabilities.dedup();
    let scan_errors = db::list_library_roots(&state.database.lock())?
        .into_iter()
        .filter_map(|root| {
            root.last_error
                .map(|error| format!("{}: {error}", root.display_name))
        })
        .collect();

    Ok(BackendDiagnostics {
        database: DatabaseHealthSnapshot {
            state: database_state.into(),
            writable: state.database_writable(),
            quick_check,
            checked_at: state.session.created_at.clone(),
            path: state.paths.database_file.to_string_lossy().into_owned(),
        },
        retry_count: backend.retry_attempt,
        backend,
        bridge,
        capabilities,
        last_canonical_sync: pipe::last_canonical_sync(),
        scan_errors,
        data_dir: state.paths.data_dir.to_string_lossy().into_owned(),
        log_dir: state.paths.log_dir.to_string_lossy().into_owned(),
    })
}

#[tauri::command(rename_all = "camelCase")]
pub fn diagnostics_open_directory(kind: String, state: State<'_, AppState>) -> ApiResult<()> {
    let directory = match kind.as_str() {
        "data" => &state.paths.data_dir,
        "logs" => &state.paths.log_dir,
        _ => {
            return Err(ApiError::new(
                "INVALID_ARGUMENT",
                "diagnostic directory must be either data or logs",
            ))
        }
    };
    open_directory(directory)
}

#[tauri::command]
pub fn cache_get_status(state: State<'_, AppState>) -> ApiResult<CacheDiagnostics> {
    cache_admin::snapshot(&state.paths, &state.database.lock())
}

#[tauri::command]
pub fn cache_clear_artwork(state: State<'_, AppState>) -> ApiResult<CacheOperationResult> {
    require_writable_database(&state, "clear the managed artwork cache")?;
    let result = cache_admin::clear_artwork(&state.paths, &state.database.lock())?;
    crate::state::append_operational_log(&format!(
        "artwork cache cleared: {} files, {} bytes",
        result.removed_files, result.removed_bytes
    ));
    Ok(result)
}

#[tauri::command]
pub fn cache_retry_missing(state: State<'_, AppState>) -> ApiResult<CacheOperationResult> {
    require_writable_database(&state, "retry missing artwork")?;
    let result = cache_admin::retry_missing(&state.paths, &state.database.lock())?;
    crate::state::append_operational_log(&format!(
        "missing artwork retry requested: {} markers",
        result.removed_files
    ));
    Ok(result)
}

#[tauri::command]
pub fn equalizer_list_presets(
    state: State<'_, AppState>,
) -> ApiResult<Vec<equalizer_presets::EqualizerPreset>> {
    equalizer_presets::load_preset_library(&equalizer_preset_file(&state))
        .map_err(equalizer_preset_error)
}

#[tauri::command]
pub fn equalizer_import_foobaka_presets(
    state: State<'_, AppState>,
) -> ApiResult<equalizer_presets::EqualizerImportReport> {
    let report = equalizer_presets::import_legacy_feq_directory(
        Path::new(r"E:\foobaka\foobaka-Equalizer Presets"),
        &equalizer_preset_file(&state),
    )
    .map_err(equalizer_preset_error)?;
    crate::state::append_operational_log(&format!(
        "legacy equalizer presets imported: {} new, {} unchanged",
        report.imported_count, report.unchanged_count
    ));
    Ok(report)
}

fn equalizer_preset_file(state: &AppState) -> std::path::PathBuf {
    state.paths.data_dir.join("equalizer-presets.json")
}

fn equalizer_preset_error(error: equalizer_presets::EqualizerPresetError) -> ApiError {
    ApiError::new("EQUALIZER_PRESET_ERROR", error.to_string())
}

fn require_writable_database(state: &AppState, operation: &str) -> ApiResult<()> {
    if state.database_writable() {
        Ok(())
    } else {
        Err(ApiError::new(
            "DATABASE_READ_ONLY",
            format!("cannot {operation} while the database is in degraded read-only mode"),
        ))
    }
}

#[cfg(target_os = "windows")]
fn open_directory(directory: &Path) -> ApiResult<()> {
    std::process::Command::new("explorer.exe")
        .arg(directory)
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            ApiError::new(
                "OPEN_DIRECTORY_FAILED",
                format!("could not open the requested directory: {error}"),
            )
        })
}

#[cfg(not(target_os = "windows"))]
fn open_directory(_directory: &Path) -> ApiResult<()> {
    Err(ApiError::new(
        "NOT_SUPPORTED",
        "opening diagnostic directories is currently supported on Windows only",
    ))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn backend_install(
    confirmed: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<BackendInstallResult> {
    let result = state.backend.install(&app, confirmed).await?;
    if matches!(result.state, crate::models::BackendLifecycle::Stopped) {
        let _ = state.backend.start(&app, &state.session)?;
        if state.database_writable() {
            scanner::schedule_reconcile(state.scanner.clone());
        }
    }
    Ok(result)
}

#[tauri::command]
pub fn backend_restart(app: AppHandle, state: State<'_, AppState>) -> ApiResult<BackendStatus> {
    let _ = state.backend.stop();
    let status = state.backend.start(&app, &state.session)?;
    if state.database_writable() {
        scanner::schedule_reconcile(state.scanner.clone());
    }
    Ok(status)
}

#[tauri::command]
pub async fn backend_open_settings(state: State<'_, AppState>) -> ApiResult<BackendStatus> {
    if state.rpc.is_connected() {
        match state.rpc.call("host.openPreferences", json!({})).await {
            Ok(_) => return Ok(state.backend.status()),
            Err(error) => {
                tracing::warn!(%error, "Bridge could not open preferences; showing native UI")
            }
        }
    }
    state.backend.open_native_settings()?;
    Ok(state.backend.status())
}

#[tauri::command]
pub async fn audio_get_settings(state: State<'_, AppState>) -> ApiResult<AudioSettings> {
    let payload = state.rpc.call("audio.getSettings", json!({})).await?;
    parse_remote::<AudioSettings>(&payload, "settings").ok_or_else(|| {
        ApiError::new(
            "PROTOCOL_ERROR",
            "audio.getSettings returned an invalid settings snapshot",
        )
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn audio_get_spectrum(
    bands: Option<u32>,
    fft_size: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<AudioSpectrum> {
    let band_count = bands.unwrap_or(48).clamp(16, 96);
    let requested_fft_size = fft_size.unwrap_or(1024);
    let normalized_fft_size = match requested_fft_size {
        256 | 512 | 1024 | 2048 | 4096 => requested_fft_size,
        _ => 1024,
    };
    let payload = state
        .rpc
        .call(
            "audio.getSpectrum",
            json!({ "bands": band_count, "fftSize": normalized_fft_size }),
        )
        .await?;
    parse_remote::<AudioSpectrum>(&payload, "spectrum").ok_or_else(|| {
        ApiError::new(
            "PROTOCOL_ERROR",
            "audio.getSpectrum returned an invalid spectrum frame",
        )
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn audio_apply_settings(
    settings: Value,
    revision: Option<u64>,
    state: State<'_, AppState>,
) -> ApiResult<AudioSettingsApplyResult> {
    let expected_revision = revision
        .or_else(|| settings.get("revision").and_then(Value::as_u64))
        .ok_or_else(|| ApiError::new("INVALID_ARGUMENT", "audio settings revision is required"))?;
    if !settings.is_object() {
        return Err(ApiError::new(
            "INVALID_ARGUMENT",
            "audio settings patch must be an object",
        ));
    }
    let requested_groups = settings
        .as_object()
        .map(|object| object.keys().cloned().collect::<Vec<_>>())
        .unwrap_or_default();
    if requested_groups.is_empty() {
        return Err(ApiError::new(
            "INVALID_ARGUMENT",
            "audio settings apply requires at least one complete settings group",
        ));
    }
    let has_settings_write =
        state.rpc.supports("audio.settings.write") || state.rpc.supports("audio.write");
    if !has_settings_write {
        return Err(ApiError::new(
            "UNSUPPORTED",
            "the connected Bridge did not advertise audio settings write capability",
        ));
    }
    for group in &requested_groups {
        let supported = match group.as_str() {
            "output" => state.rpc.supports("audio.output"),
            "dsp" => state.rpc.supports("audio.dsp"),
            "replayGain" | "replay_gain" => {
                state.rpc.supports("audio.replayGain") || state.rpc.supports("audio.replaygain")
            }
            "playback" => state.rpc.supports("audio.playback"),
            "buffering" => state.rpc.supports("audio.buffering"),
            "decoding" => state.rpc.supports("audio.decoding"),
            "network" => state.rpc.supports("audio.network"),
            "advanced" => state.rpc.supports("audio.advanced"),
            _ => {
                return Err(ApiError::new(
                    "INVALID_ARGUMENT",
                    format!("unknown or read-only audio settings group: {group}"),
                ))
            }
        };
        if !supported {
            return Err(ApiError::new(
                "UNSUPPORTED",
                format!("the connected Bridge does not allow writes to {group}"),
            ));
        }
    }
    let payload = state
        .rpc
        .call(
            "audio.applySettings",
            json!({ "revision": expected_revision, "settings": settings }),
        )
        .await?;
    if let Some(result) = parse_remote::<AudioSettingsApplyResult>(&payload, "result") {
        return Ok(result);
    }
    // Compatibility with a pre-schema-v2 Bridge: preserve the canonical
    // snapshot while making the missing apply metadata explicit.
    if let Some(snapshot) = parse_remote::<AudioSettings>(&payload, "settings") {
        return Ok(AudioSettingsApplyResult {
            settings: snapshot,
            applied_groups: requested_groups,
            restart_required: "none".into(),
        });
    }
    Err(ApiError::new(
        "PROTOCOL_ERROR",
        "audio.applySettings returned an invalid apply result",
    ))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn audio_open_preferences(
    page: Option<String>,
    page_guid: Option<String>,
    state: State<'_, AppState>,
) -> ApiResult<AudioNativePreferencesResult> {
    if state.rpc.is_connected() {
        match state
            .rpc
            .call(
                "audio.openPreferences",
                json!({ "page": page, "pageGuid": page_guid }),
            )
            .await
        {
            Ok(_) => {
                return Ok(AudioNativePreferencesResult {
                    opened: true,
                    fallback: false,
                    message: None,
                })
            }
            Err(error) => tracing::warn!(%error, "Bridge could not open audio preferences"),
        }
    }
    state.backend.open_native_settings()?;
    Ok(AudioNativePreferencesResult {
        opened: true,
        fallback: true,
        message: Some("Bridge unavailable; opened native foobar preferences".into()),
    })
}

/// Compatibility alias used by the frontend wording for component-owned
/// preferences. Both command names intentionally share the same fallback.
#[tauri::command(rename_all = "camelCase")]
pub async fn audio_open_native_preferences(
    page: Option<String>,
    page_guid: Option<String>,
    state: State<'_, AppState>,
) -> ApiResult<AudioNativePreferencesResult> {
    audio_open_preferences(page, page_guid, state).await
}

#[tauri::command]
pub fn backend_repair(
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<BackendRepairResult> {
    let result = state.backend.repair(&app, &state.session)?;
    if state.database_writable() {
        scanner::schedule_reconcile(state.scanner.clone());
    }
    Ok(result)
}

#[tauri::command]
pub fn discover_foobar(state: State<'_, AppState>) -> FoobarDiscovery {
    foobar::discover(&state.settings.read())
}

#[tauri::command(rename_all = "camelCase")]
pub fn configure_foobar_path(
    path: String,
    state: State<'_, AppState>,
) -> ApiResult<FoobarDiscovery> {
    let executable = foobar::validate_executable(path)?;
    {
        let mut settings = state.settings.write();
        settings.foobar_path = Some(executable);
        settings.save(&state.paths.settings_file)?;
    }
    Ok(foobar::discover(&state.settings.read()))
}

#[tauri::command]
pub fn show_native_ui(state: State<'_, AppState>) -> ApiResult<NativeUiResult> {
    foobar::request_native_ui(&state.settings.read(), true)
}

#[tauri::command]
pub async fn hide_native_ui(state: State<'_, AppState>) -> ApiResult<NativeUiResult> {
    let executable_path = state
        .backend
        .managed_executable()
        .to_string_lossy()
        .into_owned();
    if state.rpc.is_connected() {
        if state.rpc.call("host.hideNativeUi", json!({})).await.is_ok() {
            return Ok(NativeUiResult {
                visible: false,
                process_requested: false,
                executable_path,
            });
        }
    }
    state.backend.hide_native_ui()?;
    Ok(NativeUiResult {
        visible: false,
        process_requested: true,
        executable_path,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub fn install_bridge_component(
    confirmed: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<BridgeInstallResult> {
    foobar::install_bridge_component(&app, &state.settings.read(), confirmed)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn player_command(
    command: PlayerCommand,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlayerState> {
    let normalized = normalized_command(&command.kind);
    let _queue_guard = if state.rpc.is_connected()
        && matches!(normalized.as_str(), "play" | "next" | "previous" | "prev")
    {
        Some(state.queue_mutation.lock().await)
    } else {
        None
    };
    if state.rpc.is_connected() && !matches!(normalized.as_str(), "mock" | "setmock") {
        if normalized == "play" {
            if let Some(track_ids) = string_array_value(command.value.as_ref(), "queueTrackIds") {
                apply_queue_ids_locked(track_ids, None, &app, &state).await?;
            }
        }
        let (method, params) = player_rpc_request(&command, &normalized, &state)?;
        let result = state.rpc.call(method, params).await?;
        let remote_snapshot = parse_player_snapshot(&result);
        let Some(snapshot) = remote_snapshot else {
            // Mutation RPCs acknowledge with `{}`. A Bridge callback may already
            // have advanced the canonical state while this request was in flight,
            // so rebuilding and writing an optimistic full snapshot here can
            // erase the new track, position, or playback order. The webview owns
            // short-lived optimism; Rust only publishes canonical Bridge truth.
            return Ok(state.player.lock().clone());
        };
        let mut snapshot = snapshot;
        normalize_player_snapshot(&mut snapshot);
        let current = state.player.lock().clone();
        if snapshot.source.is_none() {
            snapshot.source = current.source.clone();
        }
        retain_managed_queue_binding(&mut snapshot, &current);
        snapshot.mock = false;
        *state.player.lock() = snapshot.clone();
        // Volume/seek controls are optimistic in the webview. The Bridge only
        // acknowledges these commands, so broadcasting the locally rebuilt
        // snapshot for every pointer movement creates an out-of-order state
        // stream (and can temporarily replace the current track with stale
        // data). Canonical Bridge events will still refresh the full player.
        if !matches!(
            normalized.as_str(),
            "volume" | "setvolume" | "seek" | "seekto" | "next" | "previous" | "prev"
        ) {
            crate::tray::broadcast_player_state(&app, &snapshot);
        }
        return Ok(snapshot);
    }

    let snapshot = apply_local_player_command(&command, &normalized, &state)?;
    crate::tray::broadcast_player_state(&app, &snapshot);
    Ok(snapshot)
}

/// Pull the canonical player snapshot directly from the connected Bridge.
///
/// The event stream is edge-triggered, so a WebView reload can happen after the
/// most recent playback event and otherwise hydrate from an older in-memory
/// snapshot. This read command gives each renderer mount an authoritative
/// starting point without mutating playback.
#[tauri::command]
pub async fn player_get_state(state: State<'_, AppState>) -> ApiResult<PlayerState> {
    let current = state.player.lock().clone();
    if !state.rpc.is_connected() {
        return Ok(current);
    }

    let payload = state.rpc.call("player.getState", json!({})).await?;
    let mut snapshot = parse_player_snapshot(&payload).ok_or_else(|| {
        ApiError::new(
            "PROTOCOL_ERROR",
            "player.getState returned an invalid player snapshot",
        )
    })?;
    normalize_player_snapshot(&mut snapshot);
    if snapshot.source.is_none() {
        snapshot.source = current.source.clone();
    }
    retain_managed_queue_binding(&mut snapshot, &current);
    snapshot.mock = false;
    *state.player.lock() = snapshot.clone();
    Ok(snapshot)
}

fn apply_local_player_command(
    command: &PlayerCommand,
    normalized: &str,
    state: &State<'_, AppState>,
) -> ApiResult<PlayerState> {
    let mut player = state.player.lock();
    match normalized {
        "play" => {
            if let Some(track_id) = string_value(command.value.as_ref(), "trackId") {
                let track = db::get_track(&state.database.lock(), &track_id)?
                    .ok_or_else(|| ApiError::not_found(format!("unknown track: {track_id}")))?;
                player.duration_ms = track.duration_ms;
                player.track = Some(track);
                player.position_ms = 0;
            } else if player.track.is_none() {
                let track = db::first_track(&state.database.lock())?;
                player.duration_ms = track.duration_ms;
                player.track = Some(track);
            }
            player.status = PlaybackStatus::Playing;
        }
        "pause" => player.status = PlaybackStatus::Paused,
        "stop" => {
            player.status = PlaybackStatus::Stopped;
            player.position_ms = 0;
        }
        "toggle" | "toggleplayback" | "playpause" => {
            if matches!(player.status, PlaybackStatus::Playing) {
                player.status = PlaybackStatus::Paused;
            } else {
                if player.track.is_none() {
                    let track = db::first_track(&state.database.lock())?;
                    player.duration_ms = track.duration_ms;
                    player.track = Some(track);
                }
                player.status = PlaybackStatus::Playing;
            }
        }
        "next" => move_track(state, &mut player, 1)?,
        "previous" | "prev" => move_track(state, &mut player, -1)?,
        "seek" | "seekto" => {
            let value = numeric_value(command.value.as_ref(), "positionMs")
                .ok_or_else(|| ApiError::invalid("seek requires a numeric value"))?;
            player.position_ms = value.max(0.0) as u64;
            if player.duration_ms > 0 {
                player.position_ms = player.position_ms.min(player.duration_ms);
            }
        }
        "volume" | "setvolume" => {
            let value = numeric_value(command.value.as_ref(), "volume")
                .ok_or_else(|| ApiError::invalid("setVolume requires a numeric value"))?;
            player.volume = if value > 1.0 { value / 100.0 } else { value }.clamp(0.0, 1.0);
            player.muted = player.volume == 0.0;
        }
        "mute" | "setmuted" => {
            player.muted = boolean_value(command.value.as_ref(), "muted").unwrap_or(!player.muted);
        }
        "shuffle" | "setshuffle" => {
            player.shuffle =
                boolean_value(command.value.as_ref(), "shuffle").unwrap_or(!player.shuffle);
        }
        "repeat" | "setrepeat" | "setrepeatmode" => {
            let repeat = string_value(command.value.as_ref(), "repeatMode")
                .or_else(|| string_value(command.value.as_ref(), "mode"))
                .ok_or_else(|| ApiError::invalid("repeat requires off, all, or one"))?;
            if !matches!(repeat.as_str(), "off" | "all" | "one") {
                return Err(ApiError::invalid("repeat requires off, all, or one"));
            }
            player.repeat_mode = repeat;
        }
        "mock" | "setmock" => {
            player.mock = boolean_value(command.value.as_ref(), "enabled").unwrap_or(true);
        }
        other => {
            return Err(ApiError::invalid(format!(
                "unsupported player command: {other}"
            )))
        }
    }
    let snapshot = player.clone();
    Ok(snapshot)
}

fn player_rpc_request(
    command: &PlayerCommand,
    normalized: &str,
    state: &State<'_, AppState>,
) -> ApiResult<(&'static str, Value)> {
    let request = match normalized {
        "play" => {
            if let Some(track_id) = string_value(command.value.as_ref(), "trackId") {
                let (path, subsong) = db::track_location(&state.database.lock(), &track_id)?
                    .ok_or_else(|| ApiError::not_found(format!("unknown track: {track_id}")))?;
                (
                    "player.playTrack",
                    json!({ "trackId": track_id, "path": path, "subsong": subsong }),
                )
            } else {
                ("player.play", json!({}))
            }
        }
        "pause" => ("player.pause", json!({})),
        "stop" => ("player.stop", json!({})),
        "toggle" | "toggleplayback" | "playpause" => ("player.togglePause", json!({})),
        "next" => ("player.next", json!({})),
        "previous" | "prev" => ("player.previous", json!({})),
        "seek" | "seekto" => {
            let position = numeric_value(command.value.as_ref(), "positionMs")
                .ok_or_else(|| ApiError::invalid("seek requires a numeric value"))?;
            ("player.seek", json!({ "positionMs": position.max(0.0) }))
        }
        "volume" | "setvolume" => {
            let volume = numeric_value(command.value.as_ref(), "volume")
                .ok_or_else(|| ApiError::invalid("setVolume requires a numeric value"))?;
            let volume = if volume > 1.0 { volume / 100.0 } else { volume }.clamp(0.0, 1.0);
            ("player.setVolume", json!({ "volume": volume }))
        }
        "mute" | "setmuted" => (
            "player.setMuted",
            json!({
                "muted": boolean_value(command.value.as_ref(), "muted").unwrap_or(true)
            }),
        ),
        "shuffle" | "setshuffle" => (
            "player.setShuffle",
            json!({
                "shuffle": boolean_value(command.value.as_ref(), "shuffle").unwrap_or(true)
            }),
        ),
        "repeat" | "setrepeat" | "setrepeatmode" => {
            let repeat = string_value(command.value.as_ref(), "repeatMode")
                .or_else(|| string_value(command.value.as_ref(), "mode"))
                .ok_or_else(|| ApiError::invalid("repeat requires off, all, or one"))?;
            if !matches!(repeat.as_str(), "off" | "all" | "one") {
                return Err(ApiError::invalid("repeat requires off, all, or one"));
            }
            ("player.setRepeatMode", json!({ "repeatMode": repeat }))
        }
        other => {
            return Err(ApiError::invalid(format!(
                "unsupported player command: {other}"
            )))
        }
    };
    Ok(request)
}

#[tauri::command(rename_all = "camelCase")]
pub fn list_library(
    view: String,
    query: Option<String>,
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<LibraryPage> {
    let offset = offset.unwrap_or(0);
    let limit = validated_limit(limit)?;
    db::list_tracks(
        &state.database.lock(),
        &view,
        query.as_deref(),
        offset,
        limit,
    )
}

#[tauri::command]
pub fn library_get_summary(state: State<'_, AppState>) -> ApiResult<LibrarySummary> {
    db::summary(&state.database.lock())
}

#[tauri::command(rename_all = "camelCase")]
pub fn library_list_tracks(
    view: Option<String>,
    query: Option<String>,
    sort: Option<Value>,
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<LibraryPage> {
    db::list_tracks_sorted(
        &state.database.lock(),
        view.as_deref().unwrap_or("tracks"),
        query.as_deref(),
        sort.as_ref().and_then(Value::as_str),
        offset.unwrap_or(0),
        validated_limit(limit)?,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub fn library_list_collection_tracks(
    source: PlaybackSource,
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<LibraryPage> {
    db::list_collection_tracks(
        &state.database.lock(),
        &source,
        offset.unwrap_or(0),
        validated_limit(limit)?,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub fn library_list_albums(
    query: Option<String>,
    sort: Option<Value>,
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<AlbumPage> {
    db::list_albums_sorted(
        &state.database.lock(),
        query.as_deref(),
        sort.as_ref().and_then(Value::as_str),
        offset.unwrap_or(0),
        validated_limit(limit)?,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub fn library_list_artists(
    query: Option<String>,
    sort: Option<Value>,
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<ArtistPage> {
    db::list_artists_sorted(
        &state.database.lock(),
        query.as_deref(),
        sort.as_ref().and_then(Value::as_str),
        offset.unwrap_or(0),
        validated_limit(limit)?,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub fn library_locate_track(
    track_id: String,
    view: Option<String>,
    query: Option<String>,
    sort: Option<Value>,
    state: State<'_, AppState>,
) -> ApiResult<Option<LibraryTrackLocation>> {
    db::locate_track_sorted(
        &state.database.lock(),
        &track_id,
        view.as_deref().unwrap_or("tracks"),
        query.as_deref(),
        sort.as_ref().and_then(Value::as_str),
    )
}

#[tauri::command(rename_all = "camelCase")]
pub fn library_set_favorite(
    track_id: String,
    favorite: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<Track> {
    let track = db::set_favorite(&state.database.lock(), &track_id, favorite)?;
    if let Err(error) = state
        .ledger
        .record_favorite_changed(&track_id, favorite, None)
    {
        tracing::warn!(%error, track_id = %track_id, "could not record favorite_changed");
    }
    let _ = app.emit("library-changed", db::summary(&state.database.lock())?);
    Ok(track)
}

#[tauri::command(rename_all = "camelCase")]
pub fn ledger_annotate(
    annotation: crate::ledger::IntentAnnotation,
    state: State<'_, AppState>,
) -> ApiResult<()> {
    state.ledger.annotate(annotation);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub fn playback_record_progress(
    record: PlaybackProgressRecord,
    state: State<'_, AppState>,
) -> ApiResult<PlaybackResumeRecord> {
    db::record_playback_progress(&state.database.lock(), &record)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playback_list_resume(
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<Vec<PlaybackResumeItem>> {
    db::list_playback_resume(&state.database.lock(), validated_limit(limit)?)
}

#[tauri::command]
pub fn playback_get_last_session(
    state: State<'_, AppState>,
) -> ApiResult<Option<PlaybackLastSession>> {
    db::get_last_playback_session(&state.database.lock())
}

#[tauri::command]
pub fn playback_clear_resume(state: State<'_, AppState>) -> ApiResult<()> {
    db::clear_playback_resume(&state.database.lock())
}

#[tauri::command(rename_all = "camelCase")]
pub fn playback_remove_resume(context_id: String, state: State<'_, AppState>) -> ApiResult<bool> {
    db::remove_playback_resume(&state.database.lock(), &context_id)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playback_list_top_artists(
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<Vec<TopArtistItem>> {
    db::top_listening_artists(&state.database.lock(), validated_limit(limit)?)
}

#[tauri::command(rename_all = "camelCase")]
pub fn search_library(
    query: String,
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<LibraryPage> {
    if query.trim().is_empty() {
        return Err(ApiError::invalid("search query cannot be empty"));
    }
    db::search_tracks(
        &state.database.lock(),
        &query,
        offset.unwrap_or(0),
        validated_limit(limit)?,
        "search",
    )
}

#[tauri::command]
pub async fn list_playlists(state: State<'_, AppState>) -> ApiResult<Vec<PlaylistSummary>> {
    db::playlists(&state.database.lock())
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_get_items(
    playlist_id: String,
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistItemsPage> {
    db::playlist_items(
        &state.database.lock(),
        &playlist_id,
        offset.unwrap_or(0),
        validated_limit(limit)?,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_create(
    name: String,
    description: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistSummary> {
    let playlist = db::create_playlist(&state.database.lock(), &name, description.as_deref())?;
    emit_playlist_changes(&app, &state, &playlist)?;
    Ok(playlist)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_create_from_queue(
    name: String,
    description: Option<String>,
    resume_context_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistSummary> {
    let track_ids = if let Some(context_id) = resume_context_id.as_deref() {
        db::playback_resume_track_ids(&state.database.lock(), context_id)?
    } else {
        db::queue_track_ids(&state.database.lock())?
    };
    let playlist = db::create_playlist_with_tracks(
        &mut state.database.lock(),
        &name,
        description.as_deref(),
        &track_ids,
    )?;
    emit_playlist_changes(&app, &state, &playlist)?;
    Ok(playlist)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_rename(
    playlist_id: String,
    name: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistSummary> {
    let playlist = db::rename_playlist(&state.database.lock(), &playlist_id, &name)?;
    emit_playlist_changes(&app, &state, &playlist)?;
    Ok(playlist)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_delete(
    playlist_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<bool> {
    let deleted = db::delete_playlist(&state.database.lock(), &playlist_id)?;
    if !deleted {
        return Err(ApiError::not_found(format!(
            "unknown playlist: {playlist_id}"
        )));
    }
    let _ = app.emit(
        "playlist-changed",
        json!({ "id": playlist_id, "deleted": true }),
    );
    let player_snapshot = {
        let mut player = state.player.lock();
        let deleted_was_source = matches!(
            player.source.as_ref(),
            Some(PlaybackSource::Playlist { playlist_id: source_id }) if source_id == &playlist_id
        );
        if deleted_was_source {
            player.source = None;
            Some(player.clone())
        } else {
            None
        }
    };
    if let Some(snapshot) = player_snapshot {
        crate::tray::broadcast_player_state(&app, &snapshot);
    }
    let _ = app.emit("library-changed", db::summary(&state.database.lock())?);
    Ok(true)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_add_tracks(
    playlist_id: String,
    track_ids: Vec<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistSummary> {
    let playlist = db::add_playlist_tracks(&mut state.database.lock(), &playlist_id, &track_ids)?;
    emit_playlist_changes(&app, &state, &playlist)?;
    Ok(playlist)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_add_source(
    playlist_id: String,
    source: PlaybackSource,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistSummary> {
    let track_ids = db::resolve_playback_source(&state.database.lock(), &source)?;
    if track_ids.is_empty() {
        return Err(ApiError::not_found(
            "the requested playlist source is empty",
        ));
    }
    let playlist = db::add_playlist_tracks(&mut state.database.lock(), &playlist_id, &track_ids)?;
    emit_playlist_changes(&app, &state, &playlist)?;
    Ok(playlist)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_remove_items(
    playlist_id: String,
    positions: Vec<u64>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistSummary> {
    let playlist = db::remove_playlist_items(&mut state.database.lock(), &playlist_id, &positions)?;
    emit_playlist_changes(&app, &state, &playlist)?;
    Ok(playlist)
}

#[tauri::command(rename_all = "camelCase")]
pub fn playlist_move_item(
    playlist_id: String,
    from_position: u64,
    to_position: u64,
    expected_track_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlaylistSummary> {
    let playlist = db::move_playlist_item(
        &mut state.database.lock(),
        &playlist_id,
        from_position,
        to_position,
        expected_track_id.as_deref(),
    )?;
    emit_playlist_changes(&app, &state, &playlist)?;
    Ok(playlist)
}

#[tauri::command]
pub async fn list_queue(state: State<'_, AppState>) -> ApiResult<QueuePayload> {
    db::queue(&state.database.lock())
}

#[tauri::command(rename_all = "camelCase")]
pub fn queue_get_page(
    offset: Option<u32>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> ApiResult<QueuePage> {
    queue_page_for_state(&state, offset.unwrap_or(0), validated_limit(limit)?)
}

#[tauri::command]
pub async fn queue_clear(app: AppHandle, state: State<'_, AppState>) -> ApiResult<QueuePage> {
    apply_queue_ids(Vec::new(), None, &app, &state).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn queue_remove(
    position: u64,
    expected_revision: Option<u64>,
    expected_track_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<QueuePage> {
    let _queue_guard = state.queue_mutation.lock().await;
    let (mut ids, revision) = {
        let connection = state.database.lock();
        (
            db::queue_track_ids(&connection)?,
            db::queue_page(&connection, 0, 1, false)?.revision,
        )
    };
    validate_queue_expectation(
        &ids,
        revision,
        position,
        expected_revision,
        expected_track_id.as_deref(),
    )?;
    if state.player.lock().current_index == Some(position) {
        return Err(ApiError::new(
            "INVALID_ARGUMENT",
            "正在播放的队列项不能移除；请先切换歌曲",
        ));
    }
    if position >= ids.len() as u64 {
        return Err(ApiError::invalid(format!(
            "queue position is out of range: {position}"
        )));
    }
    ids.remove(position as usize);
    apply_queue_ids_locked(ids, None, &app, &state).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn queue_move(
    from_position: u64,
    to_position: u64,
    expected_revision: Option<u64>,
    expected_track_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<QueuePage> {
    let _queue_guard = state.queue_mutation.lock().await;
    let (mut ids, revision) = {
        let connection = state.database.lock();
        (
            db::queue_track_ids(&connection)?,
            db::queue_page(&connection, 0, 1, false)?.revision,
        )
    };
    validate_queue_expectation(
        &ids,
        revision,
        from_position,
        expected_revision,
        expected_track_id.as_deref(),
    )?;
    let length = ids.len() as u64;
    if from_position >= length || to_position >= length {
        return Err(ApiError::invalid("queue move position is out of range"));
    }
    if from_position != to_position {
        let item = ids.remove(from_position as usize);
        ids.insert(to_position as usize, item);
    }
    apply_queue_ids_locked(ids, None, &app, &state).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn queue_add_context(
    source: PlaybackSource,
    play_next: Option<bool>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<QueuePage> {
    let _queue_guard = state.queue_mutation.lock().await;
    let additions = db::resolve_playback_source(&state.database.lock(), &source)?;
    if additions.is_empty() {
        return Err(ApiError::not_found("the requested queue source is empty"));
    }
    let mut ids = db::queue_track_ids(&state.database.lock())?;
    let existing = ids.iter().collect::<std::collections::HashSet<_>>();
    let additions = additions
        .into_iter()
        .filter(|id| !existing.contains(id))
        .collect::<Vec<_>>();
    if additions.is_empty() {
        return queue_page_for_state(&state, 0, DEFAULT_PAGE_LIMIT);
    }
    let insertion = if play_next.unwrap_or(false) {
        state
            .player
            .lock()
            .current_index
            .map(|index| (index as usize + 1).min(ids.len()))
            .unwrap_or(ids.len())
    } else {
        ids.len()
    };
    ids.splice(insertion..insertion, additions);
    apply_queue_ids_locked(ids, None, &app, &state).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn queue_play_index(
    position: u64,
    expected_revision: Option<u64>,
    expected_track_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlayerState> {
    let _queue_guard = state.queue_mutation.lock().await;
    let (ids, database_revision, locations) = {
        let connection = state.database.lock();
        let ids = db::queue_track_ids(&connection)?;
        let revision = db::queue_page(&connection, 0, 1, false)?.revision;
        let locations = db::track_locations_for_ids(&connection, &ids)?;
        (ids, revision, locations)
    };
    validate_queue_expectation(
        &ids,
        database_revision,
        position,
        expected_revision,
        expected_track_id.as_deref(),
    )?;
    let track_id = ids
        .get(position as usize)
        .ok_or_else(|| ApiError::invalid("queue position is out of range"))?;
    let mut queue_revision = database_revision;
    if state.rpc.is_connected() {
        if !state.rpc.supports("player.queue.chunked") {
            // v2 Bridges built before the chunked queue capability can still
            // start an explicit media location. Keep queue-row clicks useful
            // while the managed DLL is being upgraded instead of rejecting the
            // action outright.
            let (path, subsong) = locations
                .get(position as usize)
                .ok_or_else(|| ApiError::invalid("queue position is out of range"))?;
            let response = state
                .rpc
                .call(
                    "player.playTrack",
                    json!({
                        "trackId": track_id,
                        "path": path,
                        "subsong": subsong,
                    }),
                )
                .await?;
            queue_revision = response
                .get("queueRevision")
                .and_then(Value::as_u64)
                .unwrap_or(queue_revision);
        } else {
            let remote = state.rpc.call("player.getState", json!({})).await?;
            let remote_revision = remote
                .get("queueRevision")
                .and_then(Value::as_u64)
                .unwrap_or(queue_revision);
            let remote_total = remote
                .get("queueTotal")
                .and_then(Value::as_u64)
                .unwrap_or_default();

            // The Bridge owns the executable queue revision. Its in-memory revision
            // can legitimately differ from SQLite after a Bridge reconnect or a
            // radio-tail refresh. Use the live revision when the managed playlist
            // still has the expected size; otherwise rebuild it atomically before
            // starting the selected index.
            queue_revision = if remote_total == ids.len() as u64 {
                remote_revision
            } else {
                replace_bridge_queue_reconciled(&state.rpc, &locations).await?
            };

            let play_result = state
                .rpc
                .call(
                    "player.playQueueIndex",
                    json!({ "queueRevision": queue_revision, "queueIndex": position }),
                )
                .await;
            if let Err(error) = play_result {
                if !is_queue_revision_conflict(&error) {
                    return Err(error);
                }
                // One bounded recovery handles a concurrent queue mutation between
                // getState and playQueueIndex without ever leaving a partial queue.
                queue_revision = replace_bridge_queue_reconciled(&state.rpc, &locations).await?;
                state
                    .rpc
                    .call(
                        "player.playQueueIndex",
                        json!({ "queueRevision": queue_revision, "queueIndex": position }),
                    )
                    .await?;
            }

            if queue_revision != database_revision {
                db::replace_queue_with_revision(
                    &mut state.database.lock(),
                    &ids,
                    Some(queue_revision),
                )?;
            }
        }
    }
    let track = db::get_track(&state.database.lock(), track_id)?
        .ok_or_else(|| ApiError::not_found("the selected queue track no longer exists"))?;
    let mut player = state.player.lock();
    player.track = Some(track.clone());
    player.duration_ms = track.duration_ms;
    player.position_ms = 0;
    player.queue_revision = queue_revision;
    player.current_index = Some(position);
    player.status = PlaybackStatus::Playing;
    player.active = true;
    let snapshot = player.clone();
    drop(player);
    crate::tray::broadcast_player_state(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command(rename_all = "camelCase")]
pub fn queue_set_autoplay(
    autoplay_similar: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<QueueSettings> {
    {
        let mut settings = state.settings.write();
        settings.autoplay_similar = autoplay_similar;
        settings.save(&state.paths.settings_file)?;
    }
    if let Err(error) = state
        .ledger
        .record_recommendation_mode_changed(autoplay_similar)
    {
        tracing::warn!(%error, autoplay_similar, "could not record recommendation_mode_changed");
    }
    let result = QueueSettings { autoplay_similar };
    let _ = app.emit(
        "queue-changed",
        queue_page_for_state(&state, 0, DEFAULT_PAGE_LIMIT)?,
    );
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn queue_maybe_extend(
    current_track_id: String,
    force: Option<bool>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<QueuePage> {
    if !state.settings.read().autoplay_similar {
        return queue_page_for_state(&state, 0, DEFAULT_PAGE_LIMIT);
    }
    if !state.rpc.is_connected() {
        return Err(ApiError::new(
            "NOT_READY",
            "foobar Bridge 未连接，心动列表没有写入播放内核",
        ));
    }
    if !state.rpc.supports(CURRENT_PRESERVING_QUEUE_CAPABILITY) {
        return Err(ApiError::new(
            "UNSUPPORTED",
            "当前 Bridge 版本无法在播放中安全刷新心动列表；请在媒体库中修复 Bridge 并重启后端",
        ));
    }

    let force = force.unwrap_or(false);
    // A burst of manual "refresh radio" clicks must collapse into the refresh
    // already in flight. Waiting here would serialize every click into another
    // native playlist rewrite, repeatedly invalidating foobar's playback-order
    // cursor long after the user stopped clicking.
    let _queue_guard = if force {
        match state.queue_mutation.try_lock() {
            Ok(guard) => guard,
            Err(_) => return Err(ApiError::new("NOT_READY", "心动列表正在刷新，请稍后再试")),
        }
    } else {
        state.queue_mutation.lock().await
    };

    let (mut track_ids, queue_revision) = {
        let connection = state.database.lock();
        let track_ids = db::queue_track_ids(&connection)?;
        let revision = db::queue_page(&connection, 0, 1, false)?.revision;
        (track_ids, revision)
    };
    if db::get_track(&state.database.lock(), &current_track_id)?.is_none() {
        return Err(ApiError::new(
            "NOT_FOUND",
            "当前歌曲不在 Phoobarium 媒体库中，无法生成心动列表",
        ));
    }
    let (seeded_track_ids, current_index) = heartbeat_seed_queue(&track_ids, &current_track_id);
    track_ids = seeded_track_ids;
    if !force && track_ids.len().saturating_sub(current_index + 1) >= 5 {
        return queue_page_for_state(&state, 0, DEFAULT_PAGE_LIMIT);
    }

    let recent = {
        let mut recent = state.recent_tracks.lock();
        if recent.back() != Some(&current_track_id) {
            recent.push_back(current_track_id.clone());
        }
        while recent.len() > 100 {
            recent.pop_front();
        }
        recent.iter().cloned().collect::<Vec<_>>()
    };
    let excluded = heartbeat_excluded_track_ids(&track_ids, current_index, &recent, force);
    let seeds = heartbeat_session_seed_ids(&recent, &current_track_id);
    let candidates = db::similar_track_candidates(
        &state.database.lock(),
        &seeds,
        &excluded,
        heartbeat::HEARTBEAT_CANDIDATE_LIMIT,
    )?;
    if candidates.is_empty() {
        return Err(ApiError::new("NOT_FOUND", "媒体库中没有找到新的相似歌曲"));
    }
    if let Err(error) =
        state
            .ledger
            .record_recommendation_batch(&current_track_id, &candidates, force)
    {
        tracing::warn!(%error, "could not record recommendation_batch");
    }

    if force {
        // Manual refresh preserves history and the current song, then replaces
        // the entire future radio tail. Repeated refreshes therefore do not
        // keep growing the queue with older recommendation batches.
        let changed_count = candidates.len() as u64;
        let heartbeat_queue = replace_heartbeat_tail(&track_ids, current_index, candidates);
        let mut page = apply_queue_ids_locked(heartbeat_queue, None, &app, &state).await?;
        page.changed_count = changed_count;
        return Ok(page);
    }

    if !state.rpc.is_connected() || !state.rpc.supports("player.queue.chunked") {
        track_ids.extend(candidates);
        return apply_queue_ids_locked(track_ids, None, &app, &state).await;
    }

    let locations = db::track_locations_for_ids(&state.database.lock(), &candidates)?;
    let paths = locations
        .iter()
        .map(|(path, _)| path.as_str())
        .collect::<Vec<_>>();
    let subsongs = locations
        .iter()
        .map(|(_, subsong)| *subsong)
        .collect::<Vec<_>>();
    let remote = state.rpc.call("player.getState", json!({})).await?;
    let base_revision = remote
        .get("queueRevision")
        .and_then(Value::as_u64)
        .unwrap_or(queue_revision);
    let remote_total = remote
        .get("queueTotal")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    if remote_total != track_ids.len() as u64 {
        track_ids.extend(candidates);
        return apply_queue_ids_locked(track_ids, None, &app, &state).await;
    }
    let response = match state
        .rpc
        .call(
            "player.appendQueue",
            json!({
                "baseRevision": base_revision,
                "paths": paths,
                "subsongs": subsongs,
            }),
        )
        .await
    {
        Ok(response) => response,
        Err(error) if is_queue_revision_conflict(&error) => {
            track_ids.extend(candidates);
            return apply_queue_ids_locked(track_ids, None, &app, &state).await;
        }
        Err(error) => return Err(error),
    };
    let revision = response
        .get("revision")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            ApiError::new(
                "PROTOCOL_ERROR",
                "player.appendQueue did not return a queue revision",
            )
        })?;
    let accepted = response
        .get("acceptedCount")
        .and_then(Value::as_u64)
        .unwrap_or(candidates.len() as u64);
    if accepted != candidates.len() as u64 {
        return Err(ApiError::new(
            "PROTOCOL_ERROR",
            "player.appendQueue accepted only part of the requested radio tracks",
        ));
    }

    let changed_count = candidates.len() as u64;
    track_ids.extend(candidates);
    let queue =
        db::replace_queue_with_revision(&mut state.database.lock(), &track_ids, Some(revision))?;
    {
        let mut player = state.player.lock();
        player.queue_revision = queue.revision;
        player.queue_total = queue.total;
        player.current_index = Some(current_index as u64);
    }
    let mut page = queue_page_for_state(&state, 0, DEFAULT_PAGE_LIMIT)?;
    page.changed_count = changed_count;
    let _ = app.emit("queue-changed", page.clone());
    // Queue mutations do not refresh playback_get_position(). The cached
    // PlayerState position can therefore be older than the webview's interpolated
    // progress (commonly zero from the track-start snapshot). Broadcasting that
    // stale full snapshot makes every radio-tail update rewind the UI progress
    // even though foobar keeps playing at the correct position. Queue metadata
    // has its own canonical event, so never reuse it as a player correction.
    Ok(page)
}

fn replace_heartbeat_tail(
    track_ids: &[String],
    current_index: usize,
    candidates: Vec<String>,
) -> Vec<String> {
    let prefix_end = (current_index + 1).min(track_ids.len());
    let mut queue = track_ids[..prefix_end].to_vec();
    queue.extend(candidates);
    queue
}

fn heartbeat_excluded_track_ids(
    track_ids: &[String],
    current_index: usize,
    recent_track_ids: &[String],
    replacing_future_tail: bool,
) -> Vec<String> {
    // When manually refreshing the radio tail, the unplayed suffix is about to
    // be discarded. Excluding that suffix makes a full-library playback context
    // exhaust the entire recommendation pool. Preserve only playback history and
    // the current item; the old future tail remains eligible for a fresh shuffle.
    let retained_end = if replacing_future_tail {
        (current_index + 1).min(track_ids.len())
    } else {
        track_ids.len()
    };
    let mut excluded = track_ids[..retained_end].to_vec();
    excluded.extend_from_slice(recent_track_ids);
    excluded
}

fn heartbeat_session_seed_ids(recent_track_ids: &[String], current_track_id: &str) -> Vec<String> {
    heartbeat::session_seed_ids(recent_track_ids, current_track_id)
}

fn heartbeat_seed_queue(track_ids: &[String], current_track_id: &str) -> (Vec<String>, usize) {
    match track_ids.iter().position(|id| id == current_track_id) {
        Some(index) => (track_ids.to_vec(), index),
        // A track may have been started directly by foobar or restored across a
        // dev restart while Phoobarium's persisted queue is older. Heartbeat mode
        // treats that canonical playing track as a fresh radio seed instead of
        // rejecting the request because the two queue snapshots drifted.
        None => (vec![current_track_id.to_owned()], 0),
    }
}

fn heartbeat_queue_from_seed(seed_track_id: String, candidates: Vec<String>) -> Vec<String> {
    let mut queue = Vec::with_capacity(candidates.len() + 1);
    queue.push(seed_track_id);
    queue.extend(candidates);
    queue
}

fn should_seed_heartbeat_context(autoplay_similar: bool, resume_context_id: Option<&str>) -> bool {
    // A saved resume context already is an executable queue snapshot. Replacing
    // it with a fresh seed + 30 recommendations on every resume both loses its
    // accumulated tail and makes its displayed count collapse. Heartbeat can
    // extend that restored queue normally when it approaches the end.
    autoplay_similar && resume_context_id.is_none()
}

#[tauri::command(rename_all = "camelCase")]
pub async fn player_play_context(
    context: PlaybackContext,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlayerState> {
    let _queue_guard = state.queue_mutation.lock().await;
    let source_track_ids = db::resolve_playback_source(&state.database.lock(), &context.source)?;
    if source_track_ids.is_empty() {
        return Err(ApiError::not_found("the playback source is empty"));
    }
    let source_start_index = match context.start_track_id.as_deref() {
        Some(track_id) => source_track_ids
            .iter()
            .position(|candidate| candidate == track_id)
            .ok_or_else(|| ApiError::invalid("startTrackId is not in the playback source"))?
            as usize,
        None => 0_usize,
    };
    let (track_ids, start_index) = if should_seed_heartbeat_context(
        state.settings.read().autoplay_similar,
        context.resume_context_id.as_deref(),
    ) {
        let seed_track_id = source_track_ids[source_start_index].clone();
        let recent = {
            let mut recent = state.recent_tracks.lock();
            if recent.back() != Some(&seed_track_id) {
                recent.push_back(seed_track_id.clone());
            }
            while recent.len() > 100 {
                recent.pop_front();
            }
            recent.iter().cloned().collect::<Vec<_>>()
        };
        let seeds = heartbeat_session_seed_ids(&recent, &seed_track_id);
        let candidates = db::similar_track_candidates(
            &state.database.lock(),
            &seeds,
            &recent,
            heartbeat::HEARTBEAT_CANDIDATE_LIMIT,
        )?;
        (heartbeat_queue_from_seed(seed_track_id, candidates), 0_u64)
    } else {
        (source_track_ids, source_start_index as u64)
    };
    if state.rpc.is_connected() && !state.rpc.supports("player.queue.chunked") && start_index != 0 {
        return Err(ApiError::new(
            "UNSUPPORTED",
            "the connected Bridge cannot start a legacy queue at a non-zero index",
        ));
    }
    let outgoing_player = state.player.lock().clone();
    if let Some(outgoing_track) = outgoing_player.track.as_ref() {
        if let Err(error) = db::checkpoint_active_playback_resume_before_rebuild(
            &state.database.lock(),
            &outgoing_track.id,
            outgoing_player.position_ms,
            outgoing_player.duration_ms,
            outgoing_player.source.clone(),
        ) {
            // The new playback request is still valid. Keep audio responsive,
            // but preserve a diagnostic if the outgoing queue could not be
            // frozen before the database queue is replaced.
            tracing::warn!(
                %error,
                track_id = %outgoing_track.id,
                "outgoing playback context checkpoint failed"
            );
        }
    }
    let source = context.source.clone();
    let mut page =
        apply_queue_ids_locked(track_ids.clone(), Some(source.clone()), &app, &state).await?;

    if state.rpc.is_connected() {
        if state.rpc.supports("player.queue.chunked") {
            let play_result = state
                .rpc
                .call(
                    "player.playQueueIndex",
                    json!({ "queueRevision": page.revision, "queueIndex": start_index }),
                )
                .await;
            if let Err(error) = play_result {
                if !is_queue_revision_conflict(&error) {
                    return Err(error);
                }
                let locations = db::track_locations_for_ids(&state.database.lock(), &track_ids)?;
                let revision = replace_bridge_queue_reconciled(&state.rpc, &locations).await?;
                db::replace_queue_with_revision(
                    &mut state.database.lock(),
                    &track_ids,
                    Some(revision),
                )?;
                page.revision = revision;
                state
                    .rpc
                    .call(
                        "player.playQueueIndex",
                        json!({ "queueRevision": revision, "queueIndex": start_index }),
                    )
                    .await?;
            }
        } else if start_index == 0 {
            state.rpc.call("player.play", json!({})).await?;
        }
    }

    let track = db::get_track(&state.database.lock(), &track_ids[start_index as usize])?
        .ok_or_else(|| ApiError::not_found("the selected queue track no longer exists"))?;
    let mut player = state.player.lock();
    player.track = Some(track.clone());
    player.duration_ms = track.duration_ms;
    player.position_ms = 0;
    player.status = PlaybackStatus::Playing;
    player.queue_revision = page.revision;
    player.queue_total = page.total;
    player.current_index = Some(start_index);
    player.source = Some(source.clone());
    player.active = true;
    player.mock = !state.rpc.is_connected();
    let snapshot = player.clone();
    drop(player);
    if let Err(error) = db::replace_playback_resume_context(
        &state.database.lock(),
        context.resume_context_id.as_deref(),
        &track.id,
        0,
        track.duration_ms,
        Some(source),
    ) {
        // Playback has already been established in the Bridge. A persistence
        // failure must not roll the live queue back after audio has started.
        tracing::warn!(%error, track_id = %track.id, "playback context checkpoint failed");
    }
    crate::tray::broadcast_player_state(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn player_set_playback_order(
    order_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<PlayerState> {
    if order_id.trim().is_empty() {
        return Err(ApiError::invalid("orderId cannot be empty"));
    }
    let mut snapshot = if state.rpc.is_connected() {
        if !state.rpc.supports("player.playback-order") {
            return Err(ApiError::new(
                "UNSUPPORTED",
                "the connected Bridge does not support playback-order changes",
            ));
        }
        state
            .rpc
            .call("player.setPlaybackOrder", json!({ "orderId": order_id }))
            .await?;
        let payload = state.rpc.call("player.getState", json!({})).await?;
        parse_remote::<PlayerState>(&payload, "player").ok_or_else(|| {
            ApiError::new(
                "PROTOCOL_ERROR",
                "player.getState returned an invalid player snapshot",
            )
        })?
    } else {
        let mut local = state.player.lock().clone();
        let order = local
            .available_playback_orders
            .iter()
            .find(|order| order.id == order_id)
            .cloned()
            .ok_or_else(|| ApiError::invalid(format!("unknown playback order: {order_id}")))?;
        local.active_playback_order = Some(order);
        local
    };
    // Bridge snapshots identify the playing handle from its path/subsong. The
    // frontend and Phoobarium's SQLite use the stable UUID derived from that same
    // location. Playback-order changes must cross the same canonicalization
    // boundary as ordinary player events, otherwise the emitted snapshot leaves
    // the dock holding an ID that cannot be used by library-backed actions such
    // as Heartbeat refresh.
    normalize_player_snapshot(&mut snapshot);
    let current = state.player.lock().clone();
    if snapshot.source.is_none() {
        snapshot.source = current.source.clone();
    }
    retain_managed_queue_binding(&mut snapshot, &current);
    *state.player.lock() = snapshot.clone();
    crate::tray::broadcast_player_state(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub fn library_list_roots(state: State<'_, AppState>) -> ApiResult<Vec<LibraryRoot>> {
    db::list_library_roots(&state.database.lock())
}

#[tauri::command]
pub async fn library_add_root(state: State<'_, AppState>) -> ApiResult<Option<LibraryRoot>> {
    let Some(path) = rfd::AsyncFileDialog::new()
        .set_title("选择 Phoobarium 媒体目录")
        .pick_folder()
        .await
        .map(|handle| handle.path().to_path_buf())
    else {
        return Ok(None);
    };
    Ok(Some(add_library_root_at(&state, &path)?))
}

/// Adds a media root from an explicit filesystem path (Linux harness / automation).
/// The folder-picker command remains the production UI entry; this does not
/// change Windows picker behavior.
#[tauri::command(rename_all = "camelCase")]
pub fn library_add_root_path(path: String, state: State<'_, AppState>) -> ApiResult<LibraryRoot> {
    add_library_root_at(&state, Path::new(&path))
}

fn add_library_root_at(state: &State<'_, AppState>, path: &Path) -> ApiResult<LibraryRoot> {
    let root = db::add_library_root(&state.database.lock(), path)?;
    state.scanner.refresh_watchers()?;
    Ok(root)
}

#[tauri::command(rename_all = "camelCase")]
pub fn library_remove_root(
    root_id: String,
    state: State<'_, AppState>,
) -> ApiResult<Vec<LibraryRoot>> {
    if !db::remove_library_root(&mut state.database.lock(), &root_id)? {
        return Err(ApiError::not_found(format!(
            "unknown library root: {root_id}"
        )));
    }
    state.scanner.refresh_watchers()?;
    db::list_library_roots(&state.database.lock())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn library_rescan(
    root_id: Option<String>,
    state: State<'_, AppState>,
) -> ApiResult<Vec<LibraryScanResult>> {
    let root_ids = match root_id {
        Some(root_id) => vec![root_id],
        None => db::list_library_roots(&state.database.lock())?
            .into_iter()
            .filter(|root| root.enabled)
            .map(|root| root.id)
            .collect(),
    };
    let mut results = Vec::with_capacity(root_ids.len());
    for root_id in root_ids {
        results.push(state.scanner.scan_root(&root_id).await?);
    }
    Ok(results)
}

#[tauri::command]
pub async fn migration_inspect_foobar(
    state: State<'_, AppState>,
) -> ApiResult<MigrationInspection> {
    let source_path = migration_source(&state);
    crate::migration::inspect(source_path, state.backend.managed_executable()).await
}

#[tauri::command(rename_all = "camelCase")]
pub fn migration_start(
    confirmed: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<MigrationStatus> {
    let source_path = migration_source(&state);
    crate::migration::start(
        app,
        state.paths.clone(),
        state.session.app_version.clone(),
        state.database.clone(),
        state.scanner.clone(),
        source_path,
        confirmed,
    )
}

fn migration_source(state: &State<'_, AppState>) -> Option<String> {
    let settings = state.settings.read();
    if let Some(path) = settings.foobar_path.as_ref() {
        return Some(path.to_string_lossy().into_owned());
    }
    let managed = state
        .backend
        .managed_executable()
        .to_string_lossy()
        .to_lowercase();
    foobar::discover(&settings)
        .candidates
        .into_iter()
        .find(|candidate| candidate.exists && candidate.path.to_lowercase() != managed)
        .map(|candidate| candidate.path)
}

#[tauri::command]
pub fn migration_get_status(state: State<'_, AppState>) -> ApiResult<MigrationStatus> {
    db::latest_migration_status(&state.database.lock())
}

#[tauri::command(rename_all = "camelCase")]
pub fn migration_cancel(
    migration_id: String,
    state: State<'_, AppState>,
) -> ApiResult<MigrationStatus> {
    if !db::cancel_migration(&state.database.lock(), &migration_id)? {
        return Err(ApiError::new(
            "migration_not_cancellable",
            "migration has already completed or cannot be cancelled",
        ));
    }
    db::get_migration_status(&state.database.lock(), &migration_id)
}

#[tauri::command(rename_all = "camelCase")]
pub fn get_lyrics(track_id: String, state: State<'_, AppState>) -> ApiResult<LyricsPayload> {
    let (track, cached) = {
        let database = state.database.lock();
        let track = db::get_track(&database, &track_id)?
            .ok_or_else(|| ApiError::not_found(format!("unknown track: {track_id}")))?;
        let cached = db::lyrics(&database, &track_id)?;
        (track, cached)
    };
    if cached
        .text
        .as_deref()
        .is_some_and(|text| !text.trim().is_empty())
    {
        return Ok(cached);
    }

    let Some(sidecar) = lyrics::load_sidecar(&track.path) else {
        return Ok(cached);
    };
    db::set_lyrics(
        &state.database.lock(),
        &track_id,
        &sidecar.text,
        &sidecar.source,
        sidecar.synced,
    )?;
    Ok(LyricsPayload {
        track_id,
        text: Some(sidecar.text),
        source: Some(sidecar.source),
        synced: sidecar.synced,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_artwork(
    track_id: String,
    size: u32,
    state: State<'_, AppState>,
) -> ApiResult<Option<String>> {
    artwork::get_or_create(
        &track_id,
        size,
        &state.paths,
        state.database.clone(),
        state.rpc.clone(),
    )
    .await
}

fn emit_playlist_changes(
    app: &AppHandle,
    state: &State<'_, AppState>,
    playlist: &PlaylistSummary,
) -> ApiResult<()> {
    let _ = app.emit("playlist-changed", playlist.clone());
    let _ = app.emit("library-changed", db::summary(&state.database.lock())?);
    Ok(())
}

fn queue_page_for_state(
    state: &State<'_, AppState>,
    offset: u32,
    limit: u32,
) -> ApiResult<QueuePage> {
    let autoplay_similar = state.settings.read().autoplay_similar;
    let mut page = db::queue_page(&state.database.lock(), offset, limit, autoplay_similar)?;
    page.current_index = state.player.lock().current_index;
    Ok(page)
}

fn validate_queue_expectation(
    track_ids: &[String],
    revision: u64,
    position: u64,
    expected_revision: Option<u64>,
    expected_track_id: Option<&str>,
) -> ApiResult<()> {
    if expected_revision.is_some_and(|expected| expected != revision) {
        return Err(ApiError::new(
            "STATE_CONFLICT",
            "播放队列已更新，请重试刚才的操作",
        ));
    }
    if let Some(expected_track_id) = expected_track_id {
        if track_ids
            .get(position as usize)
            .is_none_or(|track_id| track_id != expected_track_id)
        {
            return Err(ApiError::new(
                "STATE_CONFLICT",
                "目标歌曲的位置已经变化，请重试",
            ));
        }
    }
    Ok(())
}

async fn apply_queue_ids(
    track_ids: Vec<String>,
    source: Option<PlaybackSource>,
    app: &AppHandle,
    state: &State<'_, AppState>,
) -> ApiResult<QueuePage> {
    let _queue_guard = state.queue_mutation.lock().await;
    apply_queue_ids_locked(track_ids, source, app, state).await
}

async fn apply_queue_ids_locked(
    track_ids: Vec<String>,
    source: Option<PlaybackSource>,
    app: &AppHandle,
    state: &State<'_, AppState>,
) -> ApiResult<QueuePage> {
    let old_track_ids = db::queue_track_ids(&state.database.lock())?;
    let old_current_index = state.player.lock().current_index;
    let locations = db::track_locations_for_ids(&state.database.lock(), &track_ids)?;
    let bridge_revision = if state.rpc.is_connected() {
        Some(replace_bridge_queue_reconciled(&state.rpc, &locations).await?)
    } else {
        None
    };
    let queue =
        db::replace_queue_with_revision(&mut state.database.lock(), &track_ids, bridge_revision)?;
    {
        let mut player = state.player.lock();
        player.queue_revision = queue.revision;
        player.queue_total = queue.total;
        player.current_index = player.track.as_ref().and_then(|track| {
            remap_queue_occurrence(&old_track_ids, &track_ids, old_current_index, &track.id)
        });
        if let Some(source) = source {
            player.source = Some(source);
        }
        if queue.total == 0 {
            player.current_index = None;
            player.source = None;
            player.active = false;
        }
    }
    let page = queue_page_for_state(state, 0, DEFAULT_PAGE_LIMIT)?;
    let _ = app.emit("queue-changed", page.clone());
    // See the append-only path above: replacing/reordering the managed queue is
    // not a playback-position event. Emitting the cached full player snapshot
    // here would overwrite the frontend's newer interpolated progress.
    Ok(page)
}

fn remap_queue_occurrence(
    old_track_ids: &[String],
    new_track_ids: &[String],
    old_current_index: Option<u64>,
    current_track_id: &str,
) -> Option<u64> {
    let old_index = old_current_index
        .and_then(|index| usize::try_from(index).ok())
        .filter(|index| {
            old_track_ids
                .get(*index)
                .is_some_and(|id| id == current_track_id)
        });

    let occurrence = old_index.map(|index| {
        old_track_ids[..=index]
            .iter()
            .filter(|id| id.as_str() == current_track_id)
            .count()
    });

    match occurrence {
        Some(target) => new_track_ids
            .iter()
            .enumerate()
            .filter(|(_, id)| id.as_str() == current_track_id)
            .nth(target.saturating_sub(1))
            .map(|(index, _)| index as u64),
        None => new_track_ids
            .iter()
            .position(|id| id == current_track_id)
            .map(|index| index as u64),
    }
}

pub(crate) async fn replace_bridge_queue_reconciled(
    rpc: &crate::rpc::BridgeRpc,
    locations: &[(String, u32)],
) -> ApiResult<u64> {
    let live_revision = bridge_queue_revision(rpc).await?;
    match replace_bridge_queue(rpc, locations, live_revision).await {
        Ok(revision) => Ok(revision),
        Err(error) if is_queue_revision_conflict(&error) => {
            // A native foobar action can still advance the managed playlist
            // outside Phoobarium's mutex. Re-read the Bridge truth and retry the
            // whole atomic replacement once; never retry individual chunks.
            let refreshed_revision = bridge_queue_revision(rpc).await?;
            replace_bridge_queue(rpc, locations, refreshed_revision).await
        }
        Err(error) => Err(error),
    }
}

async fn bridge_queue_revision(rpc: &crate::rpc::BridgeRpc) -> ApiResult<u64> {
    let remote = rpc.call("player.getState", json!({})).await?;
    Ok(remote
        .get("queueRevision")
        .and_then(Value::as_u64)
        .unwrap_or_default())
}

fn is_queue_revision_conflict(error: &ApiError) -> bool {
    if error.code == "STATE_CONFLICT" {
        return true;
    }
    error.code == "NOT_READY"
        && (error.message.contains("queue revision mismatch")
            || error
                .message
                .contains("queue revision changed before the staged replacement committed"))
}

pub(crate) async fn replace_bridge_queue(
    rpc: &crate::rpc::BridgeRpc,
    locations: &[(String, u32)],
    base_revision: u64,
) -> ApiResult<u64> {
    if !rpc.supports("player.queue.chunked") {
        let paths = locations
            .iter()
            .map(|(path, _)| path.as_str())
            .collect::<Vec<_>>();
        let subsongs = locations
            .iter()
            .map(|(_, subsong)| *subsong)
            .collect::<Vec<_>>();
        let response = rpc
            .call(
                "player.replaceQueue",
                json!({
                    "baseRevision": base_revision,
                    "paths": paths,
                    "subsongs": subsongs,
                }),
            )
            .await?;
        return response
            .get("revision")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                ApiError::new(
                    "PROTOCOL_ERROR",
                    "player.replaceQueue did not return a queue revision",
                )
            });
    }

    let begin = rpc
        .call_with_timeout(
            "player.beginQueueReplace",
            json!({ "baseRevision": base_revision, "total": locations.len() }),
            BRIDGE_QUEUE_RPC_TIMEOUT,
        )
        .await?;
    let transaction_id = begin
        .get("transactionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApiError::new(
                "PROTOCOL_ERROR",
                "player.beginQueueReplace did not return transactionId",
            )
        })?
        .to_owned();

    for chunk in locations.chunks(BRIDGE_QUEUE_CHUNK_SIZE) {
        let paths = chunk
            .iter()
            .map(|(path, _)| path.as_str())
            .collect::<Vec<_>>();
        let subsongs = chunk
            .iter()
            .map(|(_, subsong)| *subsong)
            .collect::<Vec<_>>();
        if let Err(error) = rpc
            .call_with_timeout(
                "player.appendQueueChunk",
                json!({
                    "transactionId": transaction_id,
                    "paths": paths,
                    "subsongs": subsongs,
                }),
                BRIDGE_QUEUE_RPC_TIMEOUT,
            )
            .await
        {
            let _ = rpc
                .call_with_timeout(
                    "player.cancelQueueReplace",
                    json!({ "transactionId": transaction_id }),
                    BRIDGE_QUEUE_RPC_TIMEOUT,
                )
                .await;
            return Err(error);
        }
    }

    match rpc
        .call_with_timeout(
            "player.commitQueueReplace",
            json!({ "transactionId": transaction_id }),
            BRIDGE_QUEUE_RPC_TIMEOUT,
        )
        .await
    {
        Ok(response) => response
            .get("revision")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                ApiError::new(
                    "PROTOCOL_ERROR",
                    "player.commitQueueReplace did not return a queue revision",
                )
            }),
        Err(error) => {
            let _ = rpc
                .call_with_timeout(
                    "player.cancelQueueReplace",
                    json!({ "transactionId": transaction_id }),
                    BRIDGE_QUEUE_RPC_TIMEOUT,
                )
                .await;
            Err(error)
        }
    }
}

fn move_track(
    state: &State<'_, AppState>,
    player: &mut PlayerState,
    delta: isize,
) -> ApiResult<()> {
    let track_ids = db::resolve_playback_source(
        &state.database.lock(),
        &PlaybackSource::Library {
            view: Some("tracks".into()),
            query: None,
            sort: None,
        },
    )?;
    if track_ids.is_empty() {
        return Err(ApiError::not_found("the media library is empty"));
    }
    let current_index = player
        .track
        .as_ref()
        .and_then(|current| {
            track_ids
                .iter()
                .position(|track_id| track_id == &current.id)
        })
        .unwrap_or(0);
    let next_index = (current_index as isize + delta).rem_euclid(track_ids.len() as isize) as usize;
    let track = db::get_track(&state.database.lock(), &track_ids[next_index])?
        .ok_or_else(|| ApiError::not_found("the selected track no longer exists"))?;
    player.position_ms = 0;
    player.duration_ms = track.duration_ms;
    player.track = Some(track);
    player.status = PlaybackStatus::Playing;
    Ok(())
}

fn validated_limit(limit: Option<u32>) -> ApiResult<u32> {
    let limit = limit.unwrap_or(DEFAULT_PAGE_LIMIT);
    if limit == 0 || limit > MAX_PAGE_LIMIT {
        return Err(ApiError::invalid(format!(
            "limit must be between 1 and {MAX_PAGE_LIMIT}"
        )));
    }
    Ok(limit)
}

fn numeric_value(value: Option<&Value>, key: &str) -> Option<f64> {
    value.and_then(|value| {
        value
            .as_f64()
            .or_else(|| value.get(key).and_then(Value::as_f64))
            .or_else(|| value.get("value").and_then(Value::as_f64))
    })
}

fn boolean_value(value: Option<&Value>, key: &str) -> Option<bool> {
    value.and_then(|value| {
        value
            .as_bool()
            .or_else(|| value.get(key).and_then(Value::as_bool))
            .or_else(|| value.get("value").and_then(Value::as_bool))
    })
}

fn string_value(value: Option<&Value>, key: &str) -> Option<String> {
    value.and_then(|value| {
        value
            .as_str()
            .map(str::to_owned)
            .or_else(|| value.get(key).and_then(Value::as_str).map(str::to_owned))
            .or_else(|| {
                value
                    .get("value")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
    })
}

fn string_array_value(value: Option<&Value>, key: &str) -> Option<Vec<String>> {
    value
        .and_then(|value| value.get(key))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
}

fn normalized_command(kind: &str) -> String {
    kind.chars()
        .filter(|character| !matches!(character, '-' | '_' | ' '))
        .flat_map(char::to_lowercase)
        .collect()
}

fn parse_remote<T: DeserializeOwned>(value: &Value, nested_key: &str) -> Option<T> {
    serde_json::from_value(value.clone()).ok().or_else(|| {
        value
            .get(nested_key)
            .cloned()
            .and_then(|nested| serde_json::from_value(nested).ok())
    })
}

fn parse_player_snapshot(value: &Value) -> Option<PlayerState> {
    let candidate = value
        .get("player")
        .filter(|nested| nested.get("status").is_some())
        .unwrap_or(value);
    candidate
        .get("status")
        .is_some()
        .then(|| serde_json::from_value(candidate.clone()).ok())
        .flatten()
}

fn normalize_player_snapshot(snapshot: &mut PlayerState) {
    if let Some(track) = snapshot.track.as_mut() {
        db::normalize_track_identity(track);
    }
}

pub(crate) fn retain_managed_queue_binding(snapshot: &mut PlayerState, current: &PlayerState) {
    if snapshot.queue_revision == 0 && current.queue_revision > 0 {
        snapshot.queue_revision = current.queue_revision;
        snapshot.queue_total = current.queue_total;
        snapshot.current_index = current.current_index;
        return;
    }

    // Changing foobar's playback order can briefly make
    // get_playing_item_location() return false even though the same handle is
    // still playing from the same managed queue. Treat that missing index as a
    // transient observation; otherwise the frontend appears to remove and then
    // reinsert the current row when the next state event arrives.
    let same_track = snapshot
        .track
        .as_ref()
        .zip(current.track.as_ref())
        .is_some_and(|(next, previous)| next.id == previous.id);
    let same_queue = snapshot.queue_revision == current.queue_revision
        && snapshot.queue_total == current.queue_total;
    if snapshot.current_index.is_none()
        && current.current_index.is_some()
        && same_track
        && same_queue
    {
        snapshot.current_index = current.current_index;
    }
}

#[cfg(test)]
mod command_tests {
    use super::{
        heartbeat_excluded_track_ids, heartbeat_queue_from_seed, heartbeat_seed_queue,
        heartbeat_session_seed_ids, is_queue_revision_conflict, normalize_player_snapshot,
        parse_player_snapshot, remap_queue_occurrence, replace_heartbeat_tail,
        retain_managed_queue_binding, should_seed_heartbeat_context, validate_queue_expectation,
    };
    use crate::error::ApiError;
    use crate::models::{PlayerState, Track};
    use serde_json::json;

    #[test]
    fn player_acknowledgement_is_not_treated_as_a_stopped_snapshot() {
        assert!(parse_player_snapshot(&json!({})).is_none());
        assert!(parse_player_snapshot(&json!({ "player": {} })).is_none());
    }

    #[test]
    fn player_snapshot_requires_and_preserves_status() {
        let snapshot = parse_player_snapshot(&json!({
            "status": "playing",
            "track": null,
            "positionMs": 1200,
            "durationMs": 5000
        }))
        .expect("valid player snapshot");
        assert!(matches!(
            snapshot.status,
            crate::models::PlaybackStatus::Playing
        ));
        assert_eq!(snapshot.position_ms, 1200);
    }

    #[test]
    fn playback_order_snapshot_uses_the_library_track_identity() {
        let path = r"C:\Music\Album\Track.flac";
        let mut snapshot = PlayerState {
            track: Some(Track {
                id: "bridge-location-id".into(),
                path: path.into(),
                subsong: 2,
                ..Track::default()
            }),
            ..PlayerState::default()
        };

        normalize_player_snapshot(&mut snapshot);

        assert_eq!(
            snapshot.track.expect("playing track").id,
            crate::db::stable_track_id_for_subsong(path, 2)
        );
    }

    #[test]
    fn playback_order_refresh_keeps_the_current_queue_position_when_foobar_omits_it() {
        let current = PlayerState {
            track: Some(Track {
                id: "playing-track".into(),
                ..Track::default()
            }),
            queue_revision: 12,
            queue_total: 31,
            current_index: Some(7),
            ..PlayerState::default()
        };
        let mut refreshed = current.clone();
        refreshed.current_index = None;

        retain_managed_queue_binding(&mut refreshed, &current);

        assert_eq!(refreshed.current_index, Some(7));
    }

    #[test]
    fn queue_position_is_not_carried_to_a_different_playing_track() {
        let current = PlayerState {
            track: Some(Track {
                id: "previous-track".into(),
                ..Track::default()
            }),
            queue_revision: 12,
            queue_total: 31,
            current_index: Some(7),
            ..PlayerState::default()
        };
        let mut refreshed = PlayerState {
            track: Some(Track {
                id: "external-track".into(),
                ..Track::default()
            }),
            queue_revision: 12,
            queue_total: 31,
            current_index: None,
            ..PlayerState::default()
        };

        retain_managed_queue_binding(&mut refreshed, &current);

        assert_eq!(refreshed.current_index, None);
    }

    #[test]
    fn queue_retry_only_accepts_explicit_revision_conflicts() {
        assert!(is_queue_revision_conflict(&ApiError::new(
            "STATE_CONFLICT",
            "queue revision mismatch",
        )));
        assert!(is_queue_revision_conflict(&ApiError::new(
            "NOT_READY",
            "queue revision changed before the staged replacement committed",
        )));
        assert!(!is_queue_revision_conflict(&ApiError::new(
            "NOT_READY",
            "a chunked queue replacement is still active",
        )));
        assert!(!is_queue_revision_conflict(&ApiError::new(
            "NOT_READY",
            "request timed out",
        )));
    }

    #[test]
    fn heartbeat_refresh_keeps_history_and_replaces_the_future_tail() {
        let queue = ["past", "current", "next-a", "next-b"].map(str::to_owned);
        let recommendations = ["radio-a", "radio-b", "radio-c"]
            .map(str::to_owned)
            .to_vec();
        assert_eq!(
            replace_heartbeat_tail(&queue, 1, recommendations),
            ["past", "current", "radio-a", "radio-b", "radio-c"]
        );
    }

    #[test]
    fn heartbeat_refresh_does_not_exclude_the_discarded_future_tail() {
        let queue = ["past", "current", "future-a", "future-b"].map(str::to_owned);
        let recent = ["recent"].map(str::to_owned);

        assert_eq!(
            heartbeat_excluded_track_ids(&queue, 1, &recent, true),
            ["past", "current", "recent"]
        );
        assert_eq!(
            heartbeat_excluded_track_ids(&queue, 1, &recent, false),
            ["past", "current", "future-a", "future-b", "recent"]
        );
    }

    #[test]
    fn heartbeat_session_seeds_take_the_last_three_recent_tracks() {
        let recent = ["older", "mid", "prev", "current"].map(str::to_owned);
        assert_eq!(
            heartbeat_session_seed_ids(&recent, "current"),
            ["mid", "prev", "current"]
        );
        assert_eq!(
            heartbeat_session_seed_ids(&["a".into(), "b".into()], "playing"),
            ["a", "b", "playing"]
        );
        assert_eq!(heartbeat_session_seed_ids(&[], "solo"), ["solo"]);
    }

    #[test]
    fn heartbeat_uses_the_canonical_track_when_the_persisted_queue_is_stale() {
        let stale_queue = ["old-a", "old-b"].map(str::to_owned);
        assert_eq!(
            heartbeat_seed_queue(&stale_queue, "playing-now"),
            (vec!["playing-now".to_owned()], 0)
        );
    }

    #[test]
    fn heartbeat_playback_context_starts_a_fresh_radio_queue_at_the_seed() {
        let recommendations = ["radio-a", "radio-b", "radio-c"]
            .map(str::to_owned)
            .to_vec();

        assert_eq!(
            heartbeat_queue_from_seed("selected".to_owned(), recommendations),
            ["selected", "radio-a", "radio-b", "radio-c"]
        );
    }

    #[test]
    fn saved_resume_context_preserves_its_existing_heartbeat_tail() {
        assert!(should_seed_heartbeat_context(true, None));
        assert!(!should_seed_heartbeat_context(true, Some("saved-context")));
        assert!(!should_seed_heartbeat_context(false, None));
    }

    #[test]
    fn queue_rewrite_keeps_the_same_duplicate_occurrence() {
        let old = ["a", "duplicate", "b", "duplicate", "c"].map(str::to_owned);
        let new = ["a", "b", "duplicate", "c", "duplicate"].map(str::to_owned);

        assert_eq!(
            remap_queue_occurrence(&old, &new, Some(3), "duplicate"),
            Some(4)
        );
    }

    #[test]
    fn stale_queue_positions_are_rejected_before_mutation() {
        let ids = ["first", "second"].map(str::to_owned);
        assert!(validate_queue_expectation(&ids, 8, 1, Some(8), Some("second")).is_ok());
        assert_eq!(
            validate_queue_expectation(&ids, 8, 1, Some(7), Some("second"))
                .unwrap_err()
                .code,
            "STATE_CONFLICT"
        );
        assert_eq!(
            validate_queue_expectation(&ids, 8, 1, Some(8), Some("first"))
                .unwrap_err()
                .code,
            "STATE_CONFLICT"
        );
    }
}
