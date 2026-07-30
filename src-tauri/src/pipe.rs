#[cfg(windows)]
mod windows {
    use crate::{
        db::{self, IncomingTrack},
        models::{BridgeLifecycle, BridgeStatus, PlayerState},
        protocol::{read_client_frame, write_server_frame, ClientFrame, ServerFrame},
        rpc::{normalize_bridge_error_code, BridgeRpc},
        session::SessionDescriptor,
        state::{append_operational_log, AppState},
    };
    use parking_lot::{Mutex, RwLock};
    use rusqlite::Connection;
    use serde_json::{json, Value};
    use std::{
        ffi::c_void,
        io,
        mem::size_of,
        ptr,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        time::Duration,
    };
    use tauri::{AppHandle, Emitter, Manager};
    use tokio::{
        net::windows::named_pipe::{NamedPipeServer, ServerOptions},
        sync::mpsc,
    };
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            },
            PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        },
    };

    const WRITER_QUEUE_CAPACITY: usize = 128;
    const LIBRARY_SNAPSHOT_RPC_TIMEOUT: Duration = Duration::from_secs(30);
    const SERVER_CAPABILITIES: &[&str] = &[
        "bridge.core",
        "player.read",
        "player.control",
        "library.read",
        "library.events",
        "playlist.read",
        "queue.read",
        "artwork.read",
    ];

    pub fn spawn(
        app: AppHandle,
        descriptor: SessionDescriptor,
        bridge: Arc<RwLock<BridgeStatus>>,
        player: Arc<Mutex<PlayerState>>,
        database: Arc<Mutex<Connection>>,
        rpc: BridgeRpc,
        shutdown: Arc<AtomicBool>,
    ) {
        tauri::async_runtime::spawn(async move {
            if let Err(error) = run(
                app.clone(),
                &descriptor,
                bridge.clone(),
                player,
                database,
                rpc,
                shutdown,
            )
            .await
            {
                tracing::error!(%error, "named-pipe server stopped unexpectedly");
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
        rpc: BridgeRpc,
        shutdown: Arc<AtomicBool>,
    ) -> io::Result<()> {
        let mut first_instance = true;
        while !shutdown.load(Ordering::Acquire) {
            let server = create_server(&descriptor.pipe_name, first_instance)?;
            first_instance = false;
            update_status(&app, &bridge, BridgeLifecycle::Listening, None, None);

            match tokio::time::timeout(Duration::from_millis(750), server.connect()).await {
                Ok(Ok(())) => {
                    update_status(&app, &bridge, BridgeLifecycle::Authenticating, None, None);
                    if let Err(error) = serve_connection(
                        &app, server, descriptor, &bridge, &player, &database, &rpc,
                    )
                    .await
                    {
                        tracing::warn!(%error, "bridge client disconnected");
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
                Err(_) => {
                    // A bounded accept wait lets shutdown retire this listener promptly.
                }
            }
        }

        update_status(&app, &bridge, BridgeLifecycle::Stopped, None, None);
        Ok(())
    }

    fn create_server(pipe_name: &str, first_instance: bool) -> io::Result<NamedPipeServer> {
        let mut options = ServerOptions::new();
        options
            .first_pipe_instance(first_instance)
            .reject_remote_clients(true);
        let mut security = PipeSecurity::current_owner_only()?;
        // SAFETY: `security.attributes` and its descriptor remain alive for the
        // synchronous CreateNamedPipeW call made by Tokio.
        unsafe {
            options.create_with_security_attributes_raw(
                pipe_name,
                (&mut security.attributes as *mut SECURITY_ATTRIBUTES).cast::<c_void>(),
            )
        }
    }

    struct PipeSecurity {
        descriptor: PSECURITY_DESCRIPTOR,
        attributes: SECURITY_ATTRIBUTES,
    }

    impl PipeSecurity {
        fn current_owner_only() -> io::Result<Self> {
            // Protected DACL: only the object owner (the current user token)
            // receives generic-all access. Remote clients are separately
            // rejected by ServerOptions.
            let sddl = "D:P(A;;GA;;;OW)"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect::<Vec<_>>();
            let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
            let converted = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    ptr::null_mut(),
                )
            };
            if converted == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                descriptor,
                attributes: SECURITY_ATTRIBUTES {
                    nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                    lpSecurityDescriptor: descriptor.cast(),
                    bInheritHandle: 0,
                },
            })
        }
    }

    impl Drop for PipeSecurity {
        fn drop(&mut self) {
            if !self.descriptor.is_null() {
                // SAFETY: the descriptor was allocated by the SDDL conversion
                // API and has not been freed elsewhere.
                unsafe {
                    LocalFree(self.descriptor.cast());
                }
            }
        }
    }

    async fn serve_connection(
        app: &AppHandle,
        mut server: NamedPipeServer,
        descriptor: &SessionDescriptor,
        bridge: &Arc<RwLock<BridgeStatus>>,
        player: &Arc<Mutex<PlayerState>>,
        database: &Arc<Mutex<Connection>>,
        rpc: &BridgeRpc,
    ) -> io::Result<()> {
        let hello = tokio::time::timeout(Duration::from_secs(8), read_client_frame(&mut server))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "bridge hello timed out"))??;

        let (client, client_capabilities) = match hello {
            ClientFrame::Hello {
                protocol_version,
                token,
                client,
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
                (client, capabilities)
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
                session: format!("foobaka-next-{}", descriptor.pid),
                capabilities,
            },
        )
        .await?;

        let (mut reader, mut writer) = tokio::io::split(server);
        let (writer_sender, mut writer_receiver) = mpsc::channel(WRITER_QUEUE_CAPACITY);
        let heartbeat_sender = writer_sender.clone();
        let generation = rpc.attach(writer_sender);
        let _ = heartbeat_sender.try_send(ServerFrame::Ping {
            id: format!("connect-{generation}"),
        });
        update_status(app, bridge, BridgeLifecycle::Connected, Some(client), None);
        spawn_library_snapshot(app.clone(), database.clone(), rpc.clone());

        // A framed read must not be cancelled after consuming a partial prefix.
        // Keep reads uninterrupted and dedicate a task to the bounded writer queue.
        let writer_task = tauri::async_runtime::spawn(async move {
            while let Some(frame) = writer_receiver.recv().await {
                write_server_frame(&mut writer, &frame).await?;
            }
            Ok::<_, io::Error>(())
        });
        let result = loop {
            match read_client_frame(&mut reader).await {
                Ok(frame) => handle_client_frame(app, player, database, rpc, frame),
                Err(error) => {
                    append_operational_log(&format!("bridge read ended: {error}"));
                    break Err(error);
                }
            }
        };
        rpc.detach(generation, "named-pipe connection closed");
        writer_task.abort();
        result
    }

    fn handle_client_frame(
        app: &AppHandle,
        player: &Arc<Mutex<PlayerState>>,
        database: &Arc<Mutex<Connection>>,
        rpc: &BridgeRpc,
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
                    if !rpc.resolve_error(&id, normalize_bridge_error_code(&code), message) {
                        tracing::debug!(request_id = %id, ?details, "late bridge error");
                    }
                } else {
                    tracing::warn!(code = %normalize_bridge_error_code(&code), %message, ?details, "bridge protocol error");
                }
            }
            ClientFrame::Event {
                sequence,
                event,
                data,
            } => handle_event(app, player, database, sequence, &event, data),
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
        database: &Arc<Mutex<Connection>>,
        sequence: u64,
        event: &str,
        data: Value,
    ) {
        match event {
            "playback.changed" | "track.changed" | "player.changed" => {
                let parsed = serde_json::from_value::<PlayerState>(data.clone()).or_else(|_| {
                    serde_json::from_value::<PlayerState>(
                        data.get("player").cloned().unwrap_or(Value::Null),
                    )
                });
                if let Ok(mut next_player) = parsed {
                    if let Some(track) = next_player.track.as_mut() {
                        db::normalize_track_identity(track);
                    }
                    next_player.mock = false;
                    *player.lock() = next_player.clone();
                    let _ = app.emit("player-state", next_player);
                } else {
                    tracing::warn!(sequence, event, "could not decode player event");
                }
            }
            "library.changed" | "library.snapshot" | "library.snapshotPage" => {
                if let Err(error) = ingest_snapshot_value(database, &data) {
                    tracing::warn!(%error, sequence, event, "could not ingest bridge library batch");
                }
                let _ = app.emit("library-changed", ());
            }
            "artwork.ready" => {
                let _ = app.emit("artwork-ready", data);
            }
            _ => tracing::debug!(sequence, event, "ignored unknown bridge event"),
        }
    }

    fn spawn_library_snapshot(app: AppHandle, database: Arc<Mutex<Connection>>, rpc: BridgeRpc) {
        tauri::async_runtime::spawn(async move {
            if let Err(error) = synchronize_library(&app, &database, &rpc).await {
                if let Some(state) = app.try_state::<AppState>() {
                    let marker = state
                        .paths
                        .session_file
                        .with_file_name("library-snapshot.error.json");
                    let payload = json!({
                        "code": &error.code,
                        "message": &error.message,
                        "failedAt": chrono::Utc::now().to_rfc3339(),
                    });
                    let _ = std::fs::write(marker, payload.to_string());
                }
                tracing::info!(%error, "bridge library snapshot is not available; keeping cached data");
                append_operational_log(&format!(
                    "library snapshot unavailable: {} {}",
                    error.code, error.message
                ));
            }
        });
    }

    async fn synchronize_library(
        app: &AppHandle,
        database: &Arc<Mutex<Connection>>,
        rpc: &BridgeRpc,
    ) -> crate::error::ApiResult<()> {
        let begin = rpc
            .call_with_timeout(
                "library.beginSnapshot",
                json!({}),
                LIBRARY_SNAPSHOT_RPC_TIMEOUT,
            )
            .await?;
        let snapshot_id = snapshot_id(&begin).ok_or_else(|| {
            crate::error::ApiError::new(
                "PROTOCOL_ERROR",
                "library.beginSnapshot omitted snapshotId",
            )
        })?;
        db::begin_snapshot(&mut database.lock(), &snapshot_id)?;
        let mut page = begin;

        for _ in 0..10_000 {
            let parsed = parse_snapshot_page(&page)?;
            let result = db::ingest_snapshot_page(
                &mut database.lock(),
                &snapshot_id,
                &parsed.tracks,
                parsed.complete,
            )?;
            if result.completed {
                let _ = app.emit("library-changed", ());
                if let Some(state) = app.try_state::<AppState>() {
                    let marker = state
                        .paths
                        .session_file
                        .with_file_name("library-snapshot.ready.json");
                    let payload = json!({
                        "snapshotId": snapshot_id,
                        "trackCount": result.track_count,
                        "completedAt": chrono::Utc::now().to_rfc3339(),
                    });
                    if let Err(error) = std::fs::write(&marker, payload.to_string()) {
                        tracing::warn!(%error, path = %marker.display(), "could not write library snapshot marker");
                    }
                }
                tracing::info!(
                    track_count = result.track_count,
                    "library snapshot committed"
                );
                append_operational_log(&format!(
                    "library snapshot committed: {} tracks",
                    result.track_count
                ));
                return Ok(());
            }

            page = rpc
                .call_with_timeout(
                    "library.getPage",
                    json!({
                        "snapshotId": snapshot_id,
                        "cursor": parsed.cursor,
                    }),
                    LIBRARY_SNAPSHOT_RPC_TIMEOUT,
                )
                .await?;
        }
        Err(crate::error::ApiError::new(
            "INTERNAL",
            "library snapshot exceeded the page safety limit",
        ))
    }

    struct SnapshotPage {
        tracks: Vec<IncomingTrack>,
        cursor: Value,
        complete: bool,
    }

    fn parse_snapshot_page(value: &Value) -> crate::error::ApiResult<SnapshotPage> {
        let items = value
            .get("tracks")
            .or_else(|| value.get("items"))
            .cloned()
            .unwrap_or_else(|| json!([]));
        let tracks = serde_json::from_value(items).map_err(|error| {
            crate::error::ApiError::new(
                "PROTOCOL_ERROR",
                format!("invalid library snapshot tracks: {error}"),
            )
        })?;
        let complete = value
            .get("complete")
            .or_else(|| value.get("done"))
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                let no_more = value
                    .get("hasMore")
                    .and_then(Value::as_bool)
                    .is_some_and(|has_more| !has_more);
                let terminal_cursor = value.get("nextCursor").is_some_and(Value::is_null);
                no_more || terminal_cursor
            });
        let cursor = value
            .get("nextCursor")
            .or_else(|| value.get("cursor"))
            .cloned()
            .unwrap_or(Value::Null);
        Ok(SnapshotPage {
            tracks,
            cursor,
            complete,
        })
    }

    fn snapshot_id(value: &Value) -> Option<String> {
        value
            .get("snapshotId")
            .or_else(|| value.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    }

    fn ingest_snapshot_value(
        database: &Arc<Mutex<Connection>>,
        value: &Value,
    ) -> crate::error::ApiResult<()> {
        let Some(snapshot_id) = snapshot_id(value) else {
            return Ok(());
        };
        let page = parse_snapshot_page(value)?;
        let mut database = database.lock();
        match db::ingest_snapshot_page(&mut database, &snapshot_id, &page.tracks, page.complete) {
            Ok(_) => Ok(()),
            Err(error) if error.code == "snapshot_mismatch" => {
                db::begin_snapshot(&mut database, &snapshot_id)?;
                db::ingest_snapshot_page(&mut database, &snapshot_id, &page.tracks, page.complete)?;
                Ok(())
            }
            Err(error) => Err(error),
        }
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
}

#[cfg(windows)]
pub use windows::spawn;

#[cfg(not(windows))]
pub fn spawn(
    _app: tauri::AppHandle,
    _descriptor: crate::session::SessionDescriptor,
    _bridge: std::sync::Arc<parking_lot::RwLock<crate::models::BridgeStatus>>,
    _player: std::sync::Arc<parking_lot::Mutex<crate::models::PlayerState>>,
    _database: std::sync::Arc<parking_lot::Mutex<rusqlite::Connection>>,
    _rpc: crate::rpc::BridgeRpc,
    _shutdown: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    tracing::info!("named-pipe bridge is disabled on this platform");
}
