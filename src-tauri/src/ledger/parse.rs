use super::types::{BridgeEvent, BridgeEventKind, BridgeTrack};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackChangedBody {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
    #[serde(default)]
    album: String,
    #[serde(default)]
    duration_ms: u64,
    #[serde(default)]
    path: String,
    #[serde(default)]
    subsong: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlayerChangedBody {
    #[serde(default)]
    phase: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    command: Option<u32>,
    #[serde(default)]
    paused: Option<bool>,
    #[serde(default)]
    reason: Option<u32>,
    #[serde(default)]
    position_ms: Option<f64>,
}

pub fn parse_bridge_event(
    event: &str,
    data: &Value,
    occurred_at: DateTime<Utc>,
) -> Option<BridgeEvent> {
    match event {
        "track.changed" => parse_track_changed(data, occurred_at),
        "player.changed" | "playback.changed" => parse_player_changed(data, occurred_at),
        _ => None,
    }
}

fn parse_track_changed(data: &Value, occurred_at: DateTime<Utc>) -> Option<BridgeEvent> {
    if data.is_null() {
        return None;
    }
    let body: TrackChangedBody = serde_json::from_value(data.clone()).ok()?;
    if body.path.trim().is_empty() && body.id.trim().is_empty() {
        return None;
    }
    Some(BridgeEvent {
        occurred_at,
        kind: BridgeEventKind::TrackChanged(BridgeTrack {
            track_id: (!body.id.trim().is_empty()).then_some(body.id),
            path: body.path,
            subsong: body.subsong,
            title: body.title,
            artist: body.artist,
            album: body.album,
            duration_ms: body.duration_ms,
            file_size: None,
        }),
    })
}

fn parse_player_changed(data: &Value, occurred_at: DateTime<Utc>) -> Option<BridgeEvent> {
    let body: PlayerChangedBody = serde_json::from_value(data.clone()).ok()?;
    if body.phase.as_deref() == Some("starting") {
        return Some(BridgeEvent {
            occurred_at,
            kind: BridgeEventKind::PlaybackStarting {
                command: body.command.unwrap_or(0),
                paused: body.paused.unwrap_or(false),
            },
        });
    }
    match body.state.as_deref() {
        Some("playing") => Some(BridgeEvent {
            occurred_at,
            kind: BridgeEventKind::Playing,
        }),
        Some("paused") => Some(BridgeEvent {
            occurred_at,
            kind: BridgeEventKind::Paused,
        }),
        Some("seeking") => Some(BridgeEvent {
            occurred_at,
            kind: BridgeEventKind::Seeked {
                position_ms: body.position_ms.unwrap_or(0.0).max(0.0) as u64,
            },
        }),
        Some("stopped") => Some(BridgeEvent {
            occurred_at,
            kind: BridgeEventKind::Stopped {
                reason_code: body.reason.unwrap_or(0),
            },
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_the_bridge_playback_event_shapes() {
        let now = Utc::now();
        let track = parse_bridge_event(
            "track.changed",
            &json!({
                "id": "",
                "title": "Song",
                "artist": "Someone",
                "album": "LP",
                "durationMs": 180000,
                "path": "file:///C:/Music/song.flac",
                "subsong": 0
            }),
            now,
        )
        .unwrap();
        assert!(matches!(track.kind, BridgeEventKind::TrackChanged(_)));

        let stopped = parse_bridge_event(
            "player.changed",
            &json!({ "state": "stopped", "reason": 1 }),
            now,
        )
        .unwrap();
        assert!(matches!(
            stopped.kind,
            BridgeEventKind::Stopped { reason_code: 1 }
        ));

        let seeking = parse_bridge_event(
            "player.changed",
            &json!({ "state": "seeking", "positionMs": 1234.8 }),
            now,
        )
        .unwrap();
        assert!(matches!(
            seeking.kind,
            BridgeEventKind::Seeked { position_ms: 1234 }
        ));
    }
}
