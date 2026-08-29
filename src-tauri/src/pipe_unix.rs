//! Unix-domain-socket transport for the Bridge protocol.
//!
//! Windows keeps the named-pipe implementation in `pipe.rs`. This module is
//! compiled only on unix so production Windows behavior is unchanged.

use crate::{
    backend::BackendManager,
    commands, db,
    models::{AudioSettings, BridgeLifecycle, BridgeStatus, PlaybackStatus, PlayerState},
    protocol::{read_client_frame, write_server_frame, ClientFrame, ServerFrame},
    rpc::{normalize_bridge_error_code, BridgeRpc},
    session::SessionDescriptor,
    state::append_operational_log,
};
use parking_lot::{Mutex, RwLock};
use rusqlite::Connection;
use serde_json::Value;
use std::{
    io,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::{
    net::{UnixListener, UnixStream},
    sync::mpsc,
};

const WRITER_QUEUE_CAPACITY: usize = 128;
const PLAYER_REFRESH_SETTLE: Duration = Duration::from_millis(72);
const EXPECTED_BRIDGE_CLIENT: &str = "foo_phoobarium_bridge";
const EXPECTED_BRIDGE_VERSION: &str = "0.4.2";
const EXPECTED_BRIDGE_ARCHITECTURE: &str = "x64";
const REQUIRED_BRIDGE_CAPABILITIES: &[&str] = &["bridge.core", "bridge.v2"];
static PLAYER_REFRESH_REVISION: AtomicU64 = AtomicU64::new(0);
static LAST_CANONICAL_SYNC: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn mark_canonical_sync() {
    *LAST_CANONICAL_SYNC
        .get_or_init(|| RwLock::new(None))
        .write() = Some(chrono::Utc::now().to_rfc3339());
}

pub fn last_canonical_sync() -> Option<String> {
    LAST_CANONICAL_SYNC
        .get_or_init(|| RwLock::new(None))
        .read()
        .clone()
}

fn should_retain_previous_position(status: &PlaybackStatus) -> bool {
    !matches!(status, PlaybackStatus::Stopped)
}

const SERVER_CAPABILITIES: &[&str] = &[
    "bridge.core",
    "bridge.v2",
    "player.read",
    "player.control",
    "player.queue",
    "player.queue.chunked",
    "player.queue.current-preserving-replace",
    "player.playback-order",
    "media.inspect",
    "library.roots",
    "playlist.read",
    "queue.read",
    "artwork.read",
    "audio.read",
    "audio.write",
    "audio.settings.read",
    "audio.settings.write",
    "audio.output",
    "audio.dsp",
    "audio.replaygain",
    "audio.replayGain",
    "audio.playbackOrder",
    "audio.playback",
    "audio.buffering",
    "audio.decoding",
    "audio.decoding.inventory",
    "audio.network",
    "audio.advanced",
    "audio.components",
    "host.openPreferences",
    "host.preferences.catalog",
    "host.lifecycle",
];

fn validate_bridge_identity(
    client: &str,
    bridge_version: &str,
    architecture: &str,
    capabilities: &[String],
) -> Result<(), (&'static str, String)> {
    if client != EXPECTED_BRIDGE_CLIENT {
        return Err((
            "CLIENT_MISMATCH",
            format!("expected Bridge client {EXPECTED_BRIDGE_CLIENT}, received {client}"),
        ));
    }
    if bridge_version != EXPECTED_BRIDGE_VERSION {
        return Err((
            "BRIDGE_VERSION_MISMATCH",
            format!(
                "expected Bridge version {EXPECTED_BRIDGE_VERSION}, received {bridge_version}"
            ),
        ));
    }
    if architecture != EXPECTED_BRIDGE_ARCHITECTURE {
        return Err((
            "ARCHITECTURE_MISMATCH",
            format!(
                "expected Bridge architecture {EXPECTED_BRIDGE_ARCHITECTURE}, received {architecture}"
            ),
        ));
    }
    if let Some(missing) = REQUIRED_BRIDGE_CAPABILITIES.iter().find(|required| {
        !capabilities
            .iter()
            .any(|capability| capability == **required)
    }) {
        return Err((
            "CAPABILITY_MISMATCH",
            format!("Bridge is missing required capability {missing}"),
        ));
    }
    Ok(())
}

pub fn spawn(
    app: AppHandle,
    descriptor: SessionDescriptor,
    bridge: Arc<RwLock<BridgeStatus>>,
    player: Arc<Mutex<PlayerState>>,
    database: Arc<Mutex<Connection>>,
    ledger: Arc<crate::ledger::EventLedger>,
    queue_mutation: Arc<tokio::sync::Mutex<()>>,
    rpc: BridgeRpc,
    backend: Arc<BackendManager>,
    shutdown: Arc<AtomicBool>,
) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = run(
            app.clone(),
            &descriptor,
            bridge.clone(),
            player,
            database,
            ledger,
            queue_mutation,
            rpc,
            backend,
            shutdown,
        )
        .await
        {
            tracing::error!(%error, "unix-socket bridge server stopped unexpectedly");
            update_status(
                &app,
                &bridge,
                BridgeLifecycle::Faulted,
                None,
                Some(error.to_string()),
            );
        }
    });
}

async fn run(
    app: AppHandle,
    descriptor: &SessionDescriptor,
    bridge: Arc<RwLock<BridgeStatus>>,
    player: Arc<Mutex<PlayerState>>,
    database: Arc<Mutex<Connection>>,
    ledger: Arc<crate::ledger::EventLedger>,
    queue_mutation: Arc<tokio::sync::Mutex<()>>,
    rpc: BridgeRpc,
    backend: Arc<BackendManager>,
    shutdown: Arc<AtomicBool>,
) -> io::Result<()> {
    let socket_path = Path::new(&descriptor.pipe_name);
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(socket_path);
    let listener = UnixListener::bind(socket_path)?;
    tracing::info!(path = %descriptor.pipe_name, "unix-socket bridge listening");

    while !shutdown.load(Ordering::Acquire) {
        update_status(&app, &bridge, BridgeLifecycle::Listening, None, None);
        match tokio::time::timeout(Duration::from_millis(750), listener.accept()).await {
            Ok(Ok((stream, _))) => {
                update_status(&app, &bridge, BridgeLifecycle::Authenticating, None, None);
                if let Err(error) = serve_connection(
                    &app,
                    stream,
                    descriptor,
                    &bridge,
                    &player,
                    &database,
                    &ledger,
                    &queue_mutation,
                    &rpc,
                    &backend,
                )
                .await
                {
                    tracing::warn!(%error, "bridge client disconnected");
                    backend.mark_bridge_connected(false);
                    update_status(
                        &app,
                        &bridge,
                        BridgeLifecycle::Reconnecting,
                        None,
                        Some(error.to_string()),
                    );
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
            Ok(Err(error)) => {
                update_status(
                    &app,
                    &bridge,
                    BridgeLifecycle::Reconnecting,
                    None,
                    Some(error.to_string()),
                );
                tokio::time::sleep(Duration::from_millis(350)).await;
            }
            Err(_) => {}
        }
    }

    let _ = std::fs::remove_file(socket_path);
    update_status(&app, &bridge, BridgeLifecycle::Stopped, None, None);
    Ok(())
}

async fn serve_connection(
    app: &AppHandle,
    mut server: UnixStream,
    descriptor: &SessionDescriptor,
    bridge: &Arc<RwLock<BridgeStatus>>,
    player: &Arc<Mutex<PlayerState>>,
    database: &Arc<Mutex<Connection>>,
    ledger: &Arc<crate::ledger::EventLedger>,
    queue_mutation: &Arc<tokio::sync::Mutex<()>>,
    rpc: &BridgeRpc,
    backend: &Arc<BackendManager>,
) -> io::Result<()> {
    let hello = tokio::time::timeout(Duration::from_secs(8), read_client_frame(&mut server))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "bridge hello timed out"))??;

    let (
        client,
        client_capabilities,
        backend_instance_id,
        bridge_version,
        foobar_version,
        architecture,
    ) = match hello {
        ClientFrame::Hello {
            protocol_version,
            token,
            client,
            backend_instance_id,
            bridge_version,
            foobar_version,
            architecture,
            capabilities,
        } => {
            if protocol_version != crate::protocol::PROTOCOL_VERSION {
                write_server_frame(
                    &mut server,
                    &ServerFrame::Error {
                        id: None,
                        code: "VERSION_MISMATCH".into(),
                        message: format!(
                            "expected protocol {}, received {protocol_version}",
                            crate::protocol::PROTOCOL_VERSION
                        ),
                        details: Value::Null,
                    },
                )
                .await?;
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "bridge protocol version mismatch",
                ));
            }
            if token != descriptor.token {
                write_server_frame(
                    &mut server,
                    &ServerFrame::Error {
                        id: None,
                        code: "AUTH_FAILED".into(),
                        message: "invalid session token".into(),
                        details: Value::Null,
                    },
                )
                .await?;
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "invalid session token",
                ));
            }
            if backend_instance_id != descriptor.backend_instance_id {
                write_server_frame(
                    &mut server,
                    &ServerFrame::Error {
                        id: None,
                        code: "INSTANCE_MISMATCH".into(),
                        message: "bridge connected from a different foobar2000 instance".into(),
                        details: Value::Null,
                    },
                )
                .await?;
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "backend instance id mismatch",
                ));
            }
            if let Err((code, message)) =
                validate_bridge_identity(&client, &bridge_version, &architecture, &capabilities)
            {
                write_server_frame(
                    &mut server,
                    &ServerFrame::Error {
                        id: None,
                        code: code.into(),
                        message: message.clone(),
                        details: Value::Null,
                    },
                )
                .await?;
                return Err(io::Error::new(io::ErrorKind::InvalidData, message));
            }
            (
                client,
                capabilities,
                backend_instance_id,
                bridge_version,
                foobar_version,
                architecture,
            )
        }
        _ => {
            write_server_frame(
                &mut server,
                &ServerFrame::Error {
                    id: None,
                    code: "PROTOCOL_ERROR".into(),
                    message: "first bridge frame must be HELLO".into(),
                    details: Value::Null,
                },
            )
            .await?;
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "first bridge frame must be HELLO",
            ));
        }
    };
    let capabilities = SERVER_CAPABILITIES
        .iter()
        .filter(|capability| {
            client_capabilities
                .iter()
                .any(|client_capability| client_capability == **capability)
        })
        .map(|capability| (*capability).to_owned())
        .collect::<Vec<_>>();
    tracing::info!(client = %client, ?capabilities, "bridge handshake accepted");
    append_operational_log("bridge handshake accepted");
    write_server_frame(
        &mut server,
        &ServerFrame::Welcome {
            session: format!("phoobarium-next-{}", descriptor.pid),
            backend_instance_id: descriptor.backend_instance_id.clone(),
            capabilities: capabilities.clone(),
        },
    )
    .await?;

    let (mut reader, mut writer) = tokio::io::split(server);
    let (writer_sender, mut writer_receiver) = mpsc::channel(WRITER_QUEUE_CAPACITY);
    let heartbeat_sender = writer_sender.clone();
    let generation = rpc.attach_with_capabilities(writer_sender, capabilities);
    let _ = heartbeat_sender.try_send(ServerFrame::Ping {
        id: format!("connect-{generation}"),
    });
    {
        let mut status = bridge.write();
        status.state = BridgeLifecycle::Connected;
        status.connected_client = Some(client);
        status.backend_instance_id = Some(backend_instance_id);
        status.bridge_version = Some(bridge_version);
        status.foobar_version = Some(foobar_version);
        status.architecture = Some(architecture);
        status.last_error = None;
        status.since = chrono::Utc::now().to_rfc3339();
        let _ = app.emit("bridge-status", status.clone());
    }
    backend.mark_bridge_connected(true);
    restore_managed_queue(
        app.clone(),
        player.clone(),
        database.clone(),
        queue_mutation.clone(),
        rpc.clone(),
    );
    request_audio_settings_refresh(app.clone(), rpc.clone());

    let writer_task = tauri::async_runtime::spawn(async move {
        while let Some(frame) = writer_receiver.recv().await {
            write_server_frame(&mut writer, &frame).await?;
        }
        Ok::<_, io::Error>(())
    });
    let result = loop {
        match read_client_frame(&mut reader).await {
            Ok(frame) => handle_client_frame(app, player, rpc, ledger, database, frame),
            Err(error) => {
                append_operational_log(&format!("bridge read ended: {error}"));
                break Err(error);
            }
        }
    };
    rpc.detach(generation, "unix-socket connection closed");
    writer_task.abort();
    result
}

fn handle_client_frame(
    app: &AppHandle,
    player: &Arc<Mutex<PlayerState>>,
    rpc: &BridgeRpc,
    ledger: &Arc<crate::ledger::EventLedger>,
    database: &Arc<Mutex<Connection>>,
    frame: ClientFrame,
) {
    match frame {
        ClientFrame::Response { id, result } => {
            if rpc.resolve_response(&id, result) {
                append_operational_log(&format!("bridge response resolved: {id}"));
            } else {
                tracing::debug!(request_id = %id, "late or unknown bridge response");
                append_operational_log(&format!("late or unknown bridge response: {id}"));
            }
        }
        ClientFrame::Error {
            id,
            code,
            message,
            details,
        } => {
            if let Some(id) = id {
                if !rpc.resolve_error_with_details(
                    &id,
                    normalize_bridge_error_code(&code),
                    message,
                    details.clone(),
                ) {
                    tracing::debug!(
                        request_id = %id,
                        details_present = !details.is_null(),
                        "late bridge error"
                    );
                }
            } else {
                tracing::warn!(
                    code = %normalize_bridge_error_code(&code),
                    message_bytes = message.len(),
                    details_present = !details.is_null(),
                    "bridge protocol error"
                );
            }
        }
        ClientFrame::Event {
            sequence,
            event,
            data,
        } => handle_event(app, player, rpc, ledger, database, sequence, &event, data),
        ClientFrame::Pong { sequence, id } => {
            tracing::trace!(sequence, ping_id = %id, "bridge pong");
        }
        ClientFrame::Binary { bytes } => {
            tracing::debug!(byte_len = bytes.len(), "received bridge binary frame");
        }
        ClientFrame::Hello { .. } => {
            tracing::warn!("ignored repeated bridge HELLO");
        }
    }
}

fn handle_event(
    app: &AppHandle,
    player: &Arc<Mutex<PlayerState>>,
    rpc: &BridgeRpc,
    ledger: &Arc<crate::ledger::EventLedger>,
    database: &Arc<Mutex<Connection>>,
    sequence: u64,
    event: &str,
    data: Value,
) {
    match event {
        "playback.changed" | "track.changed" | "player.changed" => {
            ledger.ingest_bridge_json(event, &data, |track_id| {
                crate::db::track_file_size(&database.lock(), track_id)
                    .ok()
                    .flatten()
            });
            tracing::trace!(sequence, event, "refreshing canonical player state");
            request_player_refresh(
                app.clone(),
                player.clone(),
                rpc.clone(),
                PLAYER_REFRESH_SETTLE,
            );
        }
        "library.changed" | "library.snapshot" | "library.snapshotPage" => tracing::debug!(
            sequence,
            event,
            "ignored backend library event; Phoobarium owns the media library"
        ),
        "artwork.ready" => {
            tracing::trace!(sequence, "ignored bridge artwork.ready event");
        }
        "audio.settingsChanged" => {
            let _ = app.emit("audio-settings", data);
        }
        _ => tracing::debug!(sequence, event, "ignored unknown bridge event"),
    }
}

fn request_player_refresh(
    app: AppHandle,
    player: Arc<Mutex<PlayerState>>,
    rpc: BridgeRpc,
    settle: Duration,
) {
    let revision = PLAYER_REFRESH_REVISION.fetch_add(1, Ordering::AcqRel) + 1;
    tauri::async_runtime::spawn(async move {
        if !settle.is_zero() {
            tokio::time::sleep(settle).await;
        }
        if PLAYER_REFRESH_REVISION.load(Ordering::Acquire) != revision {
            return;
        }
        let payload = match rpc.call("player.getState", serde_json::json!({})).await {
            Ok(payload) => payload,
            Err(error) => {
                tracing::debug!(%error, "could not refresh player state");
                return;
            }
        };
        if PLAYER_REFRESH_REVISION.load(Ordering::Acquire) != revision {
            return;
        }
        match serde_json::from_value::<PlayerState>(payload) {
            Ok(mut next_player) => {
                if let Some(track) = next_player.track.as_mut() {
                    db::normalize_track_identity(track);
                }
                next_player.mock = false;
                let mut current = player.lock();
                if next_player.track.is_none() {
                    next_player.track = current.track.clone();
                    if next_player.duration_ms == 0 {
                        next_player.duration_ms = current.duration_ms;
                    }
                    if next_player.position_ms == 0
                        && should_retain_previous_position(&next_player.status)
                    {
                        next_player.position_ms = current.position_ms;
                    }
                }
                if next_player.source.is_none() {
                    next_player.source = current.source.clone();
                }
                commands::retain_managed_queue_binding(&mut next_player, &current);
                next_player.active =
                    !matches!(next_player.status, crate::models::PlaybackStatus::Stopped);
                *current = next_player.clone();
                drop(current);
                mark_canonical_sync();
                crate::tray::broadcast_player_state(&app, &next_player);
            }
            Err(error) => {
                tracing::warn!(%error, "player.getState returned an invalid snapshot");
            }
        }
    });
}

fn request_audio_settings_refresh(app: AppHandle, rpc: BridgeRpc) {
    tauri::async_runtime::spawn(async move {
        if !rpc.supports("audio.settings.read") && !rpc.supports("audio.read") {
            tracing::warn!(
                "skipping canonical audio settings refresh because the Bridge did not negotiate read capability"
            );
            return;
        }
        match rpc.call("audio.getSettings", serde_json::json!({})).await {
            Ok(settings_value) => match serde_json::from_value::<AudioSettings>(settings_value) {
                Ok(settings)
                    if settings.schema_version >= 2 && !settings.capabilities.is_empty() =>
                {
                    append_operational_log(&format!(
                        "canonical audio settings refreshed: schema={}, capabilities={}",
                        settings.schema_version,
                        settings.capabilities.len(),
                    ));
                    mark_canonical_sync();
                    let _ = app.emit("audio-settings", settings);
                }
                Ok(_) => {
                    tracing::warn!(
                        "audio.getSettings returned an unsupported or capability-empty canonical snapshot"
                    );
                }
                Err(error) => {
                    tracing::warn!(%error, "audio.getSettings returned an invalid canonical snapshot");
                }
            },
            Err(error) => {
                tracing::warn!(%error, "could not refresh canonical audio settings after Bridge connection");
            }
        }
    });
}

fn restore_managed_queue(
    app: AppHandle,
    player: Arc<Mutex<PlayerState>>,
    database: Arc<Mutex<Connection>>,
    queue_mutation: Arc<tokio::sync::Mutex<()>>,
    rpc: BridgeRpc,
) {
    tauri::async_runtime::spawn(async move {
        if !rpc.supports("player.queue.current-preserving-replace") {
            tracing::warn!(
                "skipping managed queue restore because the connected Bridge cannot preserve the current playback cursor"
            );
            request_player_refresh(app, player, rpc, PLAYER_REFRESH_SETTLE);
            return;
        }
        let result = async {
            let _queue_guard = queue_mutation.lock().await;
            let (track_ids, locations) = {
                let connection = database.lock();
                let track_ids = db::queue_track_ids(&connection)?;
                let locations = db::track_locations_for_ids(&connection, &track_ids)?;
                (track_ids, locations)
            };
            let revision = commands::replace_bridge_queue_reconciled(&rpc, &locations).await?;
            let queue = db::replace_queue_with_revision(
                &mut database.lock(),
                &track_ids,
                Some(revision),
            )?;
            let snapshot = {
                let mut current = player.lock();
                let old_current_index = current.current_index;
                current.queue_revision = queue.revision;
                current.queue_total = queue.total;
                current.current_index = current.track.as_ref().and_then(|track| {
                    old_current_index
                        .filter(|index| {
                            track_ids
                                .get(*index as usize)
                                .is_some_and(|track_id| track_id == &track.id)
                        })
                        .or_else(|| {
                            track_ids
                                .iter()
                                .position(|track_id| track_id == &track.id)
                                .map(|position| position as u64)
                        })
                });
                current.clone()
            };
            Ok::<_, crate::error::ApiError>(snapshot)
        }
        .await;

        match result {
            Ok(snapshot) => {
                tracing::info!(
                    revision = snapshot.queue_revision,
                    total = snapshot.queue_total,
                    "restored the Phoobarium queue after Bridge connection"
                );
                crate::tray::broadcast_player_state(&app, &snapshot);
            }
            Err(error) => {
                tracing::warn!(%error, "could not restore the Phoobarium queue after Bridge connection");
            }
        }
        request_player_refresh(app, player, rpc, PLAYER_REFRESH_SETTLE);
    });
}

pub fn spawn_migration_endpoint(
    descriptor: SessionDescriptor,
    rpc: BridgeRpc,
    shutdown: Arc<AtomicBool>,
) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = serve_migration_endpoint(&descriptor, &rpc, shutdown).await {
            tracing::warn!(%error, "legacy migration unix socket stopped");
        }
    });
}

async fn serve_migration_endpoint(
    descriptor: &SessionDescriptor,
    rpc: &BridgeRpc,
    shutdown: Arc<AtomicBool>,
) -> io::Result<()> {
    let socket_path = Path::new(&descriptor.pipe_name);
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(socket_path);
    let listener = UnixListener::bind(socket_path)?;
    let (stream, _) = tokio::time::timeout(Duration::from_secs(20), listener.accept())
        .await
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "legacy foobar2000 did not connect within 20 seconds",
            )
        })??;
    let mut server = stream;
    let hello = tokio::time::timeout(Duration::from_secs(8), read_client_frame(&mut server))
        .await
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "legacy migration Bridge hello timed out",
            )
        })??;
    let capabilities = match hello {
        ClientFrame::Hello {
            protocol_version,
            token,
            backend_instance_id,
            capabilities,
            ..
        } => {
            if protocol_version != crate::protocol::PROTOCOL_VERSION
                || token != descriptor.token
                || backend_instance_id != descriptor.backend_instance_id
            {
                write_server_frame(
                    &mut server,
                    &ServerFrame::Error {
                        id: None,
                        code: "AUTH_FAILED".into(),
                        message: "legacy migration Bridge identity mismatch".into(),
                        details: Value::Null,
                    },
                )
                .await?;
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "legacy migration Bridge identity mismatch",
                ));
            }
            capabilities
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "legacy migration endpoint expected HELLO",
            ))
        }
    };
    write_server_frame(
        &mut server,
        &ServerFrame::Welcome {
            session: format!("phoobarium-migration-{}", descriptor.pid),
            backend_instance_id: descriptor.backend_instance_id.clone(),
            capabilities,
        },
    )
    .await?;

    let (mut reader, mut writer) = tokio::io::split(server);
    let (writer_sender, mut writer_receiver) = mpsc::channel(WRITER_QUEUE_CAPACITY);
    let generation = rpc.attach(writer_sender);
    let writer_task = tauri::async_runtime::spawn(async move {
        while let Some(frame) = writer_receiver.recv().await {
            write_server_frame(&mut writer, &frame).await?;
        }
        Ok::<_, io::Error>(())
    });
    let result = loop {
        if shutdown.load(Ordering::Acquire) {
            break Ok(());
        }
        match read_client_frame(&mut reader).await {
            Ok(ClientFrame::Response { id, result }) => {
                rpc.resolve_response(&id, result);
            }
            Ok(ClientFrame::Error {
                id: Some(id),
                code,
                message,
                ..
            }) => {
                rpc.resolve_error_with_details(
                    &id,
                    normalize_bridge_error_code(&code),
                    message,
                    Value::Null,
                );
            }
            Ok(ClientFrame::Event { .. })
            | Ok(ClientFrame::Pong { .. })
            | Ok(ClientFrame::Binary { .. }) => {}
            Ok(ClientFrame::Hello { .. }) => {
                break Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "legacy migration Bridge repeated HELLO",
                ))
            }
            Ok(ClientFrame::Error {
                id: None,
                code,
                message,
                ..
            }) => {
                break Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("{code}: {message}"),
                ))
            }
            Err(error) => break Err(error),
        }
    };
    rpc.detach(generation, "legacy migration unix socket closed");
    writer_task.abort();
    let _ = std::fs::remove_file(socket_path);
    result
}

fn update_status(
    app: &AppHandle,
    bridge: &Arc<RwLock<BridgeStatus>>,
    state: BridgeLifecycle,
    client: Option<String>,
    error: Option<String>,
) {
    let snapshot = {
        let mut status = bridge.write();
        status.state = state;
        status.connected_client = client;
        status.last_error = error;
        status.since = chrono::Utc::now().to_rfc3339();
        status.clone()
    };
    let _ = app.emit("bridge-status", snapshot);
}
