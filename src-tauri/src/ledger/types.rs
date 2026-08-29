use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const EVENT_VERSION: i64 = 1;
pub const ANNOTATION_WINDOW_MS: i64 = 2_000;
pub const ITEM_RETENTION_DAYS: i64 = 365;
pub const LEDGER_FILE_NAME: &str = "event-ledger.sqlite3";

pub const EVENT_PLAY_STARTED: &str = "play_started";
pub const EVENT_PLAY_STATE_CHANGED: &str = "play_state_changed";
pub const EVENT_PLAY_SEEKED: &str = "play_seeked";
pub const EVENT_PLAY_PROGRESS_MILESTONE: &str = "play_progress_milestone";
pub const EVENT_PLAY_ENDED: &str = "play_ended";
pub const EVENT_FAVORITE_CHANGED: &str = "favorite_changed";
pub const EVENT_RECOMMENDATION_MODE_CHANGED: &str = "recommendation_mode_changed";
pub const EVENT_RECOMMENDATION_BATCH: &str = "recommendation_batch";
pub const EVENT_APP_LIFECYCLE: &str = "app_lifecycle";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Milestone {
    TenSeconds,
    ThirtySeconds,
    FiftyPercent,
    NinetyPercent,
}

impl Milestone {
    pub const ALL: [Self; 4] = [
        Self::TenSeconds,
        Self::ThirtySeconds,
        Self::FiftyPercent,
        Self::NinetyPercent,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::TenSeconds => "10s",
            Self::ThirtySeconds => "30s",
            Self::FiftyPercent => "50pct",
            Self::NinetyPercent => "90pct",
        }
    }

    pub fn reached(self, listened_ms: u64, duration_ms: u64) -> bool {
        match self {
            Self::TenSeconds => listened_ms >= 10_000,
            Self::ThirtySeconds => listened_ms >= 30_000,
            Self::FiftyPercent => duration_ms > 0 && listened_ms >= duration_ms / 2,
            Self::NinetyPercent => {
                duration_ms > 0 && listened_ms >= duration_ms.saturating_mul(9) / 10
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeTrack {
    pub track_id: Option<String>,
    pub path: String,
    pub subsong: u32,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub file_size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BridgeEventKind {
    PlaybackStarting { command: u32, paused: bool },
    TrackChanged(BridgeTrack),
    Playing,
    Paused,
    Seeked { position_ms: u64 },
    Stopped { reason_code: u32 },
}

#[derive(Debug, Clone, PartialEq)]
pub struct BridgeEvent {
    pub occurred_at: DateTime<Utc>,
    pub kind: BridgeEventKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnnotationKind {
    Seek,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeekIntent {
    UserScrub,
    ResumeRestore,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntentAnnotation {
    pub kind: AnnotationKind,
    #[serde(default)]
    pub intent: Option<SeekIntent>,
    #[serde(default)]
    pub surface: Option<String>,
    #[serde(default)]
    pub position_ms: Option<u64>,
    #[serde(default)]
    pub submitted_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DerivedEvent {
    pub event_type: String,
    pub occurred_at: DateTime<Utc>,
    pub track_id: Option<String>,
    pub playback_session_id: Option<String>,
    pub end_reason: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredEvent {
    pub id: String,
    pub event_version: i64,
    pub occurred_at: String,
    pub recorded_at: String,
    pub event_type: String,
    pub track_id: Option<String>,
    pub app_session_id: String,
    pub playback_session_id: Option<String>,
    pub end_reason: Option<String>,
    pub payload: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredRecommendationItem {
    pub id: i64,
    pub batch_id: String,
    pub item_index: i64,
    pub track_id: String,
    pub served_at: String,
    pub payload: String,
}

pub fn map_stop_reason(reason_code: u32) -> String {
    match reason_code {
        0 => "user".into(),
        1 => "eof".into(),
        2 => "starting_another".into(),
        3 => "shutting_down".into(),
        other => format!("unknown_{other}"),
    }
}

pub fn cheap_fingerprint(
    file_size: Option<u64>,
    duration_ms: u64,
    artist: &str,
    title: &str,
) -> (String, String) {
    let artist_title = format!("{artist}|{title}");
    let fingerprint = format!(
        "{}:{}:{artist_title}",
        file_size
            .map(|size| size.to_string())
            .unwrap_or_else(|| "unknown".into()),
        duration_ms,
    );
    (fingerprint, artist_title)
}

pub fn resolve_track_id(track: &BridgeTrack) -> String {
    if let Some(id) = track.track_id.as_deref() {
        if !id.trim().is_empty() {
            return id.to_string();
        }
    }
    if track.path.trim().is_empty() {
        return String::new();
    }
    crate::db::stable_track_id_for_subsong(&track.path, track.subsong)
}
