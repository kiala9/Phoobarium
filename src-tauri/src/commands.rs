use crate::{
    db,
    error::{ApiError, ApiResult},
    foobar::{self, BridgeInstallResult, NativeUiResult},
    models::{
        BootstrapPayload, BridgeStatus, FoobarDiscovery, HomeSection, LibraryPage, LyricsPayload,
        Palette, PlaybackStatus, PlayerCommand, PlayerState, PlaylistSummary, QueuePayload,
    },
    state::AppState,
};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};

const DEFAULT_PAGE_LIMIT: u32 = 50;
const MAX_PAGE_LIMIT: u32 = 250;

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
        library,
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
pub fn hide_native_ui(state: State<'_, AppState>) -> ApiResult<NativeUiResult> {
    foobar::request_native_ui(&state.settings.read(), false)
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
    if state.rpc.is_connected() && !matches!(normalized.as_str(), "mock" | "setmock") {
        let (method, params) = player_rpc_request(&command, &normalized)?;
        let result = state.rpc.call(method, params).await?;
        let snapshot = parse_remote::<PlayerState>(&result, "player").unwrap_or_else(|| {
            let mut optimistic = apply_local_player_command(&command, &normalized, &state)
                .unwrap_or_else(|_| state.player.lock().clone());
            optimistic.mock = false;
            optimistic
        });
        let mut snapshot = snapshot;
        if let Some(track) = snapshot.track.as_mut() {
            db::normalize_track_identity(track);
        }
        snapshot.mock = false;
        *state.player.lock() = snapshot.clone();
        let _ = app.emit("player-state", snapshot.clone());
        return Ok(snapshot);
    }

    let snapshot = apply_local_player_command(&command, &normalized, &state)?;
    let _ = app.emit("player-state", snapshot.clone());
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
) -> ApiResult<(&'static str, Value)> {
    let request = match normalized {
        "play" => (
            "player.play",
            string_value(command.value.as_ref(), "trackId")
                .map(|track_id| json!({ "trackId": track_id }))
                .unwrap_or_else(|| json!({})),
        ),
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
    if state.rpc.is_connected() {
        match state.rpc.call("playlist.list", json!({})).await {
            Ok(result) => {
                if let Some(playlists) = parse_remote::<Vec<PlaylistSummary>>(&result, "playlists")
                    .or_else(|| parse_remote::<Vec<PlaylistSummary>>(&result, "items"))
                {
                    return Ok(playlists);
                }
                tracing::warn!("bridge playlist.list returned an unrecognized payload");
            }
            Err(error) => {
                tracing::warn!(%error, "bridge playlist.list failed; using cached playlists")
            }
        }
    }
    db::playlists(&state.database.lock())
}

#[tauri::command]
pub async fn list_queue(state: State<'_, AppState>) -> ApiResult<QueuePayload> {
    if state.rpc.is_connected() {
        match state.rpc.call("queue.get", json!({})).await {
            Ok(result) => {
                if let Some(queue) = parse_remote::<QueuePayload>(&result, "queue") {
                    return Ok(queue);
                }
                if let Some(items) = parse_remote::<Vec<crate::models::QueueItem>>(&result, "items")
                {
                    return Ok(QueuePayload {
                        total: items.len() as u64,
                        items,
                    });
                }
                if let Some(tracks) = parse_remote::<Vec<crate::models::Track>>(&result, "items") {
                    let items = tracks
                        .into_iter()
                        .enumerate()
                        .map(|(position, track)| crate::models::QueueItem {
                            position: position as u32,
                            track,
                        })
                        .collect::<Vec<_>>();
                    return Ok(QueuePayload {
                        total: items.len() as u64,
                        items,
                    });
                }
                tracing::warn!("bridge queue.get returned an unrecognized payload");
            }
            Err(error) => tracing::warn!(%error, "bridge queue.get failed; using cached queue"),
        }
    }
    db::queue(&state.database.lock())
}

#[tauri::command(rename_all = "camelCase")]
pub fn get_lyrics(track_id: String, state: State<'_, AppState>) -> ApiResult<LyricsPayload> {
    if db::get_track(&state.database.lock(), &track_id)?.is_none() {
        return Err(ApiError::not_found(format!("unknown track: {track_id}")));
    }
    db::lyrics(&state.database.lock(), &track_id)
}

fn move_track(
    state: &State<'_, AppState>,
    player: &mut PlayerState,
    delta: isize,
) -> ApiResult<()> {
    let tracks = db::list_tracks(&state.database.lock(), "tracks", None, 0, MAX_PAGE_LIMIT)?.items;
    if tracks.is_empty() {
        return Err(ApiError::not_found("the media library is empty"));
    }
    let current_index = player
        .track
        .as_ref()
        .and_then(|current| tracks.iter().position(|track| track.id == current.id))
        .unwrap_or(0);
    let next_index = (current_index as isize + delta).rem_euclid(tracks.len() as isize) as usize;
    let track = tracks[next_index].clone();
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
