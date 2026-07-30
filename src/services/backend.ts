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
  lastError: string | null;
  since: string;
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
  library: {
    trackCount: number;
    albumCount: number;
    artistCount: number;
    playlistCount: number;
    totalDurationMs: number;
  };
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
};

export type PlayerCommand =
  | { type: "play" }
  | { type: "pause" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; position: number }
  | { type: "volume"; value: number }
  | { type: "playTrack"; trackId: string };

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

const browserBridge: BridgeStatus = {
  state: "connected",
  pipeName: "\\\\.\\pipe\\foobaka-browser-preview",
  protocolVersion: 1,
  connectedClient: "Mock Bridge 2.0",
  lastError: null,
  since: new Date(0).toISOString(),
};

const isTauri = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as unknown as object);

async function call<T>(
  command: string,
  args?: Record<string, unknown>,
  fallback?: () => T | Promise<T>,
) {
  if (isTauri()) return invoke<T>(command, args);
  if (!fallback) throw new Error(`${command} 在浏览器预览中不可用`);
  await new Promise((resolve) => window.setTimeout(resolve, 40));
  return fallback();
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

export const backend = {
  getAppBootstrap: () =>
    call<AppBootstrap>("get_app_bootstrap", undefined, () => ({
      app: {
        name: "Foobaka Next",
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
      library: {
        trackCount: tracks.length,
        albumCount: 12,
        artistCount: 16,
        playlistCount: playlists.length,
        totalDurationMs: tracks.reduce((total, track) => total + track.seconds * 1_000, 0),
      },
      homeSections: [],
      palettes: [],
      configuredFoobarPath: "C:\\Program Files\\foobar2000\\foobar2000.exe",
    })),

  getBridgeStatus: () => call<BridgeStatus>("get_bridge_status", undefined, () => browserBridge),

  onPlayerState: (callback: (snapshot: PlayerSnapshot) => void) => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<PlayerSnapshot>("player-state", (event) => callback(event.payload));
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
        ? { type: "play", value: { trackId: command.trackId } }
        : command.type === "seek"
          ? { type: "seek", value: { positionMs: command.position } }
          : command.type === "volume"
            ? { type: "volume", value: { volume: command.value } }
            : { type: command.type };
    return call("player_command", { command: wireCommand }, () => undefined);
  },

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
      playlists.map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        description: playlist.subtitle,
        trackCount: playlist.count,
        durationMs: 0,
        artworkUrls: [],
        updatedAt: new Date(0).toISOString(),
      })),
    ),

  listQueue: () =>
    call<{ items: Array<{ position: number; track: BackendTrack }>; total: number }>(
      "list_queue",
      undefined,
      () => ({
        items: tracks
          .slice(0, 8)
          .map((track, position) => ({ position, track: toBackendTrack(track) })),
        total: 8,
      }),
    ),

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
};
