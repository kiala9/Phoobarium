import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { lyrics, playlists, tracks } from "../data/library";
import {
  albumArtistLabel,
  albumContributorFingerprint,
  parseArtistCredit,
  type ArtistCredit,
} from "../lib/artistCredit";
import {
  isCompletedPlayback,
  isResumeEligible,
  localDayKey,
  qualifyingPlayThresholdMs,
  rankArtistsByListening,
  type ListeningDailyRecord,
  type PlaybackResumeRecord,
} from "../lib/playbackHistory";

export type BridgeStatus = {
  state:
    | "disabled"
    | "starting"
    | "listening"
    | "authenticating"
    | "connected"
    | "reconnecting"
    | "faulted"
    | "stopped";
  pipeName: string | null;
  protocolVersion: number;
  connectedClient: string | null;
  backendInstanceId: string | null;
  bridgeVersion: string | null;
  foobarVersion: string | null;
  architecture: string | null;
  lastError: string | null;
  since: string;
};

export type BackendLifecycle =
  | "uninstalled"
  | "installing"
  | "stopped"
  | "starting"
  | "ready"
  | "degraded"
  | "updating";

export type BackendStatus = {
  state: BackendLifecycle;
  version: string | null;
  processId: number | null;
  ownedProcess: boolean;
  bridgeConnected: boolean;
  retryAttempt: number;
  lastError: string | null;
  since: string;
};

export type DatabaseHealthSnapshot = {
  state: "healthy" | "integrity_check_failed" | "read_only" | "unavailable" | string;
  writable: boolean;
  quickCheck: string;
  checkedAt: string;
  path: string;
};

export type BackendDiagnostics = {
  database: DatabaseHealthSnapshot;
  backend: BackendStatus;
  bridge: BridgeStatus;
  capabilities: string[];
  retryCount: number;
  lastCanonicalSync: string | null;
  scanErrors: string[];
  dataDir: string;
  logDir: string;
};

export type CacheDiagnostics = {
  artworkFiles: number;
  artworkBytes: number;
  missingMarkers: number;
  lyricsTracks: number;
  totalTracks: number;
  lyricsCoverage: number;
  stagingFiles: number;
  stagingBytes: number;
};

export type CacheOperationResult = {
  removedFiles: number;
  removedBytes: number;
  snapshot: CacheDiagnostics;
};

export type EqualizerPreset = {
  name: string;
  bands: number[];
  source: string;
  createdAt: string;
  updatedAt: string;
};

export type EqualizerImportReport = {
  presets: EqualizerPreset[];
  importedCount: number;
  unchangedCount: number;
  targetUpdated: boolean;
};

export type LibraryRoot = {
  id: string;
  displayName: string;
  enabled: boolean;
  state: string;
  trackCount: number;
  lastScanAt: string | null;
  lastError: string | null;
};

export type LibraryScanResult = {
  generationId: string;
  rootId: string;
  state: string;
  discoveredFiles: number;
  importedTracks: number;
  rejectedFiles: number;
  message: string | null;
};

export type MigrationStatus = {
  id: string | null;
  state:
    | "idle"
    | "inspecting"
    | "staging"
    | "verifying"
    | "committing"
    | "completed"
    | "cancelled"
    | "failed";
  phase: string;
  discoveredTracks: number;
  importedTracks: number;
  importedPlaylists: number;
  missingItems: number;
  cancellable: boolean;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
};

export type MigrationInspection = {
  available: boolean;
  sourcePath: string | null;
  bridgeConnected: boolean;
  requiresTemporaryBridge: boolean;
  estimatedTrackCount: number | null;
  playlistCount: number | null;
  message: string;
};

export type BackendTrack = {
  id: string;
  title: string;
  artist: string;
  artistCredit?: ArtistCredit;
  album: string;
  albumId?: string;
  albumArtworkTrackIds?: string[];
  durationMs: number;
  artworkUrl: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  genre: string | null;
  favorite: boolean;
};

export type AppBootstrap = {
  app: {
    name: string;
    version: string;
    platform: string;
    arch: string;
    dataDir: string;
    sessionFile: string;
  };
  player: PlayerSnapshot;
  bridge: BridgeStatus;
  backend: BackendStatus;
  library: {
    trackCount: number;
    albumCount: number;
    artistCount: number;
    playlistCount: number;
    totalDurationMs: number;
  };
  libraryRoots: LibraryRoot[];
  homeSections: unknown[];
  palettes: unknown[];
  configuredFoobarPath: string | null;
};

export type PlayerSnapshot = {
  status: "stopped" | "playing" | "paused";
  track: BackendTrack | null;
  positionMs: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeatMode: "off" | "all" | "one";
  mock: boolean;
  queueRevision?: number;
  queueTotal?: number;
  currentIndex?: number | null;
  source?: PlaybackSource | null;
  activePlaybackOrder?: PlaybackOrder | null;
  availablePlaybackOrders?: PlaybackOrder[];
  autoplaySimilar?: boolean;
};

export type AudioSpectrumSnapshot = {
  available: boolean;
  bands: number[];
  sampleRate: number;
  fftSize: number;
};

/**
 * A capability advertised by the private Bridge for audio settings. The
 * concrete Bridge may add capabilities in future versions, so the frontend
 * deliberately keeps this an open string union.
 */
export type AudioSettingsCapability =
  | "audio.settings.read"
  | "audio.settings.write"
  | "audio.output"
  | "audio.dsp"
  | "audio.replayGain"
  | "audio.playback"
  | "audio.buffering"
  | "audio.decoding"
  | "audio.network"
  | "audio.advanced"
  | "audio.components"
  | "audio.spectrum"
  | "host.openPreferences"
  | (string & {});

export type AudioSettingsRestartRequirement = "none" | "playback" | "backend";

export type AudioSettingsWritableGroup =
  | "output"
  | "dsp"
  | "replayGain"
  | "playback"
  | "buffering"
  | "decoding"
  | "network"
  | "advanced";

export type AudioSettingsGroup = AudioSettingsWritableGroup | "components";

export const AUDIO_SETTINGS_WRITABLE_GROUPS: readonly AudioSettingsWritableGroup[] = [
  "output",
  "dsp",
  "replayGain",
  "playback",
  "buffering",
  "decoding",
  "network",
  "advanced",
];

export const AUDIO_SETTINGS_GROUPS: readonly AudioSettingsGroup[] = [
  ...AUDIO_SETTINGS_WRITABLE_GROUPS,
  "components",
];

export type AudioSettingsGroupAccess = Record<
  string,
  { read: boolean; write: boolean; reason?: string }
>;

export type AdvancedSettingValue = boolean | number | string;

export type AdvancedSetting = {
  guid: string;
  parentGuid: string | null;
  name: string;
  path: string[];
  group: "playback" | "buffering" | "decoding" | "network" | "output" | "advanced";
  type: "boolean" | "integer" | "string";
  currentValue: AdvancedSettingValue;
  defaultValue: AdvancedSettingValue;
  validated: boolean;
  writable: boolean;
  restartRequired: AudioSettingsRestartRequirement;
  constraints?: {
    min?: number;
    max?: number;
    allowed?: AdvancedSettingValue[];
  };
};

export type AudioSettingsEntryGroup = {
  entries: AdvancedSetting[];
  [key: string]: unknown;
};

export type AudioNetworkProxyMode = "none" | "system" | "manual";

export type AudioNetworkSettings = AudioSettingsEntryGroup & {
  proxy: {
    supported: boolean;
    mode: AudioNetworkProxyMode | null;
    manualAddressConfigured: boolean;
    reason?: string;
  };
  radioSongTitles: {
    supported: boolean;
    enabled: boolean;
    reason?: string;
  };
};

export type AudioDecoderInfo = {
  guid: string;
  name: string;
  enabled: boolean;
  priority: number | null;
  preferencesGuid: string | null;
  configurable: boolean;
  lowMerit: boolean;
};

export type AudioDecodingSettings = AudioSettingsEntryGroup & {
  decoders: AudioDecoderInfo[];
};

export type AudioNativePreferencePage = {
  guid: string;
  parentGuid: string | null;
  name: string;
  path: string[];
};

export type ComponentInfo = {
  file: string;
  name: string;
  version: string;
  loadStatus: string;
  reason?: string;
  [key: string]: unknown;
};

export type AudioOutputDevice = {
  id?: string;
  outputId: string;
  deviceId: string;
  displayName: string;
  name?: string;
  isDefault?: boolean;
  mode?: string;
  [key: string]: unknown;
};

export type AudioOutputCurrent = {
  outputId: string | null;
  deviceId: string | null;
  bufferMs: number;
  bitDepth: number | string;
  dither: boolean | string;
  fades: boolean | string;
  mode?: "shared" | "exclusive" | string;
  format?: string;
  [key: string]: unknown;
};

export type AudioOutputSupports = {
  buffer: unknown;
  bitDepth: unknown;
  dither: unknown;
  fades: unknown;
  [key: string]: unknown;
};

export type AudioFadePair = {
  fadeInMs: number;
  fadeOutMs: number;
};

export type AudioFadingTimings = {
  supported: boolean;
  reason?: string;
  constraints: {
    minMs: number;
    maxMs: number;
    stepMs: number;
  };
  pauseStop: AudioFadePair;
  seek: AudioFadePair;
  manualTrackChange: AudioFadePair;
};

export type AudioOutputSettings = {
  devices: AudioOutputDevice[];
  current: AudioOutputCurrent;
  supports: AudioOutputSupports;
  fadingTimings: AudioFadingTimings;
  [key: string]: unknown;
};

export type AudioDspChainEntry = {
  instanceId: string;
  ownerId: string;
  name: string;
  configurable: boolean;
  enabled?: boolean;
  type?: string;
  params?: { eqBands?: number[]; [key: string]: unknown };
  equalizerBands?: number[];
  data?: string;
  [key: string]: unknown;
};

export type AudioDspAvailableEntry = {
  ownerId: string;
  name: string;
  configurable: boolean;
  type?: string;
  [key: string]: unknown;
};

export type AudioDspPreset = {
  index: number;
  name: string;
  selected: boolean;
  [key: string]: unknown;
};

export type AudioDspSettings = {
  chain: AudioDspChainEntry[];
  available: AudioDspAvailableEntry[];
  presets: AudioDspPreset[];
  selectedPreset?: number | null;
  loadPreset?: number | null;
  [key: string]: unknown;
};

export type AudioReplayGainSourceMode = "none" | "track" | "album" | "byPlaybackOrder";
export type AudioReplayGainProcessingMode = "none" | "gain" | "gainAndPeak" | "peak";

export type AudioReplayGainRangeConstraint = {
  min: number;
  max: number;
  step: number;
};

export type AudioReplayGainSettings = {
  sourceMode: AudioReplayGainSourceMode;
  processingMode: AudioReplayGainProcessingMode;
  preampWithoutRgDb: number;
  preampWithRgDb: number;
  preampWithoutRg?: number;
  preampWithRg?: number;
  constraints?: {
    preampWithoutRgDb?: AudioReplayGainRangeConstraint;
    preampWithRgDb?: AudioReplayGainRangeConstraint;
  };
  [key: string]: unknown;
};

export type AudioPlaybackOrder = {
  id: string;
  name: string;
  [key: string]: unknown;
};

export type AudioPlaybackSettings = {
  orders: AudioPlaybackOrder[];
  activeOrderId: string | null;
  entries?: AdvancedSetting[];
  active?: number | null;
  activeName?: string | null;
  activeGuid?: string | null;
  [key: string]: unknown;
};

export type AudioSettingsSnapshot = {
  schemaVersion: number;
  revision: number;
  capabilities: AudioSettingsCapability[];
  groupAccess: AudioSettingsGroupAccess;
  output: AudioOutputSettings;
  dsp: AudioDspSettings;
  replayGain: AudioReplayGainSettings;
  playback: AudioPlaybackSettings;
  buffering: AudioSettingsEntryGroup;
  decoding: AudioDecodingSettings;
  network: AudioNetworkSettings;
  advanced: AudioSettingsEntryGroup;
  components: ComponentInfo[];
  nativePreferences: AudioNativePreferencePage[];
};

export type AudioSettingsDraft = Omit<
  AudioSettingsSnapshot,
  "schemaVersion" | "revision" | "capabilities" | "groupAccess" | "components" | "nativePreferences"
>;

export type AudioSettingsApplyRequest = {
  revision: number;
  draft: Partial<AudioSettingsDraft>;
};

export type AudioSettingsApplySettingsRequest = {
  revision: number;
  settings: Partial<AudioSettingsDraft>;
};

export type AudioSettingsApplyResult = {
  settings: AudioSettingsSnapshot;
  appliedGroups: AudioSettingsWritableGroup[];
  restartRequired: AudioSettingsRestartRequirement;
};
export type NativePreferencesPage =
  | "output"
  | "dsp"
  | "playback"
  | "components"
  | "decoding"
  | "advanced";

export type AudioSettingsEvent = {
  snapshot?: AudioSettingsSnapshot;
  settings?: AudioSettingsSnapshot;
  revision?: number;
  [key: string]: unknown;
};

export type AudioNativePreferencesResult = {
  opened: boolean;
  fallback: boolean;
  message: string | null;
};

export type BackendErrorShape = {
  code?: string;
  errorCode?: string;
  message?: string;
  details?: unknown;
  error?: unknown;
  data?: unknown;
};

export const STATE_CONFLICT = "STATE_CONFLICT" as const;

/** Return a stable backend error code across Tauri's serialized error shapes. */
export function getBackendErrorCode(error: unknown): string | null {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return null;
  const value = error as BackendErrorShape;
  if (typeof value.code === "string") return value.code;
  if (typeof value.errorCode === "string") return value.errorCode;
  if (value.error) return getBackendErrorCode(value.error);
  if (value.details && typeof value.details === "object") {
    const details = value.details as BackendErrorShape;
    if (typeof details.code === "string") return details.code;
    if (typeof details.errorCode === "string") return details.errorCode;
  }
  if (value.data && typeof value.data === "object") {
    const data = value.data as BackendErrorShape;
    if (typeof data.code === "string") return data.code;
    if (typeof data.errorCode === "string") return data.errorCode;
  }
  return null;
}

export function getBackendErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === "object") {
    const value = error as BackendErrorShape;
    if (typeof value.message === "string") return value.message;
    if (value.error) return getBackendErrorMessage(value.error);
  }
  return "后端请求失败";
}

export function isStateConflictError(error: unknown): boolean {
  return getBackendErrorCode(error)?.toUpperCase() === STATE_CONFLICT;
}

export type SeekIntent = "user_scrub" | "resume_restore";

export type LedgerAnnotation = {
  kind: "seek";
  intent?: SeekIntent;
  surface?: string;
  positionMs?: number;
};

export type PlayerCommand =
  | { type: "play" }
  | { type: "pause" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; position: number; intent?: SeekIntent; surface?: string }
  | { type: "volume"; value: number }
  | { type: "playTrack"; trackId: string; queueTrackIds?: string[] };

export type LibraryQuery = {
  view?: string;
  query?: string;
  offset?: number;
  limit?: number;
};

export type LibraryPage = {
  view: string;
  items: BackendTrack[];
  total: number;
  offset: number;
  limit: number;
};

export type PlaylistSummary = {
  id: string;
  name: string;
  description: string | null;
  trackCount: number;
  durationMs: number;
  artworkUrls: string[];
  playCount: number;
  updatedAt: string;
};

export type Page<T> = {
  items: T[];
  total: number;
  offset: number;
  limit: number;
};

export type LibrarySort = string | { field: string; direction?: "asc" | "desc" };

export type LibrarySummary = {
  trackCount: number;
  albumCount: number;
  artistCount: number;
  playlistCount: number;
  totalDurationMs: number;
  playlistItemCount: number;
  playlistDurationMs: number;
  favoriteCount: number;
  favoriteArtworkUrl: string | null;
  favoriteArtworkTrackId: string | null;
  favoritePlayCount: number;
};

export type BackendAlbum = {
  id: string;
  title: string;
  artist: string;
  year: number | null;
  trackCount: number;
  durationMs: number;
  artworkUrl: string | null;
  artworkTrackId: string | null;
  artworkTrackIds?: string[];
};

export type BackendArtist = {
  id: string;
  name: string;
  trackCount: number;
  albumCount: number;
  durationMs: number;
  artworkUrl: string | null;
  artworkTrackId: string | null;
};

export type TrackLocateResult = {
  found: boolean;
  index: number | null;
  offset: number | null;
  trackId: string;
};

export type PlaybackOrder = { id: string; name: string };

export type PlaybackSource =
  | { type: "library"; view?: string; query?: string; sort?: LibrarySort }
  | { type: "album"; albumId: string }
  | { type: "artist"; artistId: string }
  | { type: "playlist"; playlistId: string }
  | { type: "search"; query: string }
  | { type: "explicit"; trackIds: string[] };

export type QueueItem = { position: number; track: BackendTrack };
export type QueuePage = Page<QueueItem> & {
  revision: number;
  currentIndex: number | null;
  autoplaySimilar: boolean;
  /** Number of tracks appended or replaced by the command that returned this page. */
  changedCount?: number;
};

export type PlaylistItem = QueueItem & { playlistItemId?: string | null };

export type PlaybackResumeItem = PlaybackResumeRecord & {
  contextId: string;
  track: BackendTrack;
  source: PlaybackSource | null;
  contextSource: PlaybackSource | null;
  previewTracks: BackendTrack[];
  trackCount: number;
};

export type PlaybackLastSession = PlaybackResumeRecord & {
  contextId: string | null;
  track: BackendTrack;
  source: PlaybackSource | null;
};

export type PlaybackProgressRecord = {
  trackId: string;
  positionMs: number;
  durationMs: number;
  listenedMs?: number;
  playedAt?: string;
  completed?: boolean;
  source?: PlaybackSource | null;
};

export type TopArtistItem = {
  artistId: string;
  name: string;
  listenedMs: number;
  lastPlayedAt: string;
  trackCount: number;
  albumCount: number;
  artworkTrackId: string | null;
};

const browserBridge: BridgeStatus = {
  state: "connected",
  pipeName: "\\\\.\\pipe\\phoobarium-browser-preview",
  protocolVersion: 2,
  backendInstanceId: "browser-preview",
  bridgeVersion: "0.3.0",
  foobarVersion: "2.25.10",
  architecture: "x64",
  connectedClient: "Mock Bridge 2.0",
  lastError: null,
  since: new Date(0).toISOString(),
};

const browserBackend: BackendStatus = {
  state: "ready",
  version: "2.25.10",
  processId: 2000,
  ownedProcess: true,
  bridgeConnected: true,
  retryAttempt: 0,
  lastError: null,
  since: new Date(0).toISOString(),
};

const browserRoot: LibraryRoot = {
  id: "browser-music",
  displayName: "Music",
  enabled: true,
  state: "ready",
  trackCount: tracks.length,
  lastScanAt: new Date(0).toISOString(),
  lastError: null,
};

const browserDiagnostics: BackendDiagnostics = {
  database: {
    state: "healthy",
    writable: true,
    quickCheck: "ok",
    checkedAt: new Date(0).toISOString(),
    path: "browser-preview/library-cache.sqlite3",
  },
  backend: browserBackend,
  bridge: browserBridge,
  capabilities: [
    "audio.settings.read",
    "audio.settings.write",
    "audio.output",
    "audio.dsp",
    "audio.replayGain",
    "audio.playback",
    "audio.buffering",
    "audio.decoding",
    "audio.network",
    "audio.advanced",
    "audio.components",
  ],
  retryCount: 0,
  lastCanonicalSync: new Date(0).toISOString(),
  scanErrors: [],
  dataDir: "browser-preview/data",
  logDir: "browser-preview/logs",
};

const browserCacheDiagnostics: CacheDiagnostics = {
  artworkFiles: tracks.filter((track) => track.artworkUrl).length,
  artworkBytes: 0,
  missingMarkers: tracks.filter((track) => !track.artworkUrl).length,
  lyricsTracks: 1,
  totalTracks: tracks.length,
  lyricsCoverage: tracks.length > 0 ? 1 / tracks.length : 0,
  stagingFiles: 0,
  stagingBytes: 0,
};

const browserAudioSettings: AudioSettingsSnapshot = {
  schemaVersion: 2,
  revision: 1,
  capabilities: [
    "audio.settings.read",
    "audio.settings.write",
    "audio.output",
    "audio.dsp",
    "audio.replayGain",
    "audio.playback",
    "audio.buffering",
    "audio.decoding",
    "audio.network",
    "audio.advanced",
    "audio.components",
    "host.openPreferences",
  ],
  groupAccess: {
    output: { read: true, write: true },
    dsp: { read: true, write: true },
    replayGain: { read: true, write: true },
    playback: { read: true, write: true },
    buffering: { read: true, write: true },
    decoding: { read: true, write: true },
    network: { read: true, write: true },
    advanced: { read: true, write: true },
    components: { read: true, write: false, reason: "组件清单为只读信息。" },
  },
  output: {
    devices: [
      {
        outputId: "default",
        deviceId: "browser-preview-output",
        displayName: "Default output (browser preview)",
        name: "Default output (browser preview)",
        isDefault: true,
        mode: "shared",
      },
    ],
    current: {
      outputId: "default",
      deviceId: "browser-preview-output",
      mode: "shared",
      bufferMs: 1_000,
      bitDepth: "32-bit float",
      dither: "none",
      fades: true,
      format: "32-bit float",
    },
    supports: {
      buffer: { minMs: 50, maxMs: 30_000, stepMs: 10 },
      bitDepth: [16, 24, 32],
      dither: ["none", "triangular"],
      fades: true,
      modes: ["shared", "exclusive"],
    },
    fadingTimings: {
      supported: true,
      constraints: { minMs: 0, maxMs: 10_000, stepMs: 10 },
      pauseStop: { fadeInMs: 500, fadeOutMs: 800 },
      seek: { fadeInMs: 100, fadeOutMs: 100 },
      manualTrackChange: { fadeInMs: 100, fadeOutMs: 100 },
    },
  },
  dsp: {
    chain: [
      {
        instanceId: "browser-resampler",
        ownerId: "builtin",
        name: "Resampler",
        configurable: true,
        enabled: true,
      },
      {
        instanceId: "browser-equalizer",
        ownerId: "builtin",
        name: "Equalizer",
        configurable: true,
        enabled: true,
        type: "equalizer",
        params: { eqBands: Array.from({ length: 18 }, () => 0) },
      },
    ],
    available: [
      { ownerId: "builtin-resampler", name: "Resampler", configurable: true, type: "resampler" },
      { ownerId: "builtin-equalizer", name: "Equalizer", configurable: true, type: "equalizer" },
      { ownerId: "builtin-limiter", name: "Advanced Limiter", configurable: false, type: "limiter" },
    ],
    presets: [
      { index: 0, name: "Headphones", selected: true },
      { index: 1, name: "Speakers", selected: false },
    ],
  },
  replayGain: {
    sourceMode: "byPlaybackOrder",
    processingMode: "gainAndPeak",
    preampWithoutRgDb: 0,
    preampWithRgDb: 0,
    constraints: {
      preampWithoutRgDb: { min: -120, max: 120, step: 0.1 },
      preampWithRgDb: { min: -120, max: 120, step: 0.1 },
    },
  },
  playback: {
    orders: [
      { id: "default", name: "Default" },
      { id: "repeat", name: "Repeat" },
      { id: "shuffle", name: "Shuffle" },
    ],
    activeOrderId: "default",
    entries: [],
  },
  buffering: {
    entries: [
      {
        guid: "buffering-full-file-threshold",
        parentGuid: null,
        name: "整文件缓冲阈值",
        path: ["Playback", "Buffering", "Full file threshold"],
        group: "buffering",
        type: "integer",
        currentValue: 16,
        defaultValue: 0,
        validated: true,
        writable: true,
        restartRequired: "playback",
        constraints: { min: 0, max: 512 },
      },
    ],
  },
  decoding: {
    decoders: [
      {
        guid: "browser-decoder-flac",
        name: "foobar2000 FLAC Decoder",
        enabled: true,
        priority: 0,
        preferencesGuid: null,
        configurable: false,
        lowMerit: false,
      },
      {
        guid: "browser-decoder-ffmpeg",
        name: "foobar2000 FFmpeg Audio Decoder",
        enabled: true,
        priority: 1,
        preferencesGuid: "browser-preferences-decoding",
        configurable: true,
        lowMerit: false,
      },
    ],
    entries: [
      {
        guid: "decoding-worker-count",
        parentGuid: null,
        name: "解码工作线程",
        path: ["Decoding", "Worker count"],
        group: "decoding",
        type: "integer",
        currentValue: 2,
        defaultValue: 2,
        validated: true,
        writable: true,
        restartRequired: "playback",
        constraints: { min: 1, max: 8 },
      },
    ],
  },
  network: {
    proxy: {
      supported: true,
      mode: "system",
      manualAddressConfigured: true,
    },
    radioSongTitles: {
      supported: true,
      enabled: true,
    },
    entries: [
      {
        guid: "network-read-ahead-ms",
        parentGuid: null,
        name: "网络预读",
        path: ["Networking", "Read ahead"],
        group: "network",
        type: "integer",
        currentValue: 1_500,
        defaultValue: 1_000,
        validated: true,
        writable: true,
        restartRequired: "backend",
        constraints: { min: 0, max: 10_000 },
      },
    ],
  },
  advanced: {
    entries: [
      {
        guid: "advanced-playback-pipeline",
        parentGuid: null,
        name: "播放管线",
        path: ["Advanced", "Playback pipeline"],
        group: "advanced",
        type: "boolean",
        currentValue: true,
        defaultValue: true,
        validated: true,
        writable: true,
        restartRequired: "backend",
      },
      {
        guid: "advanced-playback-pipeline-priority",
        parentGuid: "advanced-playback-pipeline",
        name: "工作线程优先级",
        path: ["Advanced", "Playback pipeline", "Worker priority"],
        group: "advanced",
        type: "string",
        currentValue: "normal",
        defaultValue: "normal",
        validated: true,
        writable: true,
        restartRequired: "playback",
        constraints: { allowed: ["low", "normal", "high"] },
      },
      {
        guid: "advanced-component-owned",
        parentGuid: null,
        name: "组件专属选项",
        path: ["Advanced", "Component-owned option"],
        group: "advanced",
        type: "string",
        currentValue: "native-only",
        defaultValue: "native-only",
        validated: false,
        writable: false,
        restartRequired: "none",
      },
    ],
  },
  components: [
    {
      file: "foo_phoobarium_bridge.dll",
      name: "Phoobarium Bridge",
      version: "0.4.2",
      loadStatus: "loaded",
    },
    {
      file: "foo_out_wasapi.dll",
      name: "WASAPI output support",
      version: "3.4",
      loadStatus: "loaded",
    },
  ],
  nativePreferences: [
    { guid: "browser-preferences-output", parentGuid: null, name: "Output", path: ["Playback", "Output"] },
    { guid: "browser-preferences-devices", parentGuid: "browser-preferences-output", name: "Devices", path: ["Playback", "Output", "Devices"] },
    { guid: "browser-preferences-dsp", parentGuid: null, name: "DSP Manager", path: ["Playback", "DSP Manager"] },
    { guid: "browser-preferences-decoding", parentGuid: null, name: "Decoding", path: ["Playback", "Decoding"] },
    { guid: "browser-preferences-networking", parentGuid: null, name: "Networking", path: ["Networking"] },
    { guid: "browser-preferences-passwords", parentGuid: "browser-preferences-networking", name: "Saved Passwords", path: ["Networking", "Saved Passwords"] },
    { guid: "browser-preferences-remote", parentGuid: "browser-preferences-networking", name: "Remote Control", path: ["Networking", "UPnP", "Remote Control"] },
    { guid: "browser-preferences-streaming", parentGuid: "browser-preferences-networking", name: "Streaming to Devices", path: ["Networking", "UPnP", "Streaming to Devices"] },
    { guid: "browser-preferences-advanced", parentGuid: null, name: "Advanced", path: ["Advanced"] },
  ],
};

export function cloneAudioSettings(snapshot: AudioSettingsSnapshot): AudioSettingsSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as AudioSettingsSnapshot;
}

const cloneJson = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type JsonRecord = Record<string, unknown>;

const asRecord = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};

const asString = (value: unknown, fallback: string | null = null): string | null =>
  typeof value === "string" && value.length > 0 ? value : fallback;

const asNumber = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const asBoolean = (value: unknown, fallback: boolean): boolean =>
  typeof value === "boolean" ? value : fallback;

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const audioCapabilityForSettingsGroup = (
  group: AudioSettingsGroup,
): AudioSettingsCapability => `audio.${group}` as AudioSettingsCapability;

const normalizeRestartRequirement = (value: unknown): AudioSettingsRestartRequirement =>
  value === "playback" || value === "backend" ? value : "none";

const asAdvancedValue = (value: unknown, fallback: AdvancedSettingValue): AdvancedSettingValue =>
  typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
    ? value
    : fallback;

const normalizeAdvancedSettings = (
  value: unknown,
  fallbackGroup: AdvancedSetting["group"],
): AdvancedSetting[] =>
  asArray(value).map((item, index) => {
    const entry = asRecord(item);
    const path = asArray(entry.path).filter((part): part is string => typeof part === "string" && part.length > 0);
    const inferredValue = asAdvancedValue(entry.currentValue ?? entry.current, "");
    const type: AdvancedSetting["type"] =
      entry.type === "boolean" || entry.type === "integer" || entry.type === "string"
        ? entry.type
        : typeof inferredValue === "boolean"
          ? "boolean"
          : typeof inferredValue === "number"
            ? "integer"
            : "string";
    const defaultForType: AdvancedSettingValue = type === "boolean" ? false : type === "integer" ? 0 : "";
    const currentValue = asAdvancedValue(entry.currentValue ?? entry.current, defaultForType);
    const defaultValue = asAdvancedValue(entry.defaultValue ?? entry.default, defaultForType);
    const rawGroup = entry.group;
    const group: AdvancedSetting["group"] =
      rawGroup === "playback" || rawGroup === "buffering" || rawGroup === "decoding" ||
      rawGroup === "network" || rawGroup === "output" || rawGroup === "advanced"
        ? rawGroup
        : fallbackGroup;
    const constraintsRaw = asRecord(entry.constraints);
    const allowed = asArray(constraintsRaw.allowed).filter(
      (candidate): candidate is AdvancedSettingValue =>
        typeof candidate === "boolean" || typeof candidate === "string" ||
        (typeof candidate === "number" && Number.isFinite(candidate)),
    );
    const constraints = {
      ...(typeof constraintsRaw.min === "number" && Number.isFinite(constraintsRaw.min)
        ? { min: constraintsRaw.min }
        : {}),
      ...(typeof constraintsRaw.max === "number" && Number.isFinite(constraintsRaw.max)
        ? { max: constraintsRaw.max }
        : {}),
      ...(allowed.length > 0 ? { allowed } : {}),
    };
    const guid =
      asString(entry.guid, asString(entry.id, `${group}:${path.join("/") || index}`)) ??
      `${group}:${index}`;
    return {
      guid,
      parentGuid: asString(entry.parentGuid, asString(entry.parent, null)),
      name: asString(entry.name, path[path.length - 1] ?? guid) ?? guid,
      path,
      group,
      type,
      currentValue,
      defaultValue,
      // Missing validation/write metadata is intentionally read-only. A UI
      // must never infer that an opaque foobar preference is safe to mutate.
      validated: asBoolean(entry.validated, false),
      writable: asBoolean(entry.writable, false),
      restartRequired: normalizeRestartRequirement(entry.restartRequired),
      ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
    };
  });

const normalizeEntryGroup = (
  value: unknown,
  group: AdvancedSetting["group"],
): AudioSettingsEntryGroup => {
  const raw = asRecord(value);
  return { ...raw, entries: normalizeAdvancedSettings(raw.entries, group) };
};

const normalizeNetworkSettings = (value: unknown): AudioNetworkSettings => {
  const raw = asRecord(value);
  const proxy = asRecord(raw.proxy);
  const radioSongTitles = asRecord(raw.radioSongTitles);
  const mode =
    proxy.mode === "none" || proxy.mode === "system" || proxy.mode === "manual"
      ? proxy.mode
      : null;
  return {
    ...raw,
    entries: normalizeAdvancedSettings(raw.entries, "network"),
    proxy: {
      supported: asBoolean(proxy.supported, false),
      mode,
      manualAddressConfigured: asBoolean(proxy.manualAddressConfigured, false),
      ...(asString(proxy.reason, null) ? { reason: asString(proxy.reason, null) ?? undefined } : {}),
    },
    radioSongTitles: {
      supported: asBoolean(radioSongTitles.supported, false),
      enabled: asBoolean(radioSongTitles.enabled, false),
      ...(asString(radioSongTitles.reason, null)
        ? { reason: asString(radioSongTitles.reason, null) ?? undefined }
        : {}),
    },
  };
};

const normalizeGroupAccess = (
  value: unknown,
  capabilities: AudioSettingsCapability[],
): AudioSettingsGroupAccess => {
  const raw = asRecord(value);
  const normalized: AudioSettingsGroupAccess = {};
  for (const [group, accessValue] of Object.entries(raw)) {
    const access = asRecord(accessValue);
    normalized[group] = {
      read: asBoolean(access.read, false),
      write: asBoolean(access.write, false),
      ...(asString(access.reason, null) ? { reason: asString(access.reason, null) ?? undefined } : {}),
    };
  }
  const hasLegacyRead = capabilities.includes("audio.settings.read") || capabilities.includes("audio.read") || capabilities.some(
    (capability) => AUDIO_SETTINGS_GROUPS.some((group) => capability === audioCapabilityForSettingsGroup(group)),
  );
  const hasLegacyWrite = capabilities.includes("audio.settings.write") || capabilities.includes("audio.write");
  for (const group of AUDIO_SETTINGS_GROUPS) {
    if (!normalized[group]) {
      const groupCapability = audioCapabilityForSettingsGroup(group);
      normalized[group] = {
        read: hasLegacyRead && capabilities.includes(groupCapability),
        write: group !== "components" && hasLegacyWrite && capabilities.includes(groupCapability),
        reason: "旧版 Bridge 未提供分组访问元数据。",
      };
    }
    if (group === "components") normalized[group].write = false;
  }
  return normalized;
};

const normalizeComponents = (value: unknown): ComponentInfo[] =>
  asArray(value).map((item, index) => {
    const component = asRecord(item);
    const file = asString(component.file, asString(component.fileName, `component-${index}`)) ?? `component-${index}`;
    return {
      ...component,
      file,
      name: asString(component.name, file) ?? file,
      version: asString(component.version, "未知") ?? "未知",
      loadStatus: asString(component.loadStatus, asString(component.status, "unknown")) ?? "unknown",
      ...(asString(component.reason, null) ? { reason: asString(component.reason, null) ?? undefined } : {}),
    };
  });

const normalizeDecoders = (value: unknown): AudioDecoderInfo[] =>
  asArray(value).map((item, index) => {
    const decoder = asRecord(item);
    const guid = asString(decoder.guid, `decoder-${index}`) ?? `decoder-${index}`;
    const rawPriority = decoder.priority;
    return {
      guid,
      name: asString(decoder.name, guid) ?? guid,
      enabled: asBoolean(decoder.enabled, false),
      priority:
        typeof rawPriority === "number" && Number.isInteger(rawPriority) && rawPriority >= 0
          ? rawPriority
          : null,
      preferencesGuid: asString(decoder.preferencesGuid, null),
      configurable: asBoolean(decoder.configurable, false),
      lowMerit: asBoolean(decoder.lowMerit, false),
    };
  });

const normalizeNativePreferences = (value: unknown): AudioNativePreferencePage[] =>
  asArray(value).map((item, index) => {
    const page = asRecord(item);
    const guid = asString(page.guid, `preferences-${index}`) ?? `preferences-${index}`;
    return {
      guid,
      parentGuid: asString(page.parentGuid, null),
      name: asString(page.name, guid) ?? guid,
      path: asArray(page.path).filter((part): part is string => typeof part === "string" && part.length > 0),
    };
  });

const replayGainSource = (value: unknown): AudioReplayGainSourceMode => {
  if (value === "track" || value === "album" || value === "byPlaybackOrder" || value === "none") {
    return value;
  }
  return ({ 1: "track", 2: "album", 3: "byPlaybackOrder" } as Record<number, AudioReplayGainSourceMode>)[
    asNumber(value, 0)
  ] ?? "none";
};

const replayGainProcessing = (value: unknown): AudioReplayGainProcessingMode => {
  if (value === "gain" || value === "gainAndPeak" || value === "peak" || value === "none") {
    return value;
  }
  return ({ 1: "gain", 2: "gainAndPeak", 3: "peak" } as Record<number, AudioReplayGainProcessingMode>)[
    asNumber(value, 0)
  ] ?? "none";
};

const replayGainRangeConstraint = (value: unknown): AudioReplayGainRangeConstraint | undefined => {
  const raw = asRecord(value);
  const min = raw.min;
  const max = raw.max;
  const step = raw.step;
  if (
    typeof min !== "number" || !Number.isFinite(min) ||
    typeof max !== "number" || !Number.isFinite(max) ||
    typeof step !== "number" || !Number.isFinite(step) ||
    min > max || step <= 0
  ) {
    return undefined;
  }
  return { min, max, step };
};

const normalizeFadingTimings = (value: unknown): AudioFadingTimings => {
  const raw = asRecord(value);
  const constraints = asRecord(raw.constraints);
  const pauseStop = asRecord(raw.pauseStop);
  const seek = asRecord(raw.seek);
  const manualTrackChange = asRecord(raw.manualTrackChange);
  return {
    supported: asBoolean(raw.supported, false),
    reason: asString(raw.reason, null) ?? undefined,
    constraints: {
      minMs: asNumber(constraints.minMs, 0),
      maxMs: asNumber(constraints.maxMs, 10_000),
      stepMs: asNumber(constraints.stepMs, 10),
    },
    pauseStop: {
      fadeInMs: asNumber(pauseStop.fadeInMs, 100),
      fadeOutMs: asNumber(pauseStop.fadeOutMs, 100),
    },
    seek: {
      fadeInMs: asNumber(seek.fadeInMs, 100),
      fadeOutMs: asNumber(seek.fadeOutMs, 100),
    },
    manualTrackChange: {
      fadeInMs: asNumber(manualTrackChange.fadeInMs, 100),
      fadeOutMs: asNumber(manualTrackChange.fadeOutMs, 100),
    },
  };
};

/** Normalize the current Rust/Bridge wire snapshot to the UI-facing contract. */
export function normalizeAudioSettingsSnapshot(value: unknown): AudioSettingsSnapshot {
  const root = asRecord(value);
  const capabilities = asArray(root.capabilities).filter(
    (item): item is AudioSettingsCapability => typeof item === "string",
  );
  const outputRaw = asRecord(root.output);
  const currentRaw = asRecord(outputRaw.current);
  const devices = asArray(outputRaw.devices).map((item, index) => {
    const device = asRecord(item);
    const id = asString(device.id, `device-${index}`) ?? `device-${index}`;
    const outputId = asString(device.outputId, asString(outputRaw.outputId, asString(outputRaw.output, "default"))) ?? "default";
    const deviceId = asString(device.deviceId, id) ?? id;
    const displayName = asString(device.displayName, asString(device.name, id)) ?? id;
    return {
      ...device,
      outputId,
      deviceId,
      displayName,
      name: asString(device.name, displayName) ?? displayName,
      mode: asString(device.mode, null) ?? undefined,
      id,
    } as AudioOutputDevice;
  });
  const outputId =
    asString(currentRaw.outputId, asString(outputRaw.outputId, asString(outputRaw.output, devices[0]?.outputId ?? null))) ??
    null;
  const deviceId =
    asString(currentRaw.deviceId, asString(outputRaw.deviceId, asString(outputRaw.device, devices[0]?.deviceId ?? null))) ??
    null;
  const current: AudioOutputCurrent = {
    ...currentRaw,
    outputId,
    deviceId,
    // `mode` is intentionally absent when the active output module does not
    // expose a stable shared/exclusive distinction. Do not invent a default:
    // the settings page must reflect foobar's declared capabilities.
    mode: asString(currentRaw.mode, asString(outputRaw.mode, null)) ?? undefined,
    bufferMs: asNumber(currentRaw.bufferMs, asNumber(outputRaw.bufferMs, asNumber(outputRaw.bufferLength, 0))),
    bitDepth: (currentRaw.bitDepth ?? outputRaw.bitDepth ?? "32-bit float") as number | string,
    dither: (currentRaw.dither ?? outputRaw.dither ?? "none") as boolean | string,
    fades: (currentRaw.fades ?? outputRaw.fades ?? false) as boolean | string,
    format: asString(currentRaw.format, asString(outputRaw.format, null)) ?? undefined,
  };
  const supportsRaw = asRecord(outputRaw.supports);
  const output: AudioOutputSettings = {
    ...outputRaw,
    devices,
    current,
    fadingTimings: normalizeFadingTimings(outputRaw.fadingTimings),
    supports:
      Object.keys(supportsRaw).length > 0
        ? (supportsRaw as AudioOutputSupports)
        : {
            buffer: { minMs: 50, maxMs: 30_000, stepMs: 10 },
            bitDepth: [],
            dither: [],
            fades: true,
          },
  };
  const dspRaw = asRecord(root.dsp);
  const selectedPreset =
    typeof dspRaw.selectedPreset === "number" ? dspRaw.selectedPreset : null;
  const chain = asArray(dspRaw.chain).map((item, index) => {
    const entry = asRecord(item);
    const { data: _opaqueConfig, ...safeEntry } = entry;
    const ownerId = asString(entry.ownerId, asString(entry.owner, asString(entry.guid, `dsp-${index}`))) ?? `dsp-${index}`;
    const paramsRaw = asRecord(entry.params);
    const eqBands = asArray(paramsRaw.eqBands ?? entry.equalizerBands).filter(
      (band): band is number => typeof band === "number" && Number.isFinite(band),
    );
    return {
      ...safeEntry,
      instanceId: asString(entry.instanceId, `${ownerId}-${index}`) ?? `${ownerId}-${index}`,
      ownerId,
      name: asString(entry.name, ownerId) ?? ownerId,
      configurable: asBoolean(entry.configurable, true),
      enabled: asBoolean(entry.enabled, true),
      type: asString(entry.type, null) ?? undefined,
      ...(Object.keys(paramsRaw).length > 0 || eqBands.length > 0
        ? { params: { ...paramsRaw, ...(eqBands.length > 0 ? { eqBands } : {}) } }
        : {}),
      ...(eqBands.length > 0 ? { equalizerBands: eqBands } : {}),
      data: asString(entry.data, null) ?? undefined,
    } as AudioDspChainEntry;
  });
  const available = asArray(dspRaw.available).map((item, index) => {
    const entry = asRecord(item);
    const ownerId = asString(entry.ownerId, asString(entry.owner, `dsp-${index}`)) ?? `dsp-${index}`;
    return {
      ...entry,
      ownerId,
      name: asString(entry.name, ownerId) ?? ownerId,
      configurable: asBoolean(entry.configurable, true),
      type: asString(entry.type, null) ?? undefined,
    } as AudioDspAvailableEntry;
  });
  const presets = asArray(dspRaw.presets).map((item, index) => {
    const preset = asRecord(item);
    const presetIndex = asNumber(preset.index, index);
    return {
      ...preset,
      index: presetIndex,
      name: asString(preset.name, `Preset ${presetIndex + 1}`) ?? `Preset ${presetIndex + 1}`,
      selected: asBoolean(preset.selected, selectedPreset === presetIndex),
    } as AudioDspPreset;
  });
  const dsp: AudioDspSettings = {
    ...dspRaw,
    chain,
    available,
    presets,
    selectedPreset,
  };
  const replayRaw = asRecord(root.replayGain);
  const replayConstraintsRaw = asRecord(replayRaw.constraints);
  const preampWithoutRgDbConstraint = replayGainRangeConstraint(replayConstraintsRaw.preampWithoutRgDb);
  const preampWithRgDbConstraint = replayGainRangeConstraint(replayConstraintsRaw.preampWithRgDb);
  const replayGain: AudioReplayGainSettings = {
    ...replayRaw,
    sourceMode: replayGainSource(replayRaw.sourceMode),
    processingMode: replayGainProcessing(replayRaw.processingMode),
    preampWithoutRgDb: asNumber(replayRaw.preampWithoutRgDb, asNumber(replayRaw.preampWithoutRg, 0)),
    preampWithRgDb: asNumber(replayRaw.preampWithRgDb, asNumber(replayRaw.preampWithRg, 0)),
    preampWithoutRg: asNumber(replayRaw.preampWithoutRg, asNumber(replayRaw.preampWithoutRgDb, 0)),
    preampWithRg: asNumber(replayRaw.preampWithRg, asNumber(replayRaw.preampWithRgDb, 0)),
    ...(preampWithoutRgDbConstraint || preampWithRgDbConstraint
      ? {
          constraints: {
            ...(preampWithoutRgDbConstraint ? { preampWithoutRgDb: preampWithoutRgDbConstraint } : {}),
            ...(preampWithRgDbConstraint ? { preampWithRgDb: preampWithRgDbConstraint } : {}),
          },
        }
      : { constraints: undefined }),
  };
  const playbackRaw = asRecord(root.playback ?? root.playbackOrder);
  const orders = asArray(playbackRaw.orders ?? playbackRaw.modes).map((item, index) => {
    const order = asRecord(item);
    const id = asString(order.id, asString(order.guid, String(asNumber(order.index, index)))) ?? String(index);
    return {
      ...order,
      id,
      name: asString(order.name, `Order ${index + 1}`) ?? `Order ${index + 1}`,
    } as AudioPlaybackOrder;
  });
  const activeRaw = playbackRaw.activeOrderId ?? playbackRaw.activeGuid ?? playbackRaw.active;
  const activeOrderId =
    typeof activeRaw === "number"
      ? orders[activeRaw]?.id ?? null
      : asString(activeRaw, orders[0]?.id ?? null);
  const playback: AudioPlaybackSettings = {
    ...playbackRaw,
    orders,
    activeOrderId,
    entries: normalizeAdvancedSettings(playbackRaw.entries, "playback"),
    active: typeof playbackRaw.active === "number" ? playbackRaw.active : null,
    activeName: asString(playbackRaw.activeName, null),
    activeGuid: asString(playbackRaw.activeGuid, null),
  };
  const decodingRaw = asRecord(root.decoding);
  return {
    ...root,
    schemaVersion: asNumber(root.schemaVersion, 1),
    revision: asNumber(root.revision, 0),
    capabilities,
    groupAccess: normalizeGroupAccess(root.groupAccess, capabilities),
    output,
    dsp,
    replayGain,
    playback,
    buffering: normalizeEntryGroup(root.buffering, "buffering"),
    decoding: {
      ...decodingRaw,
      entries: normalizeAdvancedSettings(decodingRaw.entries, "decoding"),
      decoders: normalizeDecoders(decodingRaw.decoders),
    },
    network: normalizeNetworkSettings(root.network),
    advanced: normalizeEntryGroup(root.advanced, "advanced"),
    components: normalizeComponents(root.components),
    nativePreferences: normalizeNativePreferences(root.nativePreferences),
  };
}

/** Normalize canonical apply envelopes while accepting legacy Bridges that return a bare snapshot. */
export function normalizeAudioSettingsApplyResult(
  value: unknown,
  requestedGroups: readonly AudioSettingsWritableGroup[] = [],
): AudioSettingsApplyResult {
  const root = asRecord(value);
  const hasEnvelope = Boolean(root.settings && typeof root.settings === "object" && !Array.isArray(root.settings));
  const settings = normalizeAudioSettingsSnapshot(hasEnvelope ? root.settings : value);
  const appliedGroups = ("appliedGroups" in root ? asArray(root.appliedGroups) : requestedGroups).filter(
    (group): group is AudioSettingsWritableGroup =>
      typeof group === "string" && AUDIO_SETTINGS_WRITABLE_GROUPS.includes(group as AudioSettingsWritableGroup),
  );
  return {
    settings,
    appliedGroups: [...new Set(appliedGroups)],
    restartRequired: hasEnvelope ? normalizeRestartRequirement(root.restartRequired) : "none",
  };
}

/** Serialize the UI-facing draft for the normalized Rust/Bridge settings payload. */
export function toAudioSettingsWire(draft: Partial<AudioSettingsDraft>): JsonRecord {
  const payload = JSON.parse(JSON.stringify(draft)) as JsonRecord;
  const dsp = payload.dsp;
  if (dsp && typeof dsp === "object" && !Array.isArray(dsp)) {
    const loadPreset = (dsp as JsonRecord).loadPreset;
    const chain = (dsp as JsonRecord).chain;
    if (Array.isArray(chain)) {
      (dsp as JsonRecord).chain = chain.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const entry = item as JsonRecord;
        const marker = entry.instanceId
          ? { existing: entry.instanceId }
          : { default: entry.ownerId };
        return {
          ...marker,
          ownerId: entry.ownerId,
          enabled: entry.enabled !== false,
          ...(entry.params && typeof entry.params === "object" && !Array.isArray(entry.params)
            ? { params: entry.params }
            : {}),
          ...(Array.isArray(entry.equalizerBands) ? { equalizerBands: entry.equalizerBands } : {}),
        };
      });
    }
    if (typeof loadPreset === "number" && Number.isInteger(loadPreset) && loadPreset >= 0) {
      (dsp as JsonRecord).selectedPreset = loadPreset;
      delete (dsp as JsonRecord).chain;
    }
    delete (dsp as JsonRecord).loadPreset;
  }
  const decoding = payload.decoding;
  if (decoding && typeof decoding === "object" && !Array.isArray(decoding)) {
    delete (decoding as JsonRecord).decoders;
  }
  const network = payload.network;
  if (network && typeof network === "object" && !Array.isArray(network)) {
    const networkRecord = network as JsonRecord;
    const proxy = asRecord(networkRecord.proxy);
    const radioSongTitles = asRecord(networkRecord.radioSongTitles);
    if (proxy.supported === true &&
        (proxy.mode === "none" || proxy.mode === "system" || proxy.mode === "manual")) {
      networkRecord.proxy = { mode: proxy.mode };
    } else {
      delete networkRecord.proxy;
    }
    if (radioSongTitles.supported === true && typeof radioSongTitles.enabled === "boolean") {
      networkRecord.radioSongTitles = { enabled: radioSongTitles.enabled };
    } else {
      delete networkRecord.radioSongTitles;
    }
  }
  return payload;
}

let browserAudioSettingsState = cloneAudioSettings(browserAudioSettings);

const browserCanWriteAudioGroup = (
  snapshot: AudioSettingsSnapshot,
  group: AudioSettingsWritableGroup,
): boolean =>
  snapshot.capabilities.includes("audio.settings.write") &&
  snapshot.capabilities.includes(audioCapabilityForSettingsGroup(group)) &&
  snapshot.groupAccess[group]?.write === true;

const restartRank: Record<AudioSettingsRestartRequirement, number> = {
  none: 0,
  playback: 1,
  backend: 2,
};

const maxRestartRequirement = (
  values: readonly AudioSettingsRestartRequirement[],
): AudioSettingsRestartRequirement =>
  values.reduce<AudioSettingsRestartRequirement>(
    (highest, value) => restartRank[value] > restartRank[highest] ? value : highest,
    "none",
  );

const browserRestartForGroup = (
  group: AudioSettingsWritableGroup,
  draft: Partial<AudioSettingsDraft>,
): AudioSettingsRestartRequirement => {
  if (group === "network") return "backend";
  if (group === "output" || group === "dsp" || group === "buffering" || group === "decoding") {
    return "playback";
  }
  if (group === "playback") {
    return maxRestartRequirement((draft.playback?.entries ?? []).map((entry) => entry.restartRequired));
  }
  if (group === "advanced") {
    return maxRestartRequirement((draft.advanced?.entries ?? []).map((entry) => entry.restartRequired));
  }
  return "none";
};

export function getBrowserAudioSettings(): AudioSettingsSnapshot {
  return cloneAudioSettings(browserAudioSettingsState);
}

export function resetBrowserAudioSettings(): void {
  browserAudioSettingsState = cloneAudioSettings(browserAudioSettings);
}

function normalizeAudioEvent(payload: AudioSettingsSnapshot | AudioSettingsEvent): AudioSettingsSnapshot | null {
  if (payload && typeof payload === "object" && "revision" in payload && "output" in payload) {
    return normalizeAudioSettingsSnapshot(payload);
  }
  if (payload && typeof payload === "object") {
    const event = payload as AudioSettingsEvent;
    if (event.snapshot) return normalizeAudioSettingsSnapshot(event.snapshot);
    if (event.settings) return normalizeAudioSettingsSnapshot(event.settings);
  }
  return null;
}

function makeStateConflictError(expectedRevision: number, actualRevision: number): BackendErrorShape {
  return {
    code: STATE_CONFLICT,
    message: `音频设置已被其他窗口修改（当前版本 ${actualRevision}，提交版本 ${expectedRevision}）。`,
    details: {
      expectedRevision,
      actualRevision,
      snapshot: getBrowserAudioSettings(),
    },
  };
}

const isTauri = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as unknown as object);

export const isTauriBackend = isTauri;

export function describeBackendError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const payload = error as { code?: unknown; message?: unknown };
    const message = typeof payload.message === "string" ? payload.message : "";
    const code = typeof payload.code === "string" ? payload.code : "";
    if (message && code) return `${message}（${code}）`;
    if (message) return message;
    try {
      return JSON.stringify(error);
    } catch {
      return "未知后端错误";
    }
  }
  return String(error);
}

async function call<T>(
  command: string,
  args?: Record<string, unknown>,
  fallback?: () => T | Promise<T>,
) {
  if (isTauri()) return invoke<T>(command, args);
  if (!fallback) throw new Error(`${command} 在浏览器预览中不可用`);
  await new Promise((resolve) => globalThis.setTimeout(resolve, 40));
  return fallback();
}

async function callCompat<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  browserFallback: () => T | Promise<T>,
  tauriFallback?: () => Promise<T>,
): Promise<T> {
  if (!isTauri()) return call(command, args, browserFallback);
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    // Compatibility fallbacks are only for an older Rust binary that truly
    // does not expose the command. Falling back after an operational error
    // (queue conflict, timeout, Bridge offline) can run a second destructive
    // playback command against already-changing state.
    if (!tauriFallback || !isUnknownTauriCommand(error, command)) throw error;
    return tauriFallback();
  }
}

function isUnknownTauriCommand(error: unknown, command: string): boolean {
  const message = describeBackendError(error).toLocaleLowerCase();
  const normalizedCommand = command.toLocaleLowerCase();
  if (!message.includes(normalizedCommand)) return false;
  return message.includes("unknown command")
    || message.includes("command not found")
    || /command\s+[`'\"]?[^\s`'\"]+[`'\"]?\s+not found/.test(message);
}

type BrowserTrack = (typeof tracks)[number];

const browserTrackCredits = new Map<string, ArtistCredit>(
  tracks.map((track) => [track.id, parseArtistCredit(track.artist)]),
);

const browserAlbumGroups = (() => {
  const byAlbum = new Map<string, BrowserTrack[]>();
  for (const track of tracks) {
    const key = track.album.normalize("NFKC").trim().toLocaleLowerCase();
    byAlbum.set(key, [...(byAlbum.get(key) ?? []), track]);
  }
  return [...byAlbum.entries()].map(([albumKey, items]) => {
    const ordered = [...items].sort((left, right) =>
      left.album.localeCompare(right.album, undefined, { sensitivity: "base" }) ||
      left.id.localeCompare(right.id),
    );
    const credits = ordered.map((track) => browserTrackCredits.get(track.id) ?? parseArtistCredit(track.artist));
    const fingerprint = albumContributorFingerprint(credits);
    const id = `album:${albumKey}:${fingerprint}`;
    return {
      id,
      title: ordered[0].album,
      artist: albumArtistLabel(credits),
      items: ordered,
      artworkTrackIds: ordered.map((track) => track.id),
    };
  });
})();

const browserAlbumById = new Map(browserAlbumGroups.map((album) => [album.id, album]));
const browserAlbumByTrackId = new Map<string, (typeof browserAlbumGroups)[number]>();
for (const album of browserAlbumGroups) {
  for (const track of album.items) browserAlbumByTrackId.set(track.id, album);
}

const toBackendTrack = (track: BrowserTrack): BackendTrack => {
  const album = browserAlbumByTrackId.get(track.id);
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    artistCredit: browserTrackCredits.get(track.id) ?? parseArtistCredit(track.artist),
    album: track.album,
    albumId: album?.id,
    albumArtworkTrackIds: album?.artworkTrackIds,
    durationMs: track.seconds * 1_000,
    artworkUrl: null,
    trackNumber: track.trackNumber ?? null,
    discNumber: track.discNumber ?? null,
    year: track.year,
    genre: track.genre,
    favorite: track.liked,
  };
};

const makeBrowserSpectrum = (bandCount: number, fftSize: number): AudioSpectrumSnapshot => {
  const time = (globalThis.performance?.now() ?? Date.now()) / 1_000;
  const bands = Array.from({ length: bandCount }, (_, index) => {
    const position = bandCount <= 1 ? 0 : index / (bandCount - 1);
    const envelope = 0.18 + 0.82 * Math.exp(-Math.pow((position - 0.38) / 0.43, 2));
    const detail = 0.48
      + 0.22 * Math.sin(time * 4.1 + index * 0.73)
      + 0.17 * Math.sin(time * 2.3 + index * 1.87)
      + 0.1 * Math.sin(time * 7.4 + index * 0.29)
      + 0.13 * Math.sin(time * 5.6 + index * 3.83);
    const pulse = 0.78 + 0.22 * Math.sin(time * 1.65 + position * 4.2);
    return Math.max(0, Math.min(1, envelope * pulse * Math.max(0.08, detail)));
  });
  return { available: true, bands, sampleRate: 48_000, fftSize };
};

const browserAlbums = browserAlbumGroups.map((album): BackendAlbum => ({
  id: album.id,
  title: album.title,
  artist: album.artist,
  year: Math.max(...album.items.map((track) => track.year)),
  trackCount: album.items.length,
  durationMs: album.items.reduce((sum, track) => sum + track.seconds * 1_000, 0),
  artworkUrl: null,
  artworkTrackId: album.artworkTrackIds[0] ?? null,
  artworkTrackIds: album.artworkTrackIds,
}));

const browserArtists = (() => {
  const groups = new Map<string, { name: string; items: BrowserTrack[] }>();
  for (const track of tracks) {
    const credit = browserTrackCredits.get(track.id) ?? parseArtistCredit(track.artist);
    for (const contributor of credit.contributors) {
      const group = groups.get(contributor.artistId) ?? { name: contributor.displayName, items: [] };
      group.items.push(track);
      groups.set(contributor.artistId, group);
    }
  }
  return [...groups.entries()].map(([artistId, group]): BackendArtist => ({
    id: artistId,
    name: group.name,
    trackCount: group.items.length,
    albumCount: new Set(group.items.map((track) => browserAlbumByTrackId.get(track.id)?.id ?? track.album)).size,
    durationMs: group.items.reduce((sum, track) => sum + track.seconds * 1_000, 0),
    artworkUrl: null,
    artworkTrackId: group.items[0]?.id ?? null,
  }));
})();

let browserQueue = tracks.slice(0, 8).map(toBackendTrack);
let browserQueueRevision = 1;
let browserAutoplaySimilar = true;
const browserTrackById = new Map(tracks.map((track) => [track.id, track]));
type BrowserPlaybackResume = PlaybackResumeRecord & {
  contextId: string;
  source: PlaybackSource | null;
  contextSource: PlaybackSource | null;
};
const browserPlaybackResume = new Map<string, BrowserPlaybackResume>();
let browserPlaybackResumeSuppressed = false;
let browserActivePlaybackContextId: string | null = null;
const browserSuppressedPlaybackContexts = new Set<string>();
let browserPlaybackResumeClock = 0;
const browserListeningDaily = new Map<string, ListeningDailyRecord>();
const browserPlaylistItems = new Map<string, BackendTrack[]>(
  playlists.map((playlist, index) => [playlist.id, tracks.slice(index * 8, index * 8 + Math.min(playlist.count, 40)).map(toBackendTrack)]),
);
let browserPlaylists: PlaylistSummary[] = playlists.map((playlist) => ({
  id: playlist.id,
  name: playlist.name,
  description: playlist.subtitle,
  trackCount: browserPlaylistItems.get(playlist.id)?.length ?? playlist.count,
  durationMs: (browserPlaylistItems.get(playlist.id) ?? []).reduce((sum, track) => sum + track.durationMs, 0),
  artworkUrls: [],
  playCount: 0,
  updatedAt: new Date(0).toISOString(),
}));
let browserPlaybackLastSession: PlaybackLastSession | null = null;

const browserRecordPlaybackProgress = (record: PlaybackProgressRecord) => {
  const track = browserTrackById.get(record.trackId);
  if (!track) throw new Error("Track not found");
  const playedAt = record.playedAt ?? new Date().toISOString();
  const durationMs = Math.max(0, record.durationMs || track.seconds * 1_000);
  const positionMs = Math.max(0, Math.min(record.positionMs, durationMs));
  const completed = record.completed ?? isCompletedPlayback(positionMs, durationMs);
  const resumeRecord: PlaybackResumeRecord = {
    trackId: record.trackId,
    positionMs,
    durationMs,
    updatedAt: playedAt,
    completed,
  };
  const canonicalSource: PlaybackSource | null = browserQueue.length > 0
    ? { type: "explicit", trackIds: browserQueue.map((item) => item.id) }
    : record.source ?? browserPlaybackLastSession?.source ?? null;
  // Mirror Tauri: when the record carries its identity source, resolve the
  // owner of this executable queue and let the active-context marker converge
  // (a stale marker would otherwise merge this session into a foreign row).
  let sessionContextId = browserActivePlaybackContextId;
  if (record.source) {
    const canonicalIds = canonicalSource?.type === "explicit" ? canonicalSource.trackIds : null;
    const existing = canonicalIds
      ? [...browserPlaybackResume.values()].find((entry) =>
          entry.source?.type === "explicit"
          && entry.source.trackIds.length === canonicalIds.length
          && entry.source.trackIds.every((id, index) => id === canonicalIds[index]))
      : undefined;
    const resolved = existing?.contextId ?? JSON.stringify(record.source);
    browserActivePlaybackContextId = resolved;
    sessionContextId = resolved;
  }
  browserPlaybackLastSession = {
    ...resumeRecord,
    contextId: sessionContextId,
    source: canonicalSource,
    track: toBackendTrack(track),
  };

  const listenedMs = Math.max(0, Math.round(record.listenedMs ?? 0));
  if (listenedMs > 0) {
    const localDay = localDayKey(new Date(playedAt));
    const key = `${record.trackId}:${localDay}`;
    const current = browserListeningDaily.get(key);
    browserListeningDaily.set(key, {
      trackId: record.trackId,
      localDay,
      listenedMs: (current?.listenedMs ?? 0) + listenedMs,
      qualifyingPlays: (current?.qualifyingPlays ?? 0) + (listenedMs >= qualifyingPlayThresholdMs(durationMs) ? 1 : 0),
      lastPlayedAt: current && current.lastPlayedAt > playedAt ? current.lastPlayedAt : playedAt,
    });
  }
  return resumeRecord;
};

const browserTracksForSource = (source: PlaybackSource): BackendTrack[] => {
  if (source.type === "playlist") return [...(browserPlaylistItems.get(source.playlistId) ?? [])];
  if (source.type === "explicit") {
    return source.trackIds.flatMap((id) => {
      const track = browserTrackById.get(id);
      return track ? [toBackendTrack(track)] : [];
    });
  }
  let items = tracks;
  if (source.type === "album") {
    items = browserAlbumById.get(source.albumId)?.items ?? [];
  } else if (source.type === "artist") {
    items = items.filter((track) =>
      (browserTrackCredits.get(track.id) ?? parseArtistCredit(track.artist)).contributors.some((contributor) =>
        contributor.artistId === source.artistId,
      ),
    );
  } else if (source.type === "search" || source.type === "library") {
    const query = (source.type === "search" ? source.query : source.query)?.trim().toLocaleLowerCase();
    if (query) items = items.filter((track) => browserTrackHaystack(track).includes(query));
    if (source.type === "library" && source.view === "favorites") items = items.filter((track) => track.liked);
  }
  return items.map(toBackendTrack);
};

const browserReplacePlaybackResumeContext = (
  source: PlaybackSource,
  startTrackId?: string,
  requestedContextId?: string,
) => {
  const sourceTracks = browserTracksForSource(source);
  if (sourceTracks.length === 0) throw new Error("the playback source is empty");
  const startTrack = startTrackId
    ? sourceTracks.find((track) => track.id === startTrackId)
    : sourceTracks[0];
  if (!startTrack) throw new Error("startTrackId is not in the playback source");

  const executableSource = {
    type: "explicit" as const,
    trackIds: sourceTracks.map((item) => item.id),
  };
  // Prefer an explicit resume identity when provided; otherwise reuse any row
  // that already owns this executable track sequence.
  let contextId = requestedContextId ?? JSON.stringify(source);
  if (!requestedContextId) {
    const existing = [...browserPlaybackResume.values()].find((record) =>
      record.source?.type === "explicit"
      && record.source.trackIds.length > 1
      && record.source.trackIds.length === executableSource.trackIds.length
      && record.source.trackIds.every((id, index) => id === executableSource.trackIds[index]));
    if (existing) contextId = existing.contextId;
  }
  const outgoingContextId = browserActivePlaybackContextId;
  const outgoing = outgoingContextId ? browserPlaybackResume.get(outgoingContextId) : undefined;
  if (
    outgoingContextId &&
    outgoing &&
    !browserPlaybackResumeSuppressed &&
    !browserSuppressedPlaybackContexts.has(outgoingContextId)
  ) {
    const lastSession = browserPlaybackLastSession?.contextId === outgoingContextId
      ? browserPlaybackLastSession
      : null;
    browserPlaybackResume.set(outgoingContextId, {
      ...outgoing,
      trackId: lastSession?.trackId ?? outgoing.trackId,
      positionMs: lastSession?.positionMs ?? outgoing.positionMs,
      durationMs: lastSession?.durationMs ?? outgoing.durationMs,
      updatedAt: new Date(Date.now() + (++browserPlaybackResumeClock)).toISOString(),
      source: browserQueue.length > 0
        ? { type: "explicit", trackIds: browserQueue.map((item) => item.id) }
        : outgoing.source,
    });
  }
  browserPlaybackResumeSuppressed = false;
  browserSuppressedPlaybackContexts.clear();
  browserActivePlaybackContextId = contextId;
  browserPlaybackResume.set(contextId, {
    contextId,
    trackId: startTrack.id,
    positionMs: 0,
    durationMs: startTrack.durationMs,
    updatedAt: new Date(Date.now() + (++browserPlaybackResumeClock)).toISOString(),
    completed: false,
    source: executableSource,
    contextSource: source,
  });
  // Collapse other identities that stored the same executable queue.
  for (const record of [...browserPlaybackResume.values()]) {
    if (record.contextId === contextId) continue;
    if (
      record.source?.type === "explicit"
      && record.source.trackIds.length === executableSource.trackIds.length
      && record.source.trackIds.every((id, index) => id === executableSource.trackIds[index])
    ) {
      browserPlaybackResume.delete(record.contextId);
    }
  }
  // Keep a wider storage window than the display limit (5) so eligibility
  // filtering can still fill five visible multi-track contexts.
  [...browserPlaybackResume.values()]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(16)
    .forEach((record) => browserPlaybackResume.delete(record.contextId));
  browserQueue = sourceTracks;
  browserQueueRevision += 1;
};

const browserTrackHaystack = (track: BrowserTrack) => {
  const credit = browserTrackCredits.get(track.id) ?? parseArtistCredit(track.artist);
  return `${track.title} ${track.artist} ${credit.contributors.map((item) => item.displayName).join(" ")} ${track.album} ${track.genre}`
    .toLocaleLowerCase();
};

const browserLibraryTracks = (query: { view?: string; query?: string; sort?: LibrarySort }) => {
  const normalized = query.query?.trim().toLocaleLowerCase();
  let items = tracks.filter((track) => query.view !== "favorites" || track.liked);
  if (normalized) {
    items = items.filter((track) => browserTrackHaystack(track).includes(normalized));
  }
  const sort = typeof query.sort === "string" ? query.sort : undefined;
  if (sort === "recent:desc" || (!sort && (query.view === "recent" || query.view === "recently_added"))) {
    return [...items];
  }
  const compareText = (left: string, right: string) => left.localeCompare(right, undefined, { sensitivity: "base" });
  return [...items].sort((left, right) => {
    if (sort === "title:asc") return compareText(left.title, right.title) || compareText(left.artist, right.artist) || left.id.localeCompare(right.id);
    if (sort === "album:asc") return compareText(left.album, right.album) || compareText(left.title, right.title) || left.id.localeCompare(right.id);
    if (sort === "year:desc") return right.year - left.year || compareText(left.album, right.album) || left.id.localeCompare(right.id);
    return compareText(left.artist, right.artist) || compareText(left.album, right.album) || left.id.localeCompare(right.id);
  });
};

const pageOf = <T,>(items: T[], offset = 0, limit = 100): Page<T> => ({
  items: items.slice(offset, offset + limit),
  total: items.length,
  offset,
  limit,
});

const normalizeSummary = (value: Partial<LibrarySummary> | AppBootstrap["library"]): LibrarySummary => ({
  trackCount: value.trackCount ?? 0,
  albumCount: value.albumCount ?? 0,
  artistCount: value.artistCount ?? 0,
  playlistCount: value.playlistCount ?? 0,
  totalDurationMs: value.totalDurationMs ?? 0,
  playlistItemCount: "playlistItemCount" in value ? value.playlistItemCount ?? 0 : 0,
  playlistDurationMs: "playlistDurationMs" in value ? value.playlistDurationMs ?? 0 : 0,
  favoriteCount: "favoriteCount" in value ? value.favoriteCount ?? 0 : 0,
  favoriteArtworkUrl: "favoriteArtworkUrl" in value ? value.favoriteArtworkUrl ?? null : null,
  favoriteArtworkTrackId: "favoriteArtworkTrackId" in value ? value.favoriteArtworkTrackId ?? null : null,
  favoritePlayCount: "favoritePlayCount" in value ? value.favoritePlayCount ?? 0 : 0,
});

export const backend = {
  getAppBootstrap: () =>
    call<AppBootstrap>("get_app_bootstrap", undefined, () => ({
      app: {
        name: "Phoobarium",
        version: "0.1.0",
        platform: "browser",
        arch: "preview",
        dataDir: "",
        sessionFile: "",
      },
      player: {
        status: "playing",
        track: toBackendTrack(tracks[0]),
        positionMs: tracks[0].seconds * 370,
        durationMs: tracks[0].seconds * 1_000,
        volume: 0.72,
        muted: false,
        shuffle: false,
        repeatMode: "all",
        mock: true,
      },
      bridge: browserBridge,
      backend: browserBackend,
      library: {
        trackCount: tracks.length,
        albumCount: browserAlbums.length,
        artistCount: browserArtists.length,
        playlistCount: playlists.length,
        totalDurationMs: tracks.reduce((total, track) => total + track.seconds * 1_000, 0),
      },
      libraryRoots: [browserRoot],
      homeSections: [],
      palettes: [],
      configuredFoobarPath: "C:\\Program Files\\foobar2000\\foobar2000.exe",
    })),

  getBridgeStatus: () => call<BridgeStatus>("get_bridge_status", undefined, () => browserBridge),

  /** Read one normalized FFT frame from foobar's visualisation stream. */
  audioGetSpectrum: (bands = 48, fftSize = 1024) => {
    const bandCount = Math.max(16, Math.min(96, Math.round(bands)));
    const normalizedFftSize = [256, 512, 1024, 2048, 4096].includes(fftSize) ? fftSize : 1024;
    return call<AudioSpectrumSnapshot>(
      "audio_get_spectrum",
      { bands: bandCount, fftSize: normalizedFftSize },
      () => makeBrowserSpectrum(bandCount, normalizedFftSize),
    );
  },

  /** Fetch the authoritative, revisioned audio settings snapshot. */
  audioGetSettings: () =>
    call<unknown>("audio_get_settings", undefined, () => getBrowserAudioSettings()).then(
      normalizeAudioSettingsSnapshot,
    ),

  /**
   * Apply a draft against an expected revision. Both the request-object form
   * and `(draft, revision)` are accepted so older preview pages can migrate
   * without changing their local state shape.
   */
  audioApplySettings: (
    request: AudioSettingsApplyRequest | AudioSettingsApplySettingsRequest | AudioSettingsDraft,
    expectedRevision?: number,
  ) => {
    const isRequest = (
      value: AudioSettingsApplyRequest | AudioSettingsApplySettingsRequest | AudioSettingsDraft,
    ): value is AudioSettingsApplyRequest | AudioSettingsApplySettingsRequest =>
      typeof value === "object" &&
      value !== null &&
      "revision" in value &&
      typeof (value as AudioSettingsApplyRequest).revision === "number" &&
      (("draft" in value && value.draft && typeof value.draft === "object") ||
        ("settings" in value && value.settings && typeof value.settings === "object"));
    const normalized: AudioSettingsApplyRequest =
      isRequest(request)
        ? {
            revision: request.revision,
            draft: "draft" in request ? request.draft : request.settings,
          }
        : {
            revision: expectedRevision ?? browserAudioSettingsState.revision,
      draft: request,
          };
    const requestedGroups = Object.keys(normalized.draft).filter(
      (group): group is AudioSettingsWritableGroup =>
        AUDIO_SETTINGS_WRITABLE_GROUPS.includes(group as AudioSettingsWritableGroup) &&
        normalized.draft[group as keyof AudioSettingsDraft] !== undefined,
    );
    return call<unknown>(
      "audio_apply_settings",
      { revision: normalized.revision, settings: toAudioSettingsWire(normalized.draft) },
      () => {
        const current = browserAudioSettingsState;
        if (normalized.revision !== current.revision) {
          throw makeStateConflictError(normalized.revision, current.revision);
        }
        const deniedGroup = requestedGroups.find((group) => !browserCanWriteAudioGroup(current, group));
        if (deniedGroup) {
          throw {
            code: "UNSUPPORTED",
            message: current.groupAccess[deniedGroup]?.reason ?? `当前 Bridge 不允许写入 ${deniedGroup} 设置。`,
          } satisfies BackendErrorShape;
        }
        const settingsPatch = Object.fromEntries(
          requestedGroups.map((group) => [group, cloneJson((normalized.draft as AudioSettingsDraft)[group])]),
        ) as Partial<AudioSettingsDraft>;
        browserAudioSettingsState = {
          ...cloneAudioSettings({
            ...current,
            ...settingsPatch,
            revision: current.revision,
          }),
          revision: current.revision + 1,
          schemaVersion: current.schemaVersion,
          capabilities: [...current.capabilities],
          groupAccess: cloneJson(current.groupAccess),
          components: cloneJson(current.components),
        };
        return {
          settings: getBrowserAudioSettings(),
          appliedGroups: requestedGroups,
          restartRequired: maxRestartRequirement(
            requestedGroups.map((group) => browserRestartForGroup(group, normalized.draft)),
          ),
        } satisfies AudioSettingsApplyResult;
      },
    ).then((result) => normalizeAudioSettingsApplyResult(result, requestedGroups));
  },

  /** Open foobar's native preferences for component-owned options. */
  audioOpenNativePreferences: (page?: NativePreferencesPage, pageGuid?: string) =>
    call<AudioNativePreferencesResult>(
      "audio_open_native_preferences",
      page || pageGuid ? { page, pageGuid } : undefined,
      () => ({
        opened: true,
        fallback: true,
        message: "浏览器预览无法打开原生设置。",
      }),
    ),

  /** Subscribe to authoritative settings changes emitted by Tauri. */
  onAudioSettings: (callback: (snapshot: AudioSettingsSnapshot) => void) => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<AudioSettingsSnapshot | AudioSettingsEvent>("audio-settings", (event) => {
      const snapshot = normalizeAudioEvent(event.payload);
      if (snapshot) callback(snapshot);
    });
  },

  // Alias kept for pages that name the event after its source rather than the
  // settings resource itself.
  onAudioSettingsChanged: (callback: (snapshot: AudioSettingsSnapshot) => void) => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<AudioSettingsSnapshot | AudioSettingsEvent>("audio-settings", (event) => {
      const snapshot = normalizeAudioEvent(event.payload);
      if (snapshot) callback(snapshot);
    });
  },

  backendGetStatus: () =>
    call<BackendStatus>("backend_get_status", undefined, () => browserBackend),

  backendGetDiagnostics: () =>
    call<BackendDiagnostics>("backend_get_diagnostics", undefined, () => browserDiagnostics),

  diagnosticsOpenDirectory: (kind: "data" | "logs") =>
    call<void>("diagnostics_open_directory", { kind }, () => undefined),

  cacheGetStatus: () =>
    call<CacheDiagnostics>("cache_get_status", undefined, () => browserCacheDiagnostics),

  cacheClearArtwork: () =>
    call<CacheOperationResult>("cache_clear_artwork", undefined, () => ({
      removedFiles: 0,
      removedBytes: 0,
      snapshot: browserCacheDiagnostics,
    })),

  cacheRetryMissing: () =>
    call<CacheOperationResult>("cache_retry_missing", undefined, () => ({
      removedFiles: browserCacheDiagnostics.missingMarkers,
      removedBytes: 0,
      snapshot: { ...browserCacheDiagnostics, missingMarkers: 0 },
    })),

  equalizerListPresets: () =>
    call<EqualizerPreset[]>("equalizer_list_presets", undefined, () => []),

  equalizerImportFoobakaPresets: () =>
    call<EqualizerImportReport>("equalizer_import_foobaka_presets", undefined, () => ({
      presets: [],
      importedCount: 0,
      unchangedCount: 0,
      targetUpdated: false,
    })),

  backendInstall: (confirmed: boolean) =>
    call<{
      state: BackendLifecycle;
      installerVersion: string;
      installerVerified: boolean;
      installerPath: string;
      requiresUserAction: boolean;
      message: string;
    }>("backend_install", { confirmed }, () => ({
      state: "stopped",
      installerVersion: "2.25.10",
      installerVerified: true,
      installerPath: "browser-preview",
      requiresUserAction: false,
      message: "浏览器预览后端已准备。",
    })),

  backendRestart: () =>
    call<BackendStatus>("backend_restart", undefined, () => browserBackend),

  backendOpenSettings: () =>
    call<BackendStatus>("backend_open_settings", undefined, () => browserBackend),

  backendRepair: () =>
    call("backend_repair", undefined, () => ({
      repaired: true,
      bridgeInstalled: true,
      restarted: true,
      status: browserBackend,
    })),

  onPlayerState: (callback: (snapshot: PlayerSnapshot) => void) => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<PlayerSnapshot>("player-state", (event) => callback(event.payload));
  },

  /** Pull canonical Bridge state after a renderer mount or resume. */
  playerGetState: () =>
    call<PlayerSnapshot>("player_get_state", undefined, async () => (await backend.getAppBootstrap()).player),

  onQueueChanged: (callback: (snapshot: QueuePage) => void) => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<QueuePage>("queue-changed", (event) => callback(event.payload));
  },

  onLibraryChanged: (callback: (summary: LibrarySummary) => void) => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<LibrarySummary>("library-changed", (event) => callback(normalizeSummary(event.payload)));
  },

  discoverFoobar: () =>
    call<{
      configuredPath: string | null;
      recommendedPath: string | null;
      candidates: Array<{ path: string; source: string; exists: boolean }>;
    }>("discover_foobar", undefined, () => ({
      configuredPath: "C:\\Program Files\\foobar2000\\foobar2000.exe",
      recommendedPath: "C:\\Program Files\\foobar2000\\foobar2000.exe",
      candidates: [],
    })),

  configureFoobarPath: (path: string) =>
    call("configure_foobar_path", { path }, () => ({
      configuredPath: path,
      recommendedPath: path,
      candidates: [],
    })),

  showNativeUi: () => call("show_native_ui", undefined, () => undefined),

  hideNativeUi: () => call("hide_native_ui", undefined, () => undefined),

  installBridgeComponent: (confirmed: boolean) =>
    call<{ installed: boolean; destination: string; backup: string | null; restartRequired: boolean }>(
      "install_bridge_component",
      { confirmed },
      () => ({
        installed: true,
        destination: "browser-preview",
        backup: null,
        restartRequired: true,
      }),
    ),

  ledgerAnnotate: (annotation: LedgerAnnotation) =>
    call<void>("ledger_annotate", { annotation }, () => undefined),

  playerCommand: async (command: PlayerCommand) => {
    if (command.type === "seek" && (command.intent || command.surface)) {
      await call<void>(
        "ledger_annotate",
        {
          annotation: {
            kind: "seek",
            intent: command.intent,
            surface: command.surface,
            positionMs: command.position,
          },
        },
        () => undefined,
      );
    }
    const wireCommand =
      command.type === "playTrack"
        ? {
            type: "play",
            value: {
              trackId: command.trackId,
              queueTrackIds: command.queueTrackIds,
            },
          }
        : command.type === "seek"
          ? { type: "seek", value: { positionMs: command.position } }
          : command.type === "volume"
            ? { type: "volume", value: { volume: command.value } }
            : { type: command.type };
    return call("player_command", { command: wireCommand }, () => undefined);
  },

  libraryGetSummary: () =>
    callCompat<LibrarySummary>(
      "library_get_summary",
      undefined,
      () => normalizeSummary({
        trackCount: tracks.length,
        albumCount: browserAlbums.length,
        artistCount: browserArtists.length,
        playlistCount: browserPlaylists.length,
        totalDurationMs: tracks.reduce((sum, track) => sum + track.seconds * 1_000, 0),
        playlistItemCount: [...browserPlaylistItems.values()].reduce((sum, items) => sum + items.length, 0),
        playlistDurationMs: [...browserPlaylistItems.values()].flat().reduce((sum, track) => sum + track.durationMs, 0),
        favoriteCount: tracks.filter((track) => track.liked).length,
        favoriteArtworkUrl: tracks.find((track) => track.liked)?.artworkUrl ?? null,
        favoriteArtworkTrackId: tracks.find((track) => track.liked)?.id ?? null,
        favoritePlayCount: 0,
      }),
      async () => normalizeSummary((await invoke<AppBootstrap>("get_app_bootstrap")).library),
    ).then(normalizeSummary),

  libraryListTracks: (query: LibraryQuery & { sort?: LibrarySort } = {}) =>
    callCompat<Page<BackendTrack>>(
      "library_list_tracks",
      {
        view: query.view,
        query: query.query,
        offset: query.offset,
        limit: query.limit,
        sort: query.sort,
      },
      () => {
        return pageOf(browserLibraryTracks(query).map(toBackendTrack), query.offset, query.limit);
      },
      () => invoke<LibraryPage>("list_library", {
        view: query.view ?? "tracks",
        query: query.query,
        offset: query.offset,
        limit: query.limit,
      }),
    ),

  libraryListCollectionTracks: (request: { source: PlaybackSource; offset?: number; limit?: number }) =>
    callCompat<Page<BackendTrack>>(
      "library_list_collection_tracks",
      request,
      () => pageOf(browserTracksForSource(request.source), request.offset, request.limit),
    ),

  libraryListAlbums: (query: Omit<LibraryQuery, "view"> & { sort?: LibrarySort } = {}) =>
    callCompat<Page<BackendAlbum>>(
      "library_list_albums",
      query as Record<string, unknown>,
      () => {
        const normalized = query.query?.trim().toLocaleLowerCase();
        const items = normalized
          ? browserAlbums.filter((album) => `${album.title} ${album.artist}`.toLocaleLowerCase().includes(normalized))
          : browserAlbums;
        const sort = typeof query.sort === "string" ? query.sort : undefined;
        const compareText = (left: string, right: string) => left.localeCompare(right, undefined, { sensitivity: "base" });
        const sorted = [...items].sort((left, right) => {
          if (sort === "title:asc") return compareText(left.title, right.title) || left.id.localeCompare(right.id);
          if (sort === "artist:asc") return compareText(left.artist, right.artist) || compareText(left.title, right.title) || left.id.localeCompare(right.id);
          if (sort === "year:desc") return (right.year ?? 0) - (left.year ?? 0) || compareText(left.title, right.title) || left.id.localeCompare(right.id);
          if (sort === "trackCount:desc") return right.trackCount - left.trackCount || compareText(left.title, right.title) || left.id.localeCompare(right.id);
          return left.id.localeCompare(right.id);
        });
        return pageOf(sorted, query.offset, query.limit);
      },
    ),

  libraryListArtists: (query: Omit<LibraryQuery, "view"> & { sort?: LibrarySort } = {}) =>
    callCompat<Page<BackendArtist>>(
      "library_list_artists",
      query as Record<string, unknown>,
      () => {
        const normalized = query.query?.trim().toLocaleLowerCase();
        const items = normalized ? browserArtists.filter((artist) => artist.name.toLocaleLowerCase().includes(normalized)) : browserArtists;
        const sort = typeof query.sort === "string" ? query.sort : undefined;
        const compareText = (left: string, right: string) => left.localeCompare(right, undefined, { sensitivity: "base" });
        const sorted = [...items].sort((left, right) => {
          if (sort === "trackCount:desc") return right.trackCount - left.trackCount || compareText(left.name, right.name) || left.id.localeCompare(right.id);
          if (sort === "albumCount:desc") return right.albumCount - left.albumCount || compareText(left.name, right.name) || left.id.localeCompare(right.id);
          return compareText(left.name, right.name) || left.id.localeCompare(right.id);
        });
        return pageOf(sorted, query.offset, query.limit);
      },
    ),

  libraryLocateTrack: (request: { trackId: string; view?: string; query?: string; sort?: LibrarySort }) =>
    callCompat<TrackLocateResult | { trackIndex?: number; index?: number } | null>(
      "library_locate_track",
      request,
      () => {
        const candidates = browserLibraryTracks(request);
        const index = candidates.findIndex((track) => track.id === request.trackId);
        return { found: index >= 0, index: index >= 0 ? index : null, offset: index >= 0 ? index : null, trackId: request.trackId };
      },
    ).then((result): TrackLocateResult => {
      if (!result) return { found: false, index: null, offset: null, trackId: request.trackId };
      if ("found" in result) return result;
      const index = result.trackIndex ?? result.index ?? null;
      return { found: index !== null, index, offset: index, trackId: request.trackId };
    }),

  librarySetFavorite: (request: { trackId: string; favorite: boolean }) =>
    callCompat<BackendTrack | { trackId: string; favorite: boolean }>(
      "library_set_favorite",
      request,
      () => {
        const track = browserTrackById.get(request.trackId);
        if (!track) throw new Error(`Track not found: ${request.trackId}`);
        track.liked = request.favorite;
        return toBackendTrack(track);
      },
    ),

  playbackRecordProgress: (request: PlaybackProgressRecord) =>
    callCompat<PlaybackResumeRecord>(
      "playback_record_progress",
      { record: request },
      () => browserRecordPlaybackProgress(request),
    ),

  playbackListResume: (limit = 5) =>
    callCompat<PlaybackResumeItem[]>(
      "playback_list_resume",
      { limit },
      () => {
        if (browserPlaybackResumeSuppressed) return [];
        const ranked = [...browserPlaybackResume.values()]
          .filter((record) => !browserSuppressedPlaybackContexts.has(record.contextId))
          .sort((left, right) => {
            // Match Tauri: active context first, then newest updated_at.
            if (browserActivePlaybackContextId) {
              if (left.contextId === browserActivePlaybackContextId) return -1;
              if (right.contextId === browserActivePlaybackContextId) return 1;
            }
            return right.updatedAt.localeCompare(left.updatedAt);
          })
          .flatMap((record) => {
            const lastSession = browserPlaybackLastSession
              && browserPlaybackLastSession.contextId === record.contextId
              ? browserPlaybackLastSession
              : null;
            // Mirror Tauri: merge the live session only when both queues agree
            // up to and including the live track, so a stale marker cannot
            // merge a foreign session into this row.
            const sessionBelongs = (() => {
              if (!lastSession) return false;
              const rowIds = record.source?.type === "explicit" ? record.source.trackIds : [];
              const sessionIds = lastSession.source?.type === "explicit" ? lastSession.source.trackIds : [];
              const position = sessionIds.findIndex((id) => id === lastSession.trackId);
              if (position < 0 || rowIds.length <= position) return false;
              return rowIds.slice(0, position + 1).every((id, index) => id === sessionIds[index]);
            })();
            const anchored = sessionBelongs && lastSession
              ? { ...record, ...lastSession, contextId: record.contextId, contextSource: record.contextSource }
              : record;
            const sourceTracks = anchored.source ? browserTracksForSource(anchored.source) : [];
            const contextual = record.source?.type !== "explicit"
              ? record.source != null
              : record.source.trackIds.length > 1;
            if (!contextual && !isResumeEligible(anchored)) return [];
            const track = browserTrackById.get(anchored.trackId);
            const previewStart = Math.max(0, sourceTracks.findIndex((candidate) => candidate.id === anchored.trackId));
            return track ? [{
              ...anchored,
              track: toBackendTrack(track),
              previewTracks: sourceTracks.slice(previewStart, previewStart + 3),
              trackCount: sourceTracks.length,
              // Preserve the identity used for titles; browser stores it on the record.
              contextSource: record.contextSource ?? (
                (() => {
                  try { return JSON.parse(record.contextId) as PlaybackSource; } catch { return null; }
                })()
              ),
            }] : [];
          });
        // Collapse album/playlist rows that share the same executable snapshot as
        // an Explicit twin (same expanded queue, two continue-playing lines).
        const deduped: typeof ranked = [];
        const seenQueues = new Map<string, number>();
        for (const item of ranked) {
          const key = item.source?.type === "explicit" && item.source.trackIds.length > 1
            ? item.source.trackIds.join("\u001f")
            : null;
          if (!key) {
            deduped.push(item);
            continue;
          }
          const existingIndex = seenQueues.get(key);
          if (existingIndex === undefined) {
            seenQueues.set(key, deduped.length);
            deduped.push(item);
            continue;
          }
          const existing = deduped[existingIndex];
          const rank = (entry: typeof item) => {
            const active = entry.contextId === browserActivePlaybackContextId ? 1 : 0;
            const named = entry.contextSource && entry.contextSource.type !== "explicit" ? 1 : 0;
            return active * 2 + named;
          };
          if (rank(item) > rank(existing)
            || (rank(item) === rank(existing) && item.updatedAt > existing.updatedAt)) {
            deduped[existingIndex] = item;
          }
        }
        // Match Tauri: hard display cap of five contexts regardless of request limit.
        return deduped.slice(0, Math.max(0, Math.min(limit, 5)));
      },
    ),

  playbackGetLastSession: () =>
    callCompat<PlaybackLastSession | null>(
      "playback_get_last_session",
      undefined,
      () => browserPlaybackLastSession,
    ),

  playbackClearResume: () =>
    callCompat<void>(
      "playback_clear_resume",
      undefined,
      () => {
        if (browserActivePlaybackContextId) browserSuppressedPlaybackContexts.add(browserActivePlaybackContextId);
        browserPlaybackResume.clear();
        browserPlaybackResumeSuppressed = true;
      },
    ),

  playbackRemoveResume: (contextId: string) =>
    callCompat<boolean>("playback_remove_resume", { contextId }, () => {
      const removed = browserPlaybackResume.delete(contextId);
      if (browserActivePlaybackContextId === contextId) browserSuppressedPlaybackContexts.add(contextId);
      return removed;
    }),

  playbackListTopArtists: (limit = 4) =>
    callCompat<TopArtistItem[]>(
      "playback_list_top_artists",
      { limit },
      () => {
        const byTrack = new Map<string, { listenedMs: number; lastPlayedAt: string }>();
        for (const record of browserListeningDaily.values()) {
          const current = byTrack.get(record.trackId);
          byTrack.set(record.trackId, {
            listenedMs: (current?.listenedMs ?? 0) + record.listenedMs,
            lastPlayedAt: current && current.lastPlayedAt > record.lastPlayedAt ? current.lastPlayedAt : record.lastPlayedAt,
          });
        }
        return rankArtistsByListening([...byTrack.entries()].map(([trackId, value]) => {
          const track = browserTrackById.get(trackId);
          return {
            trackId,
            artistCredit: browserTrackCredits.get(trackId) ?? parseArtistCredit(track?.artist ?? ""),
            listenedMs: value.listenedMs,
            lastPlayedAt: value.lastPlayedAt,
          };
        })).slice(0, Math.max(0, limit)).map((artist) => {
          const artistTracks = tracks.filter((track) =>
            (browserTrackCredits.get(track.id) ?? parseArtistCredit(track.artist)).contributors.some((contributor) =>
              contributor.artistId === artist.artistId,
            ),
          );
          return {
            artistId: artist.artistId,
            name: artist.displayName,
            listenedMs: artist.listenedMs,
            lastPlayedAt: artist.lastPlayedAt,
            trackCount: artistTracks.length,
            albumCount: new Set(artistTracks.map((track) => browserAlbumByTrackId.get(track.id)?.id ?? track.album)).size,
            artworkTrackId: artistTracks[0]?.id ?? null,
          };
        });
      },
    ),

  playerPlayContext: (request: { source: PlaybackSource; startTrackId?: string; resumeContextId?: string }) =>
    callCompat<PlayerSnapshot | void>(
      "player_play_context",
      { context: request },
      () => {
        browserReplacePlaybackResumeContext(request.source, request.startTrackId, request.resumeContextId);
      },
    ),

  playerSetPlaybackOrder: (orderId: string) =>
    callCompat<PlayerSnapshot | void>(
      "player_set_playback_order",
      { orderId },
      () => undefined,
    ),

  listLibrary: (query: LibraryQuery = {}) =>
    call<LibraryPage>(
      "list_library",
      {
        view: query.view ?? "tracks",
        query: query.query,
        offset: query.offset,
        limit: query.limit,
      },
      () => {
        const offset = query.offset ?? 0;
        const limit = query.limit ?? 100;
        return {
          view: query.view ?? "tracks",
          items: tracks.slice(offset, offset + limit).map(toBackendTrack),
          total: tracks.length,
          offset,
          limit,
        };
      },
    ),

  searchLibrary: (query: string, limit = 100) =>
    call<LibraryPage>("search_library", { query, limit }, () => {
      const normalized = query.trim().toLocaleLowerCase();
      const items = normalized
        ? tracks
            .filter((track) =>
              `${track.title} ${track.artist} ${track.album}`
                .toLocaleLowerCase()
                .includes(normalized),
            )
            .slice(0, limit)
            .map(toBackendTrack)
        : [];
      return { view: "search", items, total: items.length, offset: 0, limit };
    }),

  listPlaylists: () =>
    call<PlaylistSummary[]>("list_playlists", undefined, () =>
      browserPlaylists,
    ),

  playlistGetItems: (request: { playlistId: string; offset?: number; limit?: number }) =>
    callCompat<Page<PlaylistItem>>(
      "playlist_get_items",
      request,
      () => {
        const items = (browserPlaylistItems.get(request.playlistId) ?? []).map((track, position) => ({ position, track }));
        return pageOf(items, request.offset, request.limit);
      },
    ),

  playlistCreate: (request: { name: string; description?: string }) =>
    callCompat<PlaylistSummary>("playlist_create", request, () => {
      const id = `browser-playlist-${Date.now()}`;
      const playlist: PlaylistSummary = { id, name: request.name, description: request.description ?? null, trackCount: 0, durationMs: 0, artworkUrls: [], playCount: 0, updatedAt: new Date().toISOString() };
      browserPlaylists = [...browserPlaylists, playlist];
      browserPlaylistItems.set(id, []);
      return playlist;
    }),

  playlistCreateFromQueue: (request: { name: string; description?: string; resumeContextId?: string }) =>
    callCompat<PlaylistSummary>("playlist_create_from_queue", request, () => {
      const sourceTracks = request.resumeContextId
        ? browserTracksForSource(browserPlaybackResume.get(request.resumeContextId)?.source ?? { type: "explicit", trackIds: [] })
        : [...browserQueue];
      if (sourceTracks.length === 0) throw new Error("播放队列为空");
      const id = `browser-playlist-${Date.now()}-${browserPlaylists.length}`;
      const playlist: PlaylistSummary = {
        id,
        name: request.name,
        description: request.description ?? null,
        trackCount: sourceTracks.length,
        durationMs: sourceTracks.reduce((sum, track) => sum + track.durationMs, 0),
        artworkUrls: sourceTracks.flatMap((track) => track.artworkUrl ? [track.artworkUrl] : []).slice(0, 4),
        playCount: 0,
        updatedAt: new Date().toISOString(),
      };
      browserPlaylistItems.set(id, [...sourceTracks]);
      browserPlaylists = [playlist, ...browserPlaylists];
      return playlist;
    }),

  playlistRename: (request: { playlistId: string; name: string }) =>
    callCompat<PlaylistSummary>("playlist_rename", request, () => {
      const current = browserPlaylists.find((item) => item.id === request.playlistId);
      if (!current) throw new Error("找不到歌单");
      const next = { ...current, name: request.name, updatedAt: new Date().toISOString() };
      browserPlaylists = browserPlaylists.map((item) => item.id === request.playlistId ? next : item);
      return next;
    }),

  playlistDelete: (playlistId: string) =>
    callCompat<void>("playlist_delete", { playlistId }, () => {
      browserPlaylists = browserPlaylists.filter((item) => item.id !== playlistId);
      browserPlaylistItems.delete(playlistId);
    }),

  playlistAddTracks: (request: { playlistId: string; trackIds: string[] }) =>
    callCompat<PlaylistSummary | void>("playlist_add_tracks", request, () => {
      const existing = browserPlaylistItems.get(request.playlistId) ?? [];
      const additions = request.trackIds.map((id) => tracks.find((track) => track.id === id)).filter(Boolean).map((track) => toBackendTrack(track!));
      browserPlaylistItems.set(request.playlistId, [...existing, ...additions]);
    }),

  playlistAddSource: (request: { playlistId: string; source: PlaybackSource }) =>
    callCompat<PlaylistSummary | void>("playlist_add_source", request, () => {
      const existing = browserPlaylistItems.get(request.playlistId) ?? [];
      const additions = browserTracksForSource(request.source);
      const existingIds = new Set(existing.map((track) => track.id));
      browserPlaylistItems.set(request.playlistId, [...existing, ...additions.filter((track) => !existingIds.has(track.id))]);
    }),

  playlistRemoveItems: (request: { playlistId: string; positions: number[] }) =>
    callCompat<PlaylistSummary | void>("playlist_remove_items", request, () => {
      const removed = new Set(request.positions);
      browserPlaylistItems.set(request.playlistId, (browserPlaylistItems.get(request.playlistId) ?? []).filter((_, index) => !removed.has(index)));
    }),

  playlistMoveItem: (request: { playlistId: string; fromPosition: number; toPosition: number; expectedTrackId?: string }) =>
    callCompat<PlaylistSummary | void>("playlist_move_item", request, () => {
      const current = [...(browserPlaylistItems.get(request.playlistId) ?? [])];
      const { fromPosition, toPosition } = request;
      if (fromPosition < 0 || toPosition < 0 || fromPosition >= current.length || toPosition >= current.length) {
        throw new Error("歌单移动位置超出范围");
      }
      if (request.expectedTrackId && current[fromPosition]?.id !== request.expectedTrackId) {
        throw new Error("歌单顺序已更新，请重试刚才的操作");
      }
      const [item] = current.splice(fromPosition, 1);
      if (item) current.splice(toPosition, 0, item);
      browserPlaylistItems.set(request.playlistId, current);
      const summary = browserPlaylists.find((playlist) => playlist.id === request.playlistId);
      if (summary) {
        const updated = { ...summary, updatedAt: new Date().toISOString() };
        browserPlaylists = [updated, ...browserPlaylists.filter((playlist) => playlist.id !== request.playlistId)];
        return updated;
      }
    }),

  listQueue: () =>
    call<{ items: Array<{ position: number; track: BackendTrack }>; total: number; revision: number }>(
      "list_queue",
      undefined,
      () => ({
        items: browserQueue.map((track, position) => ({ position, track })),
        total: browserQueue.length,
        revision: browserQueueRevision,
      }),
    ),

  queueGetPage: (request: { offset?: number; limit?: number } = {}) =>
    callCompat<QueuePage>("queue_get_page", request, () => ({
      ...pageOf(browserQueue.map((track, position) => ({ position, track })), request.offset, request.limit),
      revision: browserQueueRevision,
      currentIndex: browserQueue.length > 0 ? 0 : null,
      autoplaySimilar: browserAutoplaySimilar,
    }), async () => {
      const legacy = await invoke<{ items: QueueItem[]; total: number; revision: number }>("list_queue");
      const offset = request.offset ?? 0;
      const limit = request.limit ?? legacy.items.length;
      return { ...pageOf(legacy.items, offset, limit), total: legacy.total, revision: legacy.revision, currentIndex: null, autoplaySimilar: false };
    }),

  queueClear: () => callCompat<void>("queue_clear", undefined, () => { browserQueue = []; browserQueueRevision += 1; }),
  queueRemove: (position: number, expectedRevision?: number, expectedTrackId?: string) => callCompat<void>("queue_remove", { position, expectedRevision, expectedTrackId }, () => { browserQueue.splice(position, 1); browserQueueRevision += 1; }),
  queueMove: (fromPosition: number, toPosition: number, expectedRevision?: number, expectedTrackId?: string) => callCompat<void>("queue_move", { fromPosition, toPosition, expectedRevision, expectedTrackId }, () => {
    const [item] = browserQueue.splice(fromPosition, 1);
    if (item) browserQueue.splice(toPosition, 0, item);
    browserQueueRevision += 1;
  }),
  queueSetAutoplay: (autoplaySimilar: boolean) => callCompat<void>("queue_set_autoplay", { autoplaySimilar }, () => { browserAutoplaySimilar = autoplaySimilar; }),
  queueAddContext: (source: PlaybackSource, playNext = false) =>
    callCompat<QueuePage>("queue_add_context", { source, playNext }, () => {
      const existingIds = new Set(browserQueue.map((track) => track.id));
      const additions = browserTracksForSource(source).filter((track) => !existingIds.has(track.id));
      const insertion = playNext && browserQueue.length > 0 ? 1 : browserQueue.length;
      browserQueue.splice(insertion, 0, ...additions);
      if (additions.length > 0) browserQueueRevision += 1;
      return {
        ...pageOf(browserQueue.map((track, position) => ({ position, track })), 0, 50),
        revision: browserQueueRevision,
        currentIndex: browserQueue.length > 0 ? 0 : null,
        autoplaySimilar: browserAutoplaySimilar,
      };
    }),
  queuePlayIndex: (position: number, expectedRevision?: number, expectedTrackId?: string) =>
    callCompat<PlayerSnapshot | void>("queue_play_index", { position, expectedRevision, expectedTrackId }, () => undefined),
  queueMaybeExtend: (currentTrackId: string, force = false) =>
    callCompat<QueuePage>("queue_maybe_extend", { currentTrackId, force }, () => {
      if (!browserAutoplaySimilar) throw new Error("请先开启心动模式");
      const currentIndex = browserQueue.findIndex((track) => track.id === currentTrackId);
      if (currentIndex < 0) throw new Error("当前歌曲不在播放队列中，无法生成心动列表");
      if (!force && browserQueue.length - currentIndex - 1 >= 5) {
        return {
          ...pageOf(browserQueue.map((track, position) => ({ position, track })), 0, 50),
          revision: browserQueueRevision,
          currentIndex,
          autoplaySimilar: true,
          changedCount: 0,
        };
      }

      const prefix = browserQueue.slice(0, currentIndex + 1);
      const prefixIds = new Set(prefix.map((track) => track.id));
      const pool = tracks.map(toBackendTrack).filter((track) => !prefixIds.has(track.id));
      // Deterministic per revision so visual tests are stable, while each manual
      // refresh still produces a visibly different recommendation order.
      const shift = pool.length > 0 ? (browserQueueRevision * 3) % pool.length : 0;
      const candidates = [...pool.slice(shift), ...pool.slice(0, shift)].slice(0, 30);
      if (candidates.length === 0) throw new Error("媒体库中没有可用于心动模式的其他歌曲");
      browserQueue = [...prefix, ...candidates];
      browserQueueRevision += 1;
      return {
        ...pageOf(browserQueue.map((track, position) => ({ position, track })), 0, 50),
        revision: browserQueueRevision,
        currentIndex,
        autoplaySimilar: true,
        changedCount: candidates.length,
      };
    }),

  libraryListRoots: () =>
    call<LibraryRoot[]>("library_list_roots", undefined, () => [browserRoot]),

  libraryAddRoot: () =>
    call<LibraryRoot | null>("library_add_root", undefined, () => browserRoot),

  libraryRemoveRoot: (rootId: string) =>
    call<LibraryRoot[]>("library_remove_root", { rootId }, () =>
      rootId === browserRoot.id ? [] : [browserRoot],
    ),

  libraryRescan: (rootId?: string) =>
    call<LibraryScanResult[]>(
      "library_rescan",
      { rootId },
      () => [
        {
          generationId: "browser-scan",
          rootId: rootId ?? browserRoot.id,
          state: "completed",
          discoveredFiles: tracks.length,
          importedTracks: tracks.length,
          rejectedFiles: 0,
          message: null,
        },
      ],
    ),

  migrationInspectFoobar: () =>
    call<MigrationInspection>("migration_inspect_foobar", undefined, () => ({
      available: true,
      sourcePath: "C:\\\\Program Files\\\\foobar2000\\\\foobar2000.exe",
      bridgeConnected: true,
      requiresTemporaryBridge: false,
      estimatedTrackCount: tracks.length,
      playlistCount: playlists.length,
      message: "浏览器预览：旧媒体库可迁移。",
    })),

  migrationStart: (confirmed: boolean) =>
    call<MigrationStatus>("migration_start", { confirmed }, () => ({
      id: "browser-migration",
      state: "staging",
      phase: "reading_source",
      discoveredTracks: 0,
      importedTracks: 0,
      importedPlaylists: 0,
      missingItems: 0,
      cancellable: true,
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
    })),

  migrationGetStatus: () =>
    call<MigrationStatus>("migration_get_status", undefined, () => ({
      id: null,
      state: "idle",
      phase: "idle",
      discoveredTracks: 0,
      importedTracks: 0,
      importedPlaylists: 0,
      missingItems: 0,
      cancellable: false,
      error: null,
      startedAt: null,
      completedAt: null,
    })),

  migrationCancel: (migrationId: string) =>
    call<MigrationStatus>("migration_cancel", { migrationId }, () => ({
      id: migrationId,
      state: "cancelled",
      phase: "cancelled",
      discoveredTracks: 0,
      importedTracks: 0,
      importedPlaylists: 0,
      missingItems: 0,
      cancellable: false,
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    })),

  getLyrics: (trackId: string) =>
    call<{ trackId: string; text: string | null; source: string | null; synced: boolean }>(
      "get_lyrics",
      { trackId },
      () => ({
        trackId,
        text: lyrics.map((line) => line.line).join("\n"),
        source: "browser-preview",
        synced: true,
      }),
    ),

  getArtwork: (trackId: string, size: 128 | 256 | 512) =>
    call<string | null>("get_artwork", { trackId, size }, () => null),
};
