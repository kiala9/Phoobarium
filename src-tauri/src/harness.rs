//! Linux development harness control socket.
//!
//! Enabled only when `PHOOBARIUM_HARNESS=1`. Windows production never compiles
//! this module. The socket path is `$PHOOBARIUM_DATA_ROOT/run/harness.sock`
//! (default `~/.local/share/Foobaka/run/harness.sock`).

use crate::{
    commands,
    error::ApiError,
    models::{PlaybackContext, PlaybackSource, PlayerCommand},
    state::AppState,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
};

pub fn maybe_spawn(app: AppHandle) {
    if std::env::var_os("PHOOBARIUM_HARNESS").as_deref() != Some("1".as_ref()) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(error) = serve(app).await {
            tracing::warn!(%error, "linux harness control socket stopped");
        }
    });
}

async fn serve(app: AppHandle) -> std::io::Result<()> {
    let socket_path = harness_socket_path();
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(&socket_path);
    let listener = UnixListener::bind(&socket_path)?;
    tracing::info!(path = %socket_path.display(), "linux harness control socket listening");
    loop {
        let (stream, _) = listener.accept().await?;
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = handle_client(app, stream).await {
                tracing::debug!(%error, "harness client disconnected");
            }
        });
    }
}

pub fn harness_socket_path() -> PathBuf {
    crate::session::product_root()
        .map(|root| root.join("run").join("harness.sock"))
        .unwrap_or_else(|_| PathBuf::from("/tmp/phoobarium-harness.sock"))
}

#[derive(Debug, Deserialize)]
struct HarnessRequest {
    id: String,
    method: String,
    #[serde(default)]
    params: Value,
}

async fn handle_client(app: AppHandle, stream: tokio::net::UnixStream) -> std::io::Result<()> {
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let request: HarnessRequest = match serde_json::from_str(trimmed) {
            Ok(request) => request,
            Err(error) => {
                writer
                    .write_all(
                        format!(
                            "{}\n",
                            json!({
                                "id": Value::Null,
                                "ok": false,
                                "error": { "code": "INVALID_ARGUMENT", "message": error.to_string() }
                            })
                        )
                        .as_bytes(),
                    )
                    .await?;
                continue;
            }
        };
        let response = match dispatch(&app, &request).await {
            Ok(result) => json!({ "id": request.id, "ok": true, "result": result }),
            Err(error) => json!({
                "id": request.id,
                "ok": false,
                "error": { "code": error.code, "message": error.message, "details": error.details }
            }),
        };
        writer
            .write_all(format!("{response}\n").as_bytes())
            .await?;
    }
    Ok(())
}

async fn dispatch(app: &AppHandle, request: &HarnessRequest) -> Result<Value, ApiError> {
    let state = app.state::<AppState>();
    match request.method.as_str() {
        "bootstrap" => serde_json::to_value(commands::get_app_bootstrap(state)?)
            .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string())),
        "bridge.status" => serde_json::to_value(commands::get_bridge_status(state))
            .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string())),
        "library.addRoot" => {
            let path = request
                .params
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| ApiError::invalid("library.addRoot requires path"))?;
            serde_json::to_value(commands::library_add_root_path(path.to_owned(), state)?)
                .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "library.rescan" => {
            let root_id = request
                .params
                .get("rootId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            serde_json::to_value(commands::library_rescan(root_id, state).await?)
                .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "library.tracks" => {
            let offset = request
                .params
                .get("offset")
                .and_then(Value::as_u64)
                .map(|value| value as u32);
            let limit = request
                .params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value as u32);
            serde_json::to_value(commands::library_list_tracks(
                Some("tracks".into()),
                None,
                None,
                offset,
                limit,
                state,
            )?)
            .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "library.setFavorite" => {
            let track_id = request
                .params
                .get("trackId")
                .and_then(Value::as_str)
                .ok_or_else(|| ApiError::invalid("library.setFavorite requires trackId"))?
                .to_owned();
            let favorite = request
                .params
                .get("favorite")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            serde_json::to_value(commands::library_set_favorite(
                track_id,
                favorite,
                app.clone(),
                state,
            )?)
            .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "queue.setAutoplay" => {
            let autoplay = request
                .params
                .get("autoplaySimilar")
                .and_then(Value::as_bool)
                .ok_or_else(|| ApiError::invalid("queue.setAutoplay requires autoplaySimilar"))?;
            serde_json::to_value(commands::queue_set_autoplay(autoplay, app.clone(), state)?)
                .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "queue.maybeExtend" => {
            let track_id = request
                .params
                .get("currentTrackId")
                .and_then(Value::as_str)
                .ok_or_else(|| ApiError::invalid("queue.maybeExtend requires currentTrackId"))?
                .to_owned();
            let force = request.params.get("force").and_then(Value::as_bool);
            serde_json::to_value(
                commands::queue_maybe_extend(track_id, force, app.clone(), state).await?,
            )
            .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "queue.page" => {
            let offset = request
                .params
                .get("offset")
                .and_then(Value::as_u64)
                .map(|value| value as u32);
            let limit = request
                .params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value as u32);
            serde_json::to_value(commands::queue_get_page(offset, limit, state)?)
                .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "player.playContext" => {
            let start_track_id = request
                .params
                .get("startTrackId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let context = PlaybackContext {
                source: PlaybackSource::Library {
                    view: Some("tracks".into()),
                    query: None,
                    sort: None,
                },
                start_track_id,
                resume_context_id: None,
            };
            serde_json::to_value(commands::player_play_context(context, app.clone(), state).await?)
                .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        "player.getState" => serde_json::to_value(commands::player_get_state(state).await?)
            .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string())),
        "player.command" => {
            let kind = request
                .params
                .get("kind")
                .and_then(Value::as_str)
                .ok_or_else(|| ApiError::invalid("player.command requires kind"))?
                .to_owned();
            let value = request.params.get("value").cloned();
            serde_json::to_value(
                commands::player_command(
                    PlayerCommand { kind, value },
                    app.clone(),
                    state,
                )
                .await?,
            )
            .map_err(|error| ApiError::new("PROTOCOL_ERROR", error.to_string()))
        }
        other => Err(ApiError::invalid(format!(
            "unsupported harness method: {other}"
        ))),
    }
}
