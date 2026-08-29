//! Linux development mock of `foo_phoobarium_bridge`.
//!
//! Speaks Bridge protocol v2 over a Unix domain socket advertised in
//! `session.json`. Windows named-pipe production code is not used here.

#[cfg(not(unix))]
fn main() {
    eprintln!("mock-bridge is a Unix development harness");
    std::process::exit(2);
}

#[cfg(unix)]
fn main() {
    if let Err(error) = unix::run() {
        eprintln!("mock-bridge failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(unix)]
mod unix {
    use foobaka_next_lib::protocol::{
        read_server_frame, write_client_frame, ClientFrame, ServerFrame, PROTOCOL_VERSION,
    };
    use serde::Deserialize;
    use serde_json::{json, Value};
    use std::{
        io,
        path::{Path, PathBuf},
        sync::Arc,
        time::{Duration, Instant},
    };
    use tokio::{
        net::UnixStream,
        sync::{mpsc, Mutex},
        time::MissedTickBehavior,
    };

    const CLIENT_NAME: &str = "foo_phoobarium_bridge";
    const BRIDGE_VERSION: &str = "0.4.2";
    const TICK: Duration = Duration::from_millis(50);
    const DEFAULT_ORDER_ID: &str = "C3D45CD1-1111-1111-1111-000000000001";
    const DEFAULT_ORDER_NAME: &str = "Default";
    const STOP_USER: u32 = 0;
    const STOP_EOF: u32 = 1;
    const STOP_STARTING_ANOTHER: u32 = 2;

    const CAPABILITIES: &[&str] = &[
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
        "audio.spectrum",
    ];

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SessionFile {
        pipe_name: String,
        token: String,
        backend_instance_id: String,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SidecarTrack {
        #[serde(default)]
        title: String,
        #[serde(default)]
        artist: String,
        #[serde(default)]
        album: String,
        #[serde(default)]
        duration_ms: u64,
        #[serde(default)]
        track_number: Option<u32>,
        #[serde(default)]
        disc_number: Option<u32>,
        #[serde(default)]
        year: Option<i32>,
        #[serde(default)]
        genre: Option<String>,
        #[serde(default)]
        favorite: bool,
        #[serde(default)]
        subsong: u32,
    }

    #[derive(Debug, Clone)]
    struct QueueItem {
        path: String,
        subsong: u32,
        title: String,
        artist: String,
        album: String,
        duration_ms: u64,
        track_number: Option<u32>,
        disc_number: Option<u32>,
        year: Option<i32>,
        genre: Option<String>,
        favorite: bool,
    }

    impl QueueItem {
        fn from_sidecar(path: String, sidecar: SidecarTrack) -> Self {
            Self {
                path,
                subsong: sidecar.subsong,
                title: sidecar.title,
                artist: sidecar.artist,
                album: sidecar.album,
                duration_ms: sidecar.duration_ms.max(1_000),
                track_number: sidecar.track_number,
                disc_number: sidecar.disc_number,
                year: sidecar.year,
                genre: sidecar.genre,
                favorite: sidecar.favorite,
            }
        }

        fn to_track_json(&self) -> Value {
            json!({
                "id": "",
                "title": self.title,
                "artist": self.artist,
                "album": self.album,
                "durationMs": self.duration_ms,
                "path": self.path,
                "subsong": self.subsong,
                "artworkUrl": null,
                "trackNumber": self.track_number,
                "discNumber": self.disc_number,
                "year": self.year,
                "genre": self.genre,
                "embeddedSyncedLyrics": null,
                "embeddedLyrics": null,
                "favorite": self.favorite
            })
        }
    }

    #[derive(Debug, Clone)]
    struct ReplaceStage {
        transaction_id: String,
        base_revision: u64,
        total: usize,
        items: Vec<QueueItem>,
    }

    struct Player {
        queue: Vec<QueueItem>,
        revision: u64,
        current_index: Option<usize>,
        status: &'static str,
        position_ms: u64,
        volume: f64,
        muted: bool,
        speed: f64,
        last_tick: Instant,
        replace_stage: Option<ReplaceStage>,
        transaction_counter: u64,
        event_seq: u64,
        order_id: String,
    }

    impl Player {
        fn new(speed: f64) -> Self {
            Self {
                queue: Vec::new(),
                revision: 0,
                current_index: None,
                status: "stopped",
                position_ms: 0,
                volume: 0.72,
                muted: false,
                speed,
                last_tick: Instant::now(),
                replace_stage: None,
                transaction_counter: 0,
                event_seq: 0,
                order_id: DEFAULT_ORDER_ID.to_owned(),
            }
        }

        fn current(&self) -> Option<&QueueItem> {
            self.current_index.and_then(|index| self.queue.get(index))
        }

        fn snapshot(&self) -> Value {
            let duration_ms = self.current().map(|item| item.duration_ms).unwrap_or(0);
            let track = self
                .current()
                .map(QueueItem::to_track_json)
                .unwrap_or(Value::Null);
            json!({
                "status": self.status,
                "track": track,
                "positionMs": self.position_ms,
                "durationMs": duration_ms,
                "volume": self.volume,
                "muted": self.muted,
                "shuffle": false,
                "repeatMode": "off",
                "mock": false,
                "queueRevision": self.revision,
                "queueTotal": self.queue.len() as u64,
                "currentIndex": self.current_index,
                "activePlaybackOrder": { "id": self.order_id, "name": DEFAULT_ORDER_NAME },
                "availablePlaybackOrders": [
                    { "id": self.order_id, "name": DEFAULT_ORDER_NAME }
                ]
            })
        }

        fn next_seq(&mut self) -> u64 {
            self.event_seq += 1;
            self.event_seq
        }
    }

    pub fn run() -> Result<(), Box<dyn std::error::Error>> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?;
        runtime.block_on(async_main())
    }

    async fn async_main() -> Result<(), Box<dyn std::error::Error>> {
        let session_path = session_file_path();
        eprintln!(
            "mock-bridge waiting for session file {}",
            session_path.display()
        );
        let session = wait_for_session(&session_path).await?;
        let speed = std::env::var("PHOOBARIUM_MOCK_SPEED")
            .ok()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| *value > 0.0)
            .unwrap_or(8.0);
        eprintln!(
            "mock-bridge connecting to {} (speed {speed}x)",
            session.pipe_name
        );

        let mut stream = connect_with_retry(&session.pipe_name).await?;
        let capabilities = CAPABILITIES
            .iter()
            .map(|value| (*value).to_owned())
            .collect::<Vec<_>>();
        write_client_frame(
            &mut stream,
            &ClientFrame::Hello {
                protocol_version: PROTOCOL_VERSION,
                token: session.token,
                client: CLIENT_NAME.into(),
                backend_instance_id: session.backend_instance_id,
                bridge_version: BRIDGE_VERSION.into(),
                foobar_version: "2.25.10-mock".into(),
                architecture: "x64".into(),
                capabilities,
            },
        )
        .await?;

        match read_server_frame(&mut stream).await? {
            ServerFrame::Welcome { session, .. } => {
                eprintln!("mock-bridge welcome accepted: {session}");
            }
            other => {
                return Err(format!("expected WELCOME, got {other:?}").into());
            }
        }

        let (mut reader, mut writer) = tokio::io::split(stream);
        let (out_tx, mut out_rx) = mpsc::channel::<ClientFrame>(128);
        let player = Arc::new(Mutex::new(Player::new(speed)));

        let writer_task = tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                write_client_frame(&mut writer, &frame).await?;
            }
            Ok::<_, io::Error>(())
        });

        let clock_player = player.clone();
        let clock_tx = out_tx.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(TICK);
            interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let events = {
                    let mut player = clock_player.lock().await;
                    advance_clock(&mut player)
                };
                for frame in events {
                    if clock_tx.send(frame).await.is_err() {
                        return;
                    }
                }
            }
        });

        loop {
            match read_server_frame(&mut reader).await {
                Ok(ServerFrame::Request { id, method, params }) => {
                    let (result, events) = {
                        let mut player = player.lock().await;
                        handle_request(&mut player, &method, params)
                    };
                    match result {
                        Ok(value) => {
                            let _ = out_tx
                                .send(ClientFrame::Response { id, result: value })
                                .await;
                        }
                        Err((code, message, details)) => {
                            let _ = out_tx
                                .send(ClientFrame::Error {
                                    id: Some(id),
                                    code,
                                    message,
                                    details,
                                })
                                .await;
                        }
                    }
                    for frame in events {
                        let _ = out_tx.send(frame).await;
                    }
                }
                Ok(ServerFrame::Ping { id }) => {
                    let sequence = {
                        let mut player = player.lock().await;
                        player.next_seq()
                    };
                    let _ = out_tx
                        .send(ClientFrame::Pong { sequence, id })
                        .await;
                }
                Ok(ServerFrame::Error { code, message, .. }) => {
                    eprintln!("mock-bridge server error {code}: {message}");
                }
                Ok(other) => {
                    eprintln!("mock-bridge ignored server frame {other:?}");
                }
                Err(error) => {
                    eprintln!("mock-bridge disconnected: {error}");
                    break;
                }
            }
        }

        drop(out_tx);
        let _ = writer_task.await;
        Ok(())
    }

    fn session_file_path() -> PathBuf {
        if let Some(path) = std::env::var_os("PHOOBARIUM_SESSION_FILE") {
            return PathBuf::from(path);
        }
        if let Some(root) = std::env::var_os("PHOOBARIUM_DATA_ROOT") {
            return PathBuf::from(root).join("run").join("session.json");
        }
        let home = std::env::var_os("HOME").unwrap_or_else(|| "/tmp".into());
        PathBuf::from(home)
            .join(".local/share/Foobaka/run/session.json")
    }

    async fn wait_for_session(path: &Path) -> io::Result<SessionFile> {
        loop {
            if let Ok(bytes) = tokio::fs::read(path).await {
                if let Ok(session) = serde_json::from_slice::<SessionFile>(&bytes) {
                    if !session.pipe_name.is_empty() && !session.token.is_empty() {
                        return Ok(session);
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    async fn connect_with_retry(pipe_name: &str) -> io::Result<UnixStream> {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            match UnixStream::connect(pipe_name).await {
                Ok(stream) => return Ok(stream),
                Err(error) if Instant::now() < deadline => {
                    eprintln!("mock-bridge connect retry: {error}");
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    fn advance_clock(player: &mut Player) -> Vec<ClientFrame> {
        if player.status != "playing" {
            player.last_tick = Instant::now();
            return Vec::new();
        }
        let elapsed = player.last_tick.elapsed().as_secs_f64() * 1000.0 * player.speed;
        player.last_tick = Instant::now();
        if elapsed <= 0.0 {
            return Vec::new();
        }
        player.position_ms = player.position_ms.saturating_add(elapsed.round() as u64);
        let duration = player.current().map(|item| item.duration_ms).unwrap_or(0);
        if duration == 0 || player.position_ms < duration {
            return Vec::new();
        }
        finish_current_track(player, true)
    }

    fn finish_current_track(player: &mut Player, from_eof: bool) -> Vec<ClientFrame> {
        let mut events = Vec::new();
        let next_index = player
            .current_index
            .map(|index| index + 1)
            .filter(|index| *index < player.queue.len());
        if let Some(next_index) = next_index {
            events.extend(emit_stop(player, STOP_STARTING_ANOTHER));
            events.extend(start_index(player, next_index, false));
        } else {
            let reason = if from_eof { STOP_EOF } else { STOP_USER };
            events.extend(emit_stop(player, reason));
        }
        events
    }

    fn emit_event(player: &mut Player, event: &str, data: Value) -> ClientFrame {
        ClientFrame::Event {
            sequence: player.next_seq(),
            event: event.into(),
            data,
        }
    }

    fn emit_stop(player: &mut Player, reason: u32) -> Vec<ClientFrame> {
        player.status = "stopped";
        if reason == STOP_EOF || reason == STOP_USER {
            player.position_ms = 0;
            if reason == STOP_USER {
                player.current_index = None;
            }
        }
        vec![emit_event(
            player,
            "player.changed",
            json!({ "state": "stopped", "reason": reason }),
        )]
    }

    fn start_index(player: &mut Player, index: usize, paused: bool) -> Vec<ClientFrame> {
        let Some(item) = player.queue.get(index).cloned() else {
            return Vec::new();
        };
        player.current_index = Some(index);
        player.position_ms = 0;
        player.status = if paused { "paused" } else { "playing" };
        player.last_tick = Instant::now();
        let mut events = vec![
            emit_event(
                player,
                "player.changed",
                json!({ "phase": "starting", "command": 0, "paused": paused }),
            ),
            emit_event(player, "track.changed", item.to_track_json()),
        ];
        events.push(emit_event(
            player,
            "player.changed",
            json!({ "state": if paused { "paused" } else { "playing" } }),
        ));
        events
    }

    type RpcError = (String, String, Value);
    type RpcOutcome = (Result<Value, RpcError>, Vec<ClientFrame>);

    fn handle_request(player: &mut Player, method: &str, params: Value) -> RpcOutcome {
        match method {
            "player.getState" => (Ok(player.snapshot()), Vec::new()),
            "player.play" => play_current_or_first(player),
            "player.pause" => set_status(player, "paused"),
            "player.resume" => set_status(player, "playing"),
            "player.togglePause" => {
                if player.status == "playing" {
                    set_status(player, "paused")
                } else {
                    play_current_or_first(player)
                }
            }
            "player.stop" => {
                let events = emit_stop(player, STOP_USER);
                (Ok(json!({})), events)
            }
            "player.next" => skip(player, 1),
            "player.previous" => skip(player, -1),
            "player.seek" => seek(player, &params),
            "player.setVolume" => {
                if let Some(volume) = params.get("volume").and_then(Value::as_f64) {
                    player.volume = volume.clamp(0.0, 1.0);
                    player.muted = player.volume == 0.0;
                    (Ok(json!({})), Vec::new())
                } else {
                    fail("INVALID_ARGUMENT", "volume must be between 0 and 1")
                }
            }
            "player.setMuted" => {
                player.muted = params.get("muted").and_then(Value::as_bool).unwrap_or(true);
                (Ok(json!({})), Vec::new())
            }
            "player.playTrack" => play_track(player, &params),
            "player.playQueueIndex" => play_queue_index(player, &params),
            "player.replaceQueue" | "player.appendQueue" => mutate_queue(player, method, &params),
            "player.beginQueueReplace" => begin_replace(player, &params),
            "player.appendQueueChunk" => append_chunk(player, &params),
            "player.commitQueueReplace" => commit_replace(player, &params),
            "player.cancelQueueReplace" => cancel_replace(player, &params),
            "player.setPlaybackOrder" => {
                if let Some(order_id) = params.get("orderId").and_then(Value::as_str) {
                    player.order_id = order_id.to_owned();
                    (
                        Ok(json!({
                            "accepted": true,
                            "activePlaybackOrder": { "id": player.order_id, "name": DEFAULT_ORDER_NAME }
                        })),
                        Vec::new(),
                    )
                } else {
                    fail("INVALID_ARGUMENT", "player.setPlaybackOrder requires orderId")
                }
            }
            "media.inspectPaths" => inspect_paths(&params),
            "audio.getSettings" => (
                Ok(json!({
                    "schemaVersion": 2,
                    "revision": 1,
                    "capabilities": ["audio.read", "audio.settings.read"]
                })),
                Vec::new(),
            ),
            "audio.getSpectrum" => (
                Ok(json!({
                    "available": false,
                    "bands": [],
                    "sampleRate": 44100,
                    "fftSize": 1024
                })),
                Vec::new(),
            ),
            "host.hideNativeUi" | "host.showNativeUi" | "host.exit" | "host.openPreferences"
            | "audio.openPreferences" => (Ok(json!({ "accepted": true })), Vec::new()),
            other => fail("UNSUPPORTED", format!("unknown method: {other}")),
        }
    }

    fn fail(code: &str, message: impl Into<String>) -> RpcOutcome {
        (
            Err((code.into(), message.into(), Value::Null)),
            Vec::new(),
        )
    }

    fn set_status(player: &mut Player, status: &'static str) -> RpcOutcome {
        if player.status == status {
            return (Ok(json!({})), Vec::new());
        }
        player.status = status;
        player.last_tick = Instant::now();
        let events = vec![emit_event(
            player,
            "player.changed",
            json!({ "state": status }),
        )];
        (Ok(json!({})), events)
    }

    fn play_current_or_first(player: &mut Player) -> RpcOutcome {
        if player.status == "paused" {
            return set_status(player, "playing");
        }
        let index = player.current_index.or_else(|| {
            if player.queue.is_empty() {
                None
            } else {
                Some(0)
            }
        });
        match index {
            Some(index) => {
                let events = if player.status == "playing" && player.current_index == Some(index) {
                    Vec::new()
                } else {
                    let mut events = Vec::new();
                    if player.status == "playing" {
                        events.extend(emit_stop(player, STOP_STARTING_ANOTHER));
                    }
                    events.extend(start_index(player, index, false));
                    events
                };
                (Ok(json!({})), events)
            }
            None => fail("NOT_FOUND", "queue is empty"),
        }
    }

    fn skip(player: &mut Player, delta: isize) -> RpcOutcome {
        let Some(current) = player.current_index else {
            return play_current_or_first(player);
        };
        let next = current as isize + delta;
        if next < 0 || next as usize >= player.queue.len() {
            let events = emit_stop(player, STOP_USER);
            return (Ok(json!({})), events);
        }
        let mut events = emit_stop(player, STOP_STARTING_ANOTHER);
        events.extend(start_index(player, next as usize, false));
        (Ok(json!({})), events)
    }

    fn seek(player: &mut Player, params: &Value) -> RpcOutcome {
        let Some(position) = params.get("positionMs").and_then(Value::as_f64) else {
            return fail("INVALID_ARGUMENT", "positionMs must be non-negative");
        };
        let duration = player.current().map(|item| item.duration_ms).unwrap_or(0);
        player.position_ms = (position.max(0.0) as u64).min(duration);
        player.last_tick = Instant::now();
        let events = vec![emit_event(
            player,
            "player.changed",
            json!({ "state": "seeking", "positionMs": player.position_ms }),
        )];
        (Ok(json!({})), events)
    }

    fn play_track(player: &mut Player, params: &Value) -> RpcOutcome {
        let Some(path) = params.get("path").and_then(Value::as_str) else {
            return fail("INVALID_ARGUMENT", "player.playTrack requires path");
        };
        let subsong = params.get("subsong").and_then(Value::as_u64).unwrap_or(0) as u32;
        let index = player
            .queue
            .iter()
            .position(|item| item.path == path && item.subsong == subsong);
        let index = match index {
            Some(index) => index,
            None => match load_item(path, subsong) {
                Some(item) => {
                    player.queue = vec![item];
                    player.revision += 1;
                    0
                }
                None => return fail("NOT_FOUND", "track path could not be resolved"),
            },
        };
        let mut events = Vec::new();
        if player.status == "playing" {
            events.extend(emit_stop(player, STOP_STARTING_ANOTHER));
        }
        events.extend(start_index(player, index, false));
        (
            Ok(json!({
                "accepted": true,
                "queueRevision": player.revision,
                "queueIndex": index
            })),
            events,
        )
    }

    fn play_queue_index(player: &mut Player, params: &Value) -> RpcOutcome {
        let Some(revision) = params.get("queueRevision").and_then(Value::as_u64) else {
            return fail(
                "INVALID_ARGUMENT",
                "player.playQueueIndex requires queueRevision and queueIndex",
            );
        };
        let Some(index) = params.get("queueIndex").and_then(Value::as_u64) else {
            return fail(
                "INVALID_ARGUMENT",
                "player.playQueueIndex requires queueRevision and queueIndex",
            );
        };
        if revision != player.revision {
            return (
                Err((
                    "STATE_CONFLICT".into(),
                    "queue revision mismatch".into(),
                    json!({ "expectedRevision": player.revision }),
                )),
                Vec::new(),
            );
        }
        if index as usize >= player.queue.len() {
            return fail("NOT_FOUND", "Phoobarium queue index was not found");
        }
        let mut events = Vec::new();
        if player.status == "playing" {
            events.extend(emit_stop(player, STOP_STARTING_ANOTHER));
        }
        events.extend(start_index(player, index as usize, false));
        (
            Ok(json!({
                "accepted": true,
                "queueRevision": player.revision,
                "queueIndex": index
            })),
            events,
        )
    }

    fn mutate_queue(player: &mut Player, method: &str, params: &Value) -> RpcOutcome {
        let Some(paths) = string_array(params, "paths") else {
            return fail(
                "INVALID_ARGUMENT",
                "queue mutation requires equally-sized paths and subsongs arrays",
            );
        };
        let Some(subsongs) = u32_array(params, "subsongs") else {
            return fail(
                "INVALID_ARGUMENT",
                "queue mutation requires equally-sized paths and subsongs arrays",
            );
        };
        if paths.len() != subsongs.len() {
            return fail(
                "INVALID_ARGUMENT",
                "queue mutation requires equally-sized paths and subsongs arrays",
            );
        }
        let append = method == "player.appendQueue";
        if append && paths.is_empty() {
            return fail("INVALID_ARGUMENT", "player.appendQueue requires at least one item");
        }
        let base_revision = params
            .get("baseRevision")
            .and_then(Value::as_u64)
            .unwrap_or(player.revision);
        if base_revision != player.revision {
            return (
                Err((
                    "STATE_CONFLICT".into(),
                    "queue revision mismatch".into(),
                    json!({ "expectedRevision": player.revision }),
                )),
                Vec::new(),
            );
        }
        let items = match resolve_items(&paths, &subsongs) {
            Ok(items) => items,
            Err(message) => return fail("NOT_FOUND", message),
        };
        if append {
            player.queue.extend(items);
        } else {
            player.queue = items;
            if player
                .current_index
                .is_some_and(|index| index >= player.queue.len())
            {
                player.current_index = None;
            }
        }
        player.revision += 1;
        (
            Ok(json!({
                "accepted": true,
                "acceptedCount": paths.len() as u64,
                "count": player.queue.len() as u64,
                "revision": player.revision
            })),
            Vec::new(),
        )
    }

    fn begin_replace(player: &mut Player, params: &Value) -> RpcOutcome {
        let Some(base_revision) = params.get("baseRevision").and_then(Value::as_u64) else {
            return fail(
                "INVALID_ARGUMENT",
                "player.beginQueueReplace requires integer baseRevision and total",
            );
        };
        let Some(total) = params.get("total").and_then(Value::as_u64) else {
            return fail(
                "INVALID_ARGUMENT",
                "player.beginQueueReplace requires integer baseRevision and total",
            );
        };
        if base_revision != player.revision {
            return (
                Err((
                    "STATE_CONFLICT".into(),
                    "queue revision mismatch".into(),
                    json!({ "expectedRevision": player.revision }),
                )),
                Vec::new(),
            );
        }
        if player.replace_stage.is_some() {
            return fail(
                "STATE_CONFLICT",
                "another chunked queue replacement is already active",
            );
        }
        player.transaction_counter += 1;
        let transaction_id = format!("queue-{}", player.transaction_counter);
        player.replace_stage = Some(ReplaceStage {
            transaction_id: transaction_id.clone(),
            base_revision,
            total: total as usize,
            items: Vec::new(),
        });
        (
            Ok(json!({
                "accepted": true,
                "transactionId": transaction_id,
                "baseRevision": base_revision,
                "total": total
            })),
            Vec::new(),
        )
    }

    fn append_chunk(player: &mut Player, params: &Value) -> RpcOutcome {
        let Some(transaction_id) = params.get("transactionId").and_then(Value::as_str) else {
            return fail(
                "INVALID_ARGUMENT",
                "player.appendQueueChunk requires transactionId and matching non-empty arrays",
            );
        };
        let Some(paths) = string_array(params, "paths") else {
            return fail(
                "INVALID_ARGUMENT",
                "player.appendQueueChunk requires transactionId and matching non-empty arrays",
            );
        };
        let Some(subsongs) = u32_array(params, "subsongs") else {
            return fail(
                "INVALID_ARGUMENT",
                "player.appendQueueChunk requires transactionId and matching non-empty arrays",
            );
        };
        if paths.is_empty() || paths.len() != subsongs.len() {
            return fail(
                "INVALID_ARGUMENT",
                "player.appendQueueChunk requires transactionId and matching non-empty arrays",
            );
        }
        let Some(stage) = player.replace_stage.as_mut() else {
            return fail("NOT_FOUND", "chunked queue replacement transaction was not found");
        };
        if stage.transaction_id != transaction_id {
            return fail("NOT_FOUND", "chunked queue replacement transaction was not found");
        }
        if stage.items.len() + paths.len() > stage.total {
            return fail("INVALID_ARGUMENT", "queue chunk would exceed the declared total");
        }
        match resolve_items(&paths, &subsongs) {
            Ok(items) => {
                stage.items.extend(items);
                (
                    Ok(json!({
                        "accepted": true,
                        "acceptedCount": paths.len() as u64,
                        "stagedCount": stage.items.len() as u64
                    })),
                    Vec::new(),
                )
            }
            Err(message) => fail("NOT_FOUND", message),
        }
    }

    fn commit_replace(player: &mut Player, params: &Value) -> RpcOutcome {
        let Some(transaction_id) = params.get("transactionId").and_then(Value::as_str) else {
            return fail("NOT_FOUND", "chunked queue replacement transaction was not found");
        };
        let Some(stage) = player.replace_stage.take() else {
            return fail("NOT_FOUND", "chunked queue replacement transaction was not found");
        };
        if stage.transaction_id != transaction_id {
            player.replace_stage = Some(stage);
            return fail("NOT_FOUND", "chunked queue replacement transaction was not found");
        }
        if stage.items.len() != stage.total {
            player.replace_stage = Some(stage);
            return fail(
                "INVALID_ARGUMENT",
                "staged queue item count does not match the declared total",
            );
        }
        if stage.base_revision != player.revision {
            return (
                Err((
                    "STATE_CONFLICT".into(),
                    "queue revision changed before the staged replacement committed".into(),
                    json!({ "expectedRevision": player.revision }),
                )),
                Vec::new(),
            );
        }
        let count = stage.items.len() as u64;
        player.queue = stage.items;
        player.revision += 1;
        if player
            .current_index
            .is_some_and(|index| index >= player.queue.len())
        {
            player.current_index = None;
        }
        (
            Ok(json!({
                "accepted": true,
                "count": count,
                "revision": player.revision
            })),
            Vec::new(),
        )
    }

    fn cancel_replace(player: &mut Player, params: &Value) -> RpcOutcome {
        let Some(transaction_id) = params.get("transactionId").and_then(Value::as_str) else {
            return fail("NOT_FOUND", "chunked queue replacement transaction was not found");
        };
        match player.replace_stage.take() {
            Some(stage) if stage.transaction_id == transaction_id => (
                Ok(json!({ "accepted": true, "cancelled": true })),
                Vec::new(),
            ),
            Some(stage) => {
                player.replace_stage = Some(stage);
                fail("NOT_FOUND", "chunked queue replacement transaction was not found")
            }
            None => fail("NOT_FOUND", "chunked queue replacement transaction was not found"),
        }
    }

    fn inspect_paths(params: &Value) -> RpcOutcome {
        let Some(paths) = string_array(params, "paths") else {
            return fail(
                "INVALID_ARGUMENT",
                "media.inspectPaths requires between 1 and 500 paths",
            );
        };
        if paths.is_empty() || paths.len() > 500 {
            return fail(
                "INVALID_ARGUMENT",
                "media.inspectPaths requires between 1 and 500 paths",
            );
        }
        let mut tracks = Vec::new();
        for path in paths {
            if let Some(item) = load_item(&path, 0) {
                tracks.push(item.to_track_json());
            }
        }
        (Ok(json!({ "tracks": tracks })), Vec::new())
    }

    fn resolve_items(paths: &[String], subsongs: &[u32]) -> Result<Vec<QueueItem>, String> {
        let mut items = Vec::with_capacity(paths.len());
        for (path, subsong) in paths.iter().zip(subsongs.iter().copied()) {
            match load_item(path, subsong) {
                Some(item) => items.push(item),
                None => {
                    return Err(format!("one or more queue tracks could not be resolved: {path}"))
                }
            }
        }
        Ok(items)
    }

    fn load_item(path: &str, subsong: u32) -> Option<QueueItem> {
        let path_buf = PathBuf::from(path);
        let sidecar_path = path_buf.with_extension("json");
        if let Ok(bytes) = std::fs::read(&sidecar_path) {
            if let Ok(mut sidecar) = serde_json::from_slice::<SidecarTrack>(&bytes) {
                sidecar.subsong = subsong;
                return Some(QueueItem::from_sidecar(path.to_owned(), sidecar));
            }
        }
        if path_buf.is_file() {
            Some(QueueItem {
                path: path.to_owned(),
                subsong,
                title: path_buf
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or("Unknown")
                    .to_owned(),
                artist: "Unknown Artist".into(),
                album: "Unknown Album".into(),
                duration_ms: 12_000,
                track_number: None,
                disc_number: None,
                year: None,
                genre: None,
                favorite: false,
            })
        } else {
            None
        }
    }

    fn string_array(value: &Value, key: &str) -> Option<Vec<String>> {
        value.get(key)?.as_array().map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
    }

    fn u32_array(value: &Value, key: &str) -> Option<Vec<u32>> {
        value.get(key)?.as_array().map(|items| {
            items
                .iter()
                .filter_map(Value::as_u64)
                .map(|value| value as u32)
                .collect()
        })
    }
}
