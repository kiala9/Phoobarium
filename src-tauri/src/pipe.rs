#[cfg(windows)]
mod windows {
    use crate::{
        backend::BackendManager,
        commands, db,
        models::{
            AudioSettings, AudioSettingsApplyResult, BridgeLifecycle, BridgeStatus, PlaybackStatus,
            PlayerState,
        },
        protocol::{read_client_frame, write_server_frame, ClientFrame, ServerFrame},
        rpc::{normalize_bridge_error_code, BridgeRpc},
        session::SessionDescriptor,
        state::append_operational_log,
    };
    use parking_lot::{Mutex, RwLock};
    use rusqlite::Connection;
    use serde_json::Value;
    use std::{
        ffi::c_void,
        io,
        mem::size_of,
        ptr,
        sync::{
            atomic::{AtomicBool, AtomicU64, Ordering},
            Arc, OnceLock,
        },
        time::Duration,
    };
    use tauri::{AppHandle, Emitter};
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
        ledger: Arc<crate::ledger::EventLedger>,
        queue_mutation: Arc<tokio::sync::Mutex<()>>,
        rpc: BridgeRpc,
        backend: Arc<BackendManager>,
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
                        &app,
                        server,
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
                Ok(frame) => handle_client_frame(app, player, rpc, ledger, database, frame),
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
                // No frontend listener consumes this event; forwarding it only
                // serializes cover metadata into the WebView for nothing.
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
                    // foobar briefly reports no active handle between its stop
                    // and new-track callbacks. Keep the last selected media in
                    // that transient window so the UI never flashes back to an
                    // empty player while audio is switching or the output chain
                    // is being rebuilt.
                    if next_player.track.is_none() {
                        next_player.track = current.track.clone();
                        if next_player.duration_ms == 0 {
                            next_player.duration_ms = current.duration_ms;
                        }
                        // A real stopped snapshot is authoritative. Retaining
                        // the old position here left a naturally completed
                        // track frozen at its final seek position.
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

    async fn run_live_fading_roundtrip(
        rpc: &BridgeRpc,
        original: &AudioSettings,
    ) -> Result<AudioSettings, String> {
        let timings = &original.output.fading_timings;
        if !timings.supported || timings.constraints.step_ms == 0 {
            return Err("Bridge did not expose writable Fading timings".into());
        }
        let current = timings.pause_stop.fade_in_ms;
        let step = timings.constraints.step_ms;
        let candidate = current
            .checked_add(step)
            .filter(|value| *value <= timings.constraints.max_ms)
            .or_else(|| current.checked_sub(step))
            .filter(|value| *value >= timings.constraints.min_ms)
            .ok_or_else(|| "Fading constraints contain no reversible test value".to_string())?;

        let mut changed_output = original.output.clone();
        changed_output.fading_timings.pause_stop.fade_in_ms = candidate;
        let changed_value = rpc
            .call(
                "audio.applySettings",
                serde_json::json!({
                    "revision": original.revision,
                    "draft": { "output": changed_output },
                }),
            )
            .await
            .map_err(|error| format!("Fading test apply failed: {error}"))?;
        let changed: AudioSettingsApplyResult = serde_json::from_value(changed_value)
            .map_err(|error| format!("Fading test apply returned invalid JSON: {error}"))?;
        if changed.settings.output.fading_timings.pause_stop.fade_in_ms != candidate
            || changed.applied_groups != ["output"]
        {
            return Err(format!(
                "Fading test apply readback mismatch: requested_pause_stop_in_ms={candidate}, actual_pause_stop_in_ms={}, applied_groups={:?}, revision={}",
                changed
                    .settings
                    .output
                    .fading_timings
                    .pause_stop
                    .fade_in_ms,
                changed.applied_groups,
                changed.settings.revision,
            ));
        }

        let restored_value = rpc
            .call(
                "audio.applySettings",
                serde_json::json!({
                    "revision": changed.settings.revision,
                    "draft": { "output": original.output.clone() },
                }),
            )
            .await
            .map_err(|error| format!("Fading test restore failed: {error}"))?;
        let restored: AudioSettingsApplyResult = serde_json::from_value(restored_value)
            .map_err(|error| format!("Fading test restore returned invalid JSON: {error}"))?;
        if serde_json::to_value(&restored.settings.output).ok()
            != serde_json::to_value(&original.output).ok()
        {
            return Err("Fading test restore readback did not match the preimage".into());
        }
        Ok(restored.settings)
    }

    async fn run_live_network_roundtrip(
        rpc: &BridgeRpc,
        original: &AudioSettings,
    ) -> Result<AudioSettings, String> {
        if !original.network.proxy.supported || !original.network.radio_song_titles.supported {
            return Err("Bridge did not expose writable typed Networking settings".into());
        }
        let original_mode = original
            .network
            .proxy
            .mode
            .as_deref()
            .ok_or_else(|| "Bridge returned no canonical proxy mode".to_string())?;
        let candidate_mode = if original_mode == "system" {
            "none"
        } else {
            "system"
        };
        let candidate_radio = !original.network.radio_song_titles.enabled;

        let mut changed_network = original.network.clone();
        changed_network.proxy.mode = Some(candidate_mode.into());
        changed_network.radio_song_titles.enabled = candidate_radio;
        let changed_value = rpc
            .call(
                "audio.applySettings",
                serde_json::json!({
                    "revision": original.revision,
                    "draft": { "network": changed_network },
                }),
            )
            .await
            .map_err(|error| format!("Networking test apply failed: {error}"))?;
        let changed: AudioSettingsApplyResult = serde_json::from_value(changed_value)
            .map_err(|error| format!("Networking test apply returned invalid JSON: {error}"))?;
        if changed.settings.network.proxy.mode.as_deref() != Some(candidate_mode)
            || changed.settings.network.radio_song_titles.enabled != candidate_radio
            || changed.applied_groups != ["network"]
        {
            return Err(format!(
                "Networking test apply readback mismatch: requested_mode={candidate_mode}, actual_mode={:?}, requested_radio={candidate_radio}, actual_radio={}, applied_groups={:?}, revision={}",
                changed.settings.network.proxy.mode,
                changed.settings.network.radio_song_titles.enabled,
                changed.applied_groups,
                changed.settings.revision,
            ));
        }

        let restored_value = rpc
            .call(
                "audio.applySettings",
                serde_json::json!({
                    "revision": changed.settings.revision,
                    "draft": { "network": original.network.clone() },
                }),
            )
            .await
            .map_err(|error| format!("Networking test restore failed: {error}"))?;
        let restored: AudioSettingsApplyResult = serde_json::from_value(restored_value)
            .map_err(|error| format!("Networking test restore returned invalid JSON: {error}"))?;
        if serde_json::to_value(&restored.settings.network).ok()
            != serde_json::to_value(&original.network).ok()
        {
            return Err("Networking test restore readback did not match the preimage".into());
        }
        Ok(restored.settings)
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
                Ok(settings_value) => match serde_json::from_value::<AudioSettings>(settings_value)
                {
                    Ok(mut settings)
                        if settings.schema_version >= 2 && !settings.capabilities.is_empty() =>
                    {
                        let live_roundtrip = std::env::var_os("PHOOBARIUM_TEST_ISOLATED")
                            .as_deref()
                            == Some("1".as_ref())
                            && std::env::var_os("PHOOBARIUM_LIVE_SETTINGS_ROUNDTRIP").as_deref()
                                == Some("1".as_ref());
                        if live_roundtrip {
                            match run_live_fading_roundtrip(&rpc, &settings).await {
                                Ok(restored) => {
                                    settings = restored;
                                    append_operational_log(
                                        "live Fading settings roundtrip restored",
                                    );
                                }
                                Err(error) => {
                                    append_operational_log(&format!(
                                        "live Fading settings roundtrip failed: {error}"
                                    ));
                                }
                            }
                            match run_live_network_roundtrip(&rpc, &settings).await {
                                Ok(restored) => {
                                    settings = restored;
                                    append_operational_log(
                                        "live Networking settings roundtrip restored",
                                    );
                                }
                                Err(error) => {
                                    append_operational_log(&format!(
                                        "live Networking settings roundtrip failed: {error}"
                                    ));
                                }
                            }
                        }
                        append_operational_log(&format!(
                            "canonical audio settings refreshed: schema={}, capabilities={}, output_devices={}, playback_orders={}, components={}, advanced_entries={}, decoders={}, preference_pages={}, advanced_writable={}, fading_timings={}, typed_network={}",
                            settings.schema_version,
                            settings.capabilities.len(),
                            settings.output.devices.len(),
                            settings.playback.orders.len(),
                            settings.components.len(),
                            settings.advanced.entries.len(),
                            settings.decoding.decoders.len(),
                            settings.native_preferences.len(),
                            settings
                                .advanced
                                .entries
                                .iter()
                                .any(|entry| entry.validated && entry.writable),
                            settings.output.fading_timings.supported,
                            settings.network.proxy.supported
                                && settings.network.radio_song_titles.supported,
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
            let result = serve_migration_endpoint(&descriptor, &rpc, shutdown).await;
            if let Err(error) = result {
                tracing::warn!(%error, "legacy migration pipe stopped");
            }
        });
    }

    async fn serve_migration_endpoint(
        descriptor: &SessionDescriptor,
        rpc: &BridgeRpc,
        shutdown: Arc<AtomicBool>,
    ) -> io::Result<()> {
        let server = create_server(&descriptor.pipe_name, true)?;
        tokio::time::timeout(Duration::from_secs(20), server.connect())
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "legacy foobar2000 did not connect within 20 seconds",
                )
            })??;
        let mut server = server;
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
        rpc.detach(generation, "legacy migration pipe closed");
        writer_task.abort();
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

    #[cfg(test)]
    mod tests {
        use super::{
            should_retain_previous_position, validate_bridge_identity, PlaybackStatus,
            SERVER_CAPABILITIES,
        };

        #[test]
        fn stopped_snapshot_resets_position_instead_of_reusing_the_previous_frame() {
            assert!(!should_retain_previous_position(&PlaybackStatus::Stopped));
            assert!(should_retain_previous_position(&PlaybackStatus::Playing));
            assert!(should_retain_previous_position(&PlaybackStatus::Paused));
        }

        #[test]
        fn handshake_accepts_current_preserving_queue_replacement() {
            assert!(SERVER_CAPABILITIES.contains(&"player.queue.current-preserving-replace"));
        }

        #[test]
        fn handshake_rejects_legacy_or_incomplete_bridge_identity() {
            let complete = vec!["bridge.core".to_string(), "bridge.v2".to_string()];
            assert!(
                validate_bridge_identity("foo_phoobarium_bridge", "0.4.2", "x64", &complete,)
                    .is_ok()
            );
            assert_eq!(
                validate_bridge_identity("foo_foobaka_bridge", "0.4.2", "x64", &complete)
                    .unwrap_err()
                    .0,
                "CLIENT_MISMATCH",
            );
            assert_eq!(
                validate_bridge_identity(
                    "foo_phoobarium_bridge",
                    "0.4.2",
                    "x64",
                    &["bridge.core".to_string()],
                )
                .unwrap_err()
                .0,
                "CAPABILITY_MISMATCH",
            );
        }
    }
}

#[cfg(windows)]
pub use windows::{last_canonical_sync, spawn, spawn_migration_endpoint};

#[cfg(unix)]
#[path = "pipe_unix.rs"]
mod unix;

#[cfg(unix)]
pub use unix::{last_canonical_sync, spawn, spawn_migration_endpoint};

#[cfg(not(any(windows, unix)))]
pub fn spawn(
    _app: tauri::AppHandle,
    _descriptor: crate::session::SessionDescriptor,
    _bridge: std::sync::Arc<parking_lot::RwLock<crate::models::BridgeStatus>>,
    _player: std::sync::Arc<parking_lot::Mutex<crate::models::PlayerState>>,
    _database: std::sync::Arc<parking_lot::Mutex<rusqlite::Connection>>,
    _ledger: std::sync::Arc<crate::ledger::EventLedger>,
    _queue_mutation: std::sync::Arc<tokio::sync::Mutex<()>>,
    _rpc: crate::rpc::BridgeRpc,
    _backend: std::sync::Arc<crate::backend::BackendManager>,
    _shutdown: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    tracing::info!("named-pipe bridge is disabled on this platform");
}

#[cfg(not(any(windows, unix)))]
pub fn spawn_migration_endpoint(
    _descriptor: crate::session::SessionDescriptor,
    _rpc: crate::rpc::BridgeRpc,
    _shutdown: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
}

#[cfg(not(any(windows, unix)))]
pub fn last_canonical_sync() -> Option<String> {
    None
}
