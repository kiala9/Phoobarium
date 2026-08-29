use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    #[serde(skip_serializing)]
    pub path: String,
    #[serde(default, skip_serializing)]
    pub subsong: u32,
    pub artwork_url: Option<String>,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub year: Option<i32>,
    pub genre: Option<String>,
    pub favorite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlaybackStatus {
    Stopped,
    Playing,
    Paused,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    pub status: PlaybackStatus,
    pub track: Option<Track>,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub volume: f64,
    pub muted: bool,
    pub shuffle: bool,
    pub repeat_mode: String,
    pub mock: bool,
    pub queue_revision: u64,
    pub queue_total: u64,
    pub current_index: Option<u64>,
    pub source: Option<PlaybackSource>,
    pub active: bool,
    pub active_playback_order: Option<PlaybackOrder>,
    pub available_playback_orders: Vec<PlaybackOrder>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSpectrum {
    pub available: bool,
    pub bands: Vec<f32>,
    pub sample_rate: u32,
    pub fft_size: u32,
}

impl Default for PlayerState {
    fn default() -> Self {
        Self {
            status: PlaybackStatus::Stopped,
            track: None,
            position_ms: 0,
            duration_ms: 0,
            volume: 0.72,
            muted: false,
            shuffle: false,
            repeat_mode: "off".into(),
            mock: true,
            queue_revision: 0,
            queue_total: 0,
            current_index: None,
            source: None,
            active: false,
            active_playback_order: None,
            available_playback_orders: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeLifecycle {
    Disabled,
    Starting,
    Listening,
    Authenticating,
    Connected,
    Reconnecting,
    Faulted,
    Stopped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub state: BridgeLifecycle,
    pub pipe_name: Option<String>,
    pub protocol_version: u32,
    pub connected_client: Option<String>,
    pub backend_instance_id: Option<String>,
    pub bridge_version: Option<String>,
    pub foobar_version: Option<String>,
    pub architecture: Option<String>,
    pub last_error: Option<String>,
    pub since: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BackendLifecycle {
    Uninstalled,
    Installing,
    Stopped,
    Starting,
    Ready,
    Degraded,
    Updating,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendStatus {
    pub state: BackendLifecycle,
    pub version: Option<String>,
    pub process_id: Option<u32>,
    pub owned_process: bool,
    pub bridge_connected: bool,
    pub retry_attempt: u8,
    pub last_error: Option<String>,
    pub since: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseHealthSnapshot {
    pub state: String,
    pub writable: bool,
    pub quick_check: String,
    pub checked_at: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendDiagnostics {
    pub database: DatabaseHealthSnapshot,
    pub backend: BackendStatus,
    pub bridge: BridgeStatus,
    pub capabilities: Vec<String>,
    pub retry_count: u8,
    pub last_canonical_sync: Option<String>,
    pub scan_errors: Vec<String>,
    pub data_dir: String,
    pub log_dir: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct CacheDiagnostics {
    pub artwork_files: u64,
    pub artwork_bytes: u64,
    pub missing_markers: u64,
    pub lyrics_tracks: u64,
    pub total_tracks: u64,
    pub lyrics_coverage: f64,
    pub staging_files: u64,
    pub staging_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct CacheOperationResult {
    pub removed_files: u64,
    pub removed_bytes: u64,
    pub snapshot: CacheDiagnostics,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendInstallResult {
    pub state: BackendLifecycle,
    pub installer_version: String,
    pub installer_verified: bool,
    pub installer_path: String,
    pub requires_user_action: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendRepairResult {
    pub repaired: bool,
    pub bridge_installed: bool,
    pub restarted: bool,
    pub status: BackendStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub data_dir: String,
    pub session_file: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySummary {
    pub track_count: u64,
    pub album_count: u64,
    pub artist_count: u64,
    pub playlist_count: u64,
    pub total_duration_ms: u64,
    pub favorite_count: u64,
    pub playlist_item_count: u64,
    pub playlist_duration_ms: u64,
    pub favorite_artwork_url: Option<String>,
    pub favorite_artwork_track_id: Option<String>,
    pub favorite_play_count: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeSection {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub items: Vec<Track>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Palette {
    pub id: String,
    pub name: String,
    pub colors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapPayload {
    pub app: AppInfo,
    pub player: PlayerState,
    pub bridge: BridgeStatus,
    pub backend: BackendStatus,
    pub library: LibrarySummary,
    pub library_roots: Vec<LibraryRoot>,
    pub home_sections: Vec<HomeSection>,
    pub palettes: Vec<Palette>,
    pub configured_foobar_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryRoot {
    pub id: String,
    pub display_name: String,
    pub enabled: bool,
    pub state: String,
    pub track_count: u64,
    pub last_scan_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanResult {
    pub generation_id: String,
    pub root_id: String,
    pub state: String,
    pub discovered_files: u64,
    pub imported_tracks: u64,
    pub rejected_files: u64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationInspection {
    pub available: bool,
    pub source_path: Option<String>,
    pub bridge_connected: bool,
    pub requires_temporary_bridge: bool,
    pub estimated_track_count: Option<u64>,
    pub playlist_count: Option<u64>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MigrationLifecycle {
    Idle,
    Inspecting,
    Staging,
    Verifying,
    Committing,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationStatus {
    pub id: Option<String>,
    pub state: MigrationLifecycle,
    pub phase: String,
    pub discovered_tracks: u64,
    pub imported_tracks: u64,
    pub imported_playlists: u64,
    pub missing_items: u64,
    pub cancellable: bool,
    pub error: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

impl Default for MigrationStatus {
    fn default() -> Self {
        Self {
            id: None,
            state: MigrationLifecycle::Idle,
            phase: "idle".into(),
            discovered_tracks: 0,
            imported_tracks: 0,
            imported_playlists: 0,
            missing_items: 0,
            cancellable: false,
            error: None,
            started_at: None,
            completed_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoobarCandidate {
    pub path: String,
    pub source: String,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoobarDiscovery {
    pub configured_path: Option<String>,
    pub recommended_path: Option<String>,
    pub candidates: Vec<FoobarCandidate>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerCommand {
    #[serde(rename = "type")]
    pub kind: String,
    pub value: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryPage {
    pub view: String,
    pub items: Vec<Track>,
    pub total: u64,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumSummary {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub year: Option<i32>,
    pub track_count: u64,
    pub duration_ms: u64,
    pub artwork_url: Option<String>,
    pub artwork_track_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumPage {
    pub items: Vec<AlbumSummary>,
    pub total: u64,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistSummary {
    pub id: String,
    pub name: String,
    pub album_count: u64,
    pub track_count: u64,
    pub duration_ms: u64,
    pub artwork_url: Option<String>,
    pub artwork_track_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistPage {
    pub items: Vec<ArtistSummary>,
    pub total: u64,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackProgressRecord {
    pub track_id: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    #[serde(default)]
    pub listened_ms: Option<u64>,
    #[serde(default)]
    pub played_at: Option<String>,
    #[serde(default)]
    pub completed: Option<bool>,
    #[serde(default)]
    pub source: Option<PlaybackSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackResumeRecord {
    pub track_id: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub updated_at: String,
    pub completed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackResumeItem {
    pub context_id: String,
    pub track_id: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub updated_at: String,
    pub completed: bool,
    pub source: Option<PlaybackSource>,
    pub context_source: Option<PlaybackSource>,
    pub preview_tracks: Vec<Track>,
    pub track_count: u64,
    pub track: Track,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackLastSession {
    pub context_id: Option<String>,
    pub track_id: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub updated_at: String,
    pub completed: bool,
    pub source: Option<PlaybackSource>,
    pub track: Track,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopArtistItem {
    pub artist_id: String,
    pub name: String,
    pub listened_ms: u64,
    pub last_played_at: String,
    pub track_count: u64,
    pub album_count: u64,
    pub artwork_track_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTrackLocation {
    pub track: Track,
    pub track_index: u64,
    pub album_id: String,
    pub artist_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSummary {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub track_count: u64,
    pub duration_ms: u64,
    pub artwork_urls: Vec<String>,
    pub play_count: u64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistItem {
    pub position: u64,
    pub track: Track,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistItemsPage {
    pub items: Vec<PlaylistItem>,
    pub total: u64,
    pub offset: u32,
    pub limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub position: u64,
    pub track: Track,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuePayload {
    pub items: Vec<QueueItem>,
    pub total: u64,
    #[serde(default)]
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuePage {
    pub items: Vec<QueueItem>,
    pub total: u64,
    pub offset: u32,
    pub limit: u32,
    pub revision: u64,
    pub current_index: Option<u64>,
    pub autoplay_similar: bool,
    /// Number of queue entries changed by the command returning this page.
    /// Ordinary page reads and unchanged automatic extension checks return 0.
    pub changed_count: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSettings {
    pub autoplay_similar: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PlaybackSource {
    Library {
        #[serde(default)]
        view: Option<String>,
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        sort: Option<Value>,
    },
    Album {
        album_id: String,
    },
    Artist {
        artist_id: String,
    },
    Playlist {
        playlist_id: String,
    },
    Search {
        query: String,
    },
    Explicit {
        track_ids: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackContext {
    pub source: PlaybackSource,
    #[serde(default)]
    pub start_track_id: Option<String>,
    #[serde(default)]
    pub resume_context_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackOrder {
    pub id: String,
    pub name: String,
}

/// Snapshot of foobar2000's user-facing audio engine settings. The revision is
/// owned by the Bridge and must be echoed as `revision` when applying changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettings {
    pub schema_version: u32,
    pub revision: u64,
    pub capabilities: Vec<String>,
    pub group_access: HashMap<String, AudioSettingsGroupAccess>,
    pub output: AudioOutputSettings,
    pub dsp: AudioDspSettings,
    pub replay_gain: AudioReplayGainSettings,
    pub playback: AudioPlaybackSettings,
    pub buffering: AudioAdvancedGroup,
    pub decoding: AudioDecodingSettings,
    pub network: AudioNetworkSettings,
    pub advanced: AudioAdvancedGroup,
    pub components: Vec<AudioComponentInfo>,
    pub native_preferences: Vec<AudioNativePreferencePage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioNativePreferencesResult {
    pub opened: bool,
    pub fallback: bool,
    pub message: Option<String>,
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            schema_version: 1,
            revision: 0,
            capabilities: Vec::new(),
            group_access: HashMap::new(),
            output: AudioOutputSettings::default(),
            dsp: AudioDspSettings::default(),
            replay_gain: AudioReplayGainSettings::default(),
            playback: AudioPlaybackSettings::default(),
            buffering: AudioAdvancedGroup::default(),
            decoding: AudioDecodingSettings::default(),
            network: AudioNetworkSettings::default(),
            advanced: AudioAdvancedGroup::default(),
            components: Vec::new(),
            native_preferences: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettingsGroupAccess {
    pub read: bool,
    pub write: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioAdvancedGroup {
    pub entries: Vec<AudioAdvancedEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioNetworkSettings {
    pub entries: Vec<AudioAdvancedEntry>,
    pub proxy: AudioNetworkProxySettings,
    pub radio_song_titles: AudioNetworkToggleSetting,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioNetworkProxySettings {
    pub supported: bool,
    pub mode: Option<String>,
    pub manual_address_configured: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioNetworkToggleSetting {
    pub supported: bool,
    pub enabled: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioDecodingSettings {
    pub entries: Vec<AudioAdvancedEntry>,
    pub decoders: Vec<AudioDecoderInfo>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioDecoderInfo {
    pub guid: String,
    pub name: String,
    pub enabled: bool,
    pub priority: Option<u32>,
    pub preferences_guid: Option<String>,
    pub configurable: bool,
    pub low_merit: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioNativePreferencePage {
    pub guid: String,
    pub parent_guid: Option<String>,
    pub name: String,
    pub path: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioAdvancedEntry {
    pub guid: String,
    pub parent_guid: Option<String>,
    pub name: String,
    pub path: Vec<String>,
    pub group: String,
    #[serde(rename = "type")]
    pub value_type: String,
    pub current_value: Value,
    pub default_value: Value,
    pub validated: bool,
    pub writable: bool,
    pub restart_required: String,
    pub constraints: Option<Value>,
}

impl Default for AudioAdvancedEntry {
    fn default() -> Self {
        Self {
            guid: String::new(),
            parent_guid: None,
            name: String::new(),
            path: Vec::new(),
            group: "advanced".into(),
            value_type: "string".into(),
            current_value: Value::Null,
            default_value: Value::Null,
            validated: false,
            writable: false,
            restart_required: "none".into(),
            constraints: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioComponentInfo {
    pub file: String,
    pub name: String,
    pub version: String,
    pub load_status: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettingsApplyResult {
    pub settings: AudioSettings,
    pub applied_groups: Vec<String>,
    pub restart_required: String,
}

impl Default for AudioSettingsApplyResult {
    fn default() -> Self {
        Self {
            settings: AudioSettings::default(),
            applied_groups: Vec::new(),
            restart_required: "none".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputSettings {
    pub devices: Vec<AudioOutputDevice>,
    pub current: AudioOutputCurrent,
    pub supports: AudioOutputSupports,
    pub advanced_entries: Vec<AudioAdvancedEntry>,
    pub device_overrides: Value,
    pub fading_timings: AudioFadingTimings,
}

impl Default for AudioOutputSettings {
    fn default() -> Self {
        Self {
            devices: Vec::new(),
            current: AudioOutputCurrent::default(),
            supports: AudioOutputSupports::default(),
            advanced_entries: Vec::new(),
            device_overrides: Value::Null,
            fading_timings: AudioFadingTimings::default(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioFadingTimings {
    pub supported: bool,
    pub reason: Option<String>,
    pub constraints: AudioFadingConstraints,
    pub pause_stop: AudioFadePair,
    pub seek: AudioFadePair,
    pub manual_track_change: AudioFadePair,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioFadingConstraints {
    pub min_ms: u32,
    pub max_ms: u32,
    pub step_ms: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioFadePair {
    pub fade_in_ms: u32,
    pub fade_out_ms: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    pub output_id: String,
    pub device_id: String,
    pub display_name: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputCurrent {
    pub output_id: Option<String>,
    pub device_id: Option<String>,
    pub buffer_ms: f64,
    pub bit_depth: Value,
    pub dither: Value,
    pub fades: Value,
    pub mode: Option<String>,
}

impl Default for AudioOutputCurrent {
    fn default() -> Self {
        Self {
            output_id: None,
            device_id: None,
            buffer_ms: 0.0,
            bit_depth: Value::from(0),
            dither: Value::Bool(false),
            fades: Value::Bool(false),
            mode: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputSupports {
    pub buffer: Value,
    pub bit_depth: Value,
    pub dither: Value,
    pub fades: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioDspSettings {
    pub chain: Vec<AudioDspEntry>,
    pub available: Vec<AudioDspAvailableEntry>,
    pub presets: Vec<AudioDspPreset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDspAvailableEntry {
    pub owner_id: String,
    pub name: String,
    pub configurable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDspEntry {
    pub instance_id: String,
    pub owner_id: String,
    pub name: String,
    pub configurable: bool,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    /// Internal marker injected by the frontend when round-tripping an
    /// existing opaque DSP preset through the Rust command boundary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equalizer_bands: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDspPreset {
    pub index: u32,
    pub name: String,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioReplayGainSettings {
    pub source_mode: String,
    pub processing_mode: String,
    pub preamp_without_rg_db: f64,
    pub preamp_with_rg_db: f64,
    pub constraints: Option<Value>,
}

impl Default for AudioReplayGainSettings {
    fn default() -> Self {
        Self {
            source_mode: "none".into(),
            processing_mode: "none".into(),
            preamp_without_rg_db: 0.0,
            preamp_with_rg_db: 0.0,
            constraints: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AudioPlaybackSettings {
    pub orders: Vec<AudioPlaybackOrder>,
    pub active_order_id: Option<String>,
    pub entries: Vec<AudioAdvancedEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioPlaybackOrder {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsPayload {
    pub track_id: String,
    pub text: Option<String>,
    pub source: Option<String>,
    pub synced: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn old_bridge_player_state_defaults_new_queue_fields() {
        let state: PlayerState = serde_json::from_value(json!({
            "status": "stopped",
            "track": null,
            "positionMs": 0,
            "durationMs": 0,
            "volume": 0.5,
            "muted": false,
            "shuffle": false,
            "repeatMode": "off",
            "mock": false
        }))
        .unwrap();

        assert_eq!(state.queue_revision, 0);
        assert_eq!(state.queue_total, 0);
        assert_eq!(state.current_index, None);
        assert_eq!(state.source, None);
        assert!(state.available_playback_orders.is_empty());
    }

    #[test]
    fn playback_source_uses_tagged_camel_case_wire_shape() {
        assert_eq!(
            serde_json::to_value(PlaybackSource::Explicit {
                track_ids: vec!["a".into(), "b".into()]
            })
            .unwrap(),
            json!({ "type": "explicit", "trackIds": ["a", "b"] })
        );
        assert_eq!(
            serde_json::to_value(PlaybackSource::Playlist {
                playlist_id: "p".into()
            })
            .unwrap(),
            json!({ "type": "playlist", "playlistId": "p" })
        );
    }
}
