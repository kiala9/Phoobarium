import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { lyrics, playlists, tracks } from "../data/library";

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
  album: string;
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
  | "audio.spectrum"
  | "host.openPreferences"
  | (string & {});

export type AudioOutputDevice = {
  id?: string;
  outputId: string;
  deviceId: string;
  displayName: string;
  name?: string;
  isDefault?: boolean;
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

export type AudioOutputSettings = {
  devices: AudioOutputDevice[];
  current: AudioOutputCurrent;
  supports: AudioOutputSupports;
  [key: string]: unknown;
};

export type AudioDspChainEntry = {
  instanceId: string;
  ownerId: string;
  name: string;
  configurable: boolean;
  enabled?: boolean;
  data?: string;
  [key: string]: unknown;
};

export type AudioDspAvailableEntry = {
  ownerId: string;
  name: string;
  configurable: boolean;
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
  [key: string]: unknown;
};

export type AudioReplayGainSourceMode = "none" | "track" | "album" | "byPlaybackOrder";
export type AudioReplayGainProcessingMode = "none" | "gain" | "gainAndPeak" | "peak";

export type AudioReplayGainSettings = {
  sourceMode: AudioReplayGainSourceMode;
  processingMode: AudioReplayGainProcessingMode;
  preampWithoutRgDb: number;
  preampWithRgDb: number;
  preampWithoutRg?: number;
  preampWithRg?: number;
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
  active?: number | null;
  activeName?: string | null;
  activeGuid?: string | null;
  [key: string]: unknown;
};

export type AudioSettingsSnapshot = {
  revision: number;
  capabilities: AudioSettingsCapability[];
  output: AudioOutputSettings;
  dsp: AudioDspSettings;
  replayGain: AudioReplayGainSettings;
  playback: AudioPlaybackSettings;
  nativeOnlyOptions: string[];
};

export type AudioSettingsDraft = Omit<AudioSettingsSnapshot, "revision" | "capabilities">;

export type AudioSettingsApplyRequest = {
  revision: number;
  draft: Partial<AudioSettingsDraft>;
};

export type AudioSettingsApplySettingsRequest = {
  revision: number;
  settings: Partial<AudioSettingsDraft>;
};
export type NativePreferencesPage = "output" | "dsp" | "playback" | "components";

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

export type PlayerCommand =
  | { type: "play" }
  | { type: "pause" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; position: number }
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

const browserBridge: BridgeStatus = {
  state: "connected",
  pipeName: "\\\\.\\pipe\\foobaka-browser-preview",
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

const browserAudioSettings: AudioSettingsSnapshot = {
  revision: 1,
  capabilities: [
    "audio.settings.read",
    "audio.settings.write",
    "audio.output",
    "audio.dsp",
    "audio.replayGain",
    "audio.playback",
    "host.openPreferences",
  ],
  output: {
    devices: [
      {
        outputId: "default",
        deviceId: "browser-preview-output",
        displayName: "Default output (browser preview)",
        name: "Default output (browser preview)",
        isDefault: true,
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
      buffer: { minMs: 50, maxMs: 2_000, stepMs: 10 },
      bitDepth: [16, 24, 32],
      dither: ["none", "triangular"],
      fades: true,
      modes: ["shared", "exclusive"],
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
      },
    ],
    available: [
      { ownerId: "builtin", name: "Resampler", configurable: true },
      { ownerId: "builtin", name: "Equalizer", configurable: true },
      { ownerId: "builtin", name: "Advanced Limiter", configurable: false },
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
  },
  playback: {
    orders: [
      { id: "default", name: "Default" },
      { id: "repeat", name: "Repeat" },
      { id: "shuffle", name: "Shuffle" },
    ],
    activeOrderId: "default",
  },
  nativeOnlyOptions: ["componentPreferences", "advancedOutputOptions"],
};

export function cloneAudioSettings(snapshot: AudioSettingsSnapshot): AudioSettingsSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as AudioSettingsSnapshot;
}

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

/** Normalize the current Rust/Bridge wire snapshot to the UI-facing contract. */
export function normalizeAudioSettingsSnapshot(value: unknown): AudioSettingsSnapshot {
  const root = asRecord(value);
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
    supports:
      Object.keys(supportsRaw).length > 0
        ? (supportsRaw as AudioOutputSupports)
        : {
            buffer: { minMs: 0, maxMs: 2_000, stepMs: 10 },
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
    return {
      ...safeEntry,
      instanceId: asString(entry.instanceId, `${ownerId}-${index}`) ?? `${ownerId}-${index}`,
      ownerId,
      name: asString(entry.name, ownerId) ?? ownerId,
      configurable: asBoolean(entry.configurable, true),
      enabled: asBoolean(entry.enabled, true),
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
  const replayGain: AudioReplayGainSettings = {
    ...replayRaw,
    sourceMode: replayGainSource(replayRaw.sourceMode),
    processingMode: replayGainProcessing(replayRaw.processingMode),
    preampWithoutRgDb: asNumber(replayRaw.preampWithoutRgDb, asNumber(replayRaw.preampWithoutRg, 0)),
    preampWithRgDb: asNumber(replayRaw.preampWithRgDb, asNumber(replayRaw.preampWithRg, 0)),
    preampWithoutRg: asNumber(replayRaw.preampWithoutRg, asNumber(replayRaw.preampWithoutRgDb, 0)),
    preampWithRg: asNumber(replayRaw.preampWithRg, asNumber(replayRaw.preampWithRgDb, 0)),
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
    active: typeof playbackRaw.active === "number" ? playbackRaw.active : null,
    activeName: asString(playbackRaw.activeName, null),
    activeGuid: asString(playbackRaw.activeGuid, null),
  };
  const capabilities = asArray(root.capabilities).filter((item): item is string => typeof item === "string");
  return {
    ...root,
    revision: asNumber(root.revision, 0),
    capabilities,
    output,
    dsp,
    replayGain,
    playback,
    nativeOnlyOptions: asArray(root.nativeOnlyOptions).filter((item): item is string => typeof item === "string"),
  };
}

/** Serialize the UI-facing draft for the normalized Rust/Bridge settings payload. */
export function toAudioSettingsWire(draft: Partial<AudioSettingsDraft>): JsonRecord {
  const payload = JSON.parse(JSON.stringify(draft)) as JsonRecord;
  const dsp = payload.dsp;
  if (dsp && typeof dsp === "object" && !Array.isArray(dsp)) {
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
        };
      });
    }
  }
  return payload;
}

let browserAudioSettingsState = cloneAudioSettings(browserAudioSettings);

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

const toBackendTrack = (track: (typeof tracks)[number]): BackendTrack => ({
  id: track.id,
  title: track.title,
  artist: track.artist,
  album: track.album,
  durationMs: track.seconds * 1_000,
  artworkUrl: null,
  trackNumber: null,
  discNumber: null,
  year: track.year,
  genre: track.genre,
  favorite: track.liked,
});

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

const browserAlbums = (() => {
  const groups = new Map<string, Array<(typeof tracks)[number]>>();
  for (const track of tracks) {
    const id = `${track.album}\u0000${track.artist}`;
    groups.set(id, [...(groups.get(id) ?? []), track]);
  }
  return [...groups.entries()].map(([id, items]): BackendAlbum => ({
    id,
    title: items[0].album,
    artist: items[0].artist,
    year: Math.max(...items.map((track) => track.year)),
    trackCount: items.length,
    durationMs: items.reduce((sum, track) => sum + track.seconds * 1_000, 0),
    artworkUrl: null,
    artworkTrackId: items[0].id,
  }));
})();

const browserArtists = (() => {
  const groups = new Map<string, Array<(typeof tracks)[number]>>();
  for (const track of tracks) groups.set(track.artist, [...(groups.get(track.artist) ?? []), track]);
  return [...groups.entries()].map(([name, items]): BackendArtist => ({
    id: name,
    name,
    trackCount: items.length,
    albumCount: new Set(items.map((track) => track.album)).size,
    durationMs: items.reduce((sum, track) => sum + track.seconds * 1_000, 0),
    artworkUrl: null,
    artworkTrackId: items[0].id,
  }));
})();

let browserQueue = tracks.slice(0, 8).map(toBackendTrack);
let browserQueueRevision = 1;
let browserAutoplaySimilar = true;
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
  updatedAt: new Date(0).toISOString(),
}));

const browserTracksForSource = (source: PlaybackSource): BackendTrack[] => {
  if (source.type === "playlist") return [...(browserPlaylistItems.get(source.playlistId) ?? [])];
  if (source.type === "explicit") {
    const ids = new Set(source.trackIds);
    return tracks.filter((track) => ids.has(track.id)).map(toBackendTrack);
  }
  let items = tracks;
  if (source.type === "album") {
    const [album, artist] = source.albumId.split("\u0000");
    items = items.filter((track) => track.album === album && (!artist || track.artist === artist));
  } else if (source.type === "artist") {
    items = items.filter((track) => track.artist === source.artistId);
  } else if (source.type === "search" || source.type === "library") {
    const query = (source.type === "search" ? source.query : source.query)?.trim().toLocaleLowerCase();
    if (query) items = items.filter((track) => `${track.title} ${track.artist} ${track.album} ${track.genre}`.toLocaleLowerCase().includes(query));
    if (source.type === "library" && source.view === "favorites") items = items.filter((track) => track.liked);
  }
  return items.map(toBackendTrack);
};

const browserLibraryTracks = (query: { view?: string; query?: string; sort?: LibrarySort }) => {
  const normalized = query.query?.trim().toLocaleLowerCase();
  let items = tracks.filter((track) => query.view !== "favorites" || track.liked);
  if (normalized) {
    items = items.filter((track) => `${track.title} ${track.artist} ${track.album} ${track.genre}`.toLocaleLowerCase().includes(normalized));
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
});

export const backend = {
  getAppBootstrap: () =>
    call<AppBootstrap>("get_app_bootstrap", undefined, () => ({
      app: {
        name: "Foobaka",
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
        albumCount: 12,
        artistCount: 16,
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
    return call<unknown>(
      "audio_apply_settings",
      { revision: normalized.revision, settings: toAudioSettingsWire(normalized.draft) },
      () => {
        const current = browserAudioSettingsState;
        if (normalized.revision !== current.revision) {
          throw makeStateConflictError(normalized.revision, current.revision);
        }
        const mergedDraft: AudioSettingsDraft = {
          ...current,
          ...normalized.draft,
        };
        browserAudioSettingsState = {
          ...cloneAudioSettings({
            ...mergedDraft,
            revision: current.revision,
            capabilities: current.capabilities,
          }),
          revision: current.revision + 1,
          capabilities: [...current.capabilities],
        };
        return getBrowserAudioSettings();
      },
    ).then(normalizeAudioSettingsSnapshot);
  },

  /** Open foobar's native preferences for component-owned options. */
  audioOpenNativePreferences: (page?: NativePreferencesPage) =>
    call<AudioNativePreferencesResult>("audio_open_native_preferences", page ? { page } : undefined, () => ({
      opened: true,
      fallback: true,
      message: "浏览器预览无法打开原生设置。",
    })),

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

  onQueueChanged: (callback: (snapshot: QueuePage) => void) => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<QueuePage>("queue-changed", (event) => callback(event.payload));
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

  playerCommand: (command: PlayerCommand) => {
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
        return pageOf(items, query.offset, query.limit);
      },
    ),

  libraryListArtists: (query: Omit<LibraryQuery, "view"> & { sort?: LibrarySort } = {}) =>
    callCompat<Page<BackendArtist>>(
      "library_list_artists",
      query as Record<string, unknown>,
      () => {
        const normalized = query.query?.trim().toLocaleLowerCase();
        const items = normalized ? browserArtists.filter((artist) => artist.name.toLocaleLowerCase().includes(normalized)) : browserArtists;
        return pageOf(items, query.offset, query.limit);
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
      () => ({ ...request }),
    ),

  playerPlayContext: (request: { source: PlaybackSource; startTrackId?: string }) =>
    callCompat<PlayerSnapshot | void>(
      "player_play_context",
      { context: request },
      () => undefined,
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
      const playlist: PlaylistSummary = { id, name: request.name, description: request.description ?? null, trackCount: 0, durationMs: 0, artworkUrls: [], updatedAt: new Date().toISOString() };
      browserPlaylists = [...browserPlaylists, playlist];
      browserPlaylistItems.set(id, []);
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
