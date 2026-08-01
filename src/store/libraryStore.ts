import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  albums as mockAlbums,
  artists as mockArtists,
  playlists as mockPlaylists,
  tracks as mockTracks,
  type Album,
  type Artist,
  type Playlist,
  type Track,
} from "../data/library";
import { backend, type BackendTrack, type LibrarySummary, type PlaylistSummary } from "../services/backend";

type LibraryState = {
  tracks: Track[];
  playlists: Playlist[];
  playlistSummaries: PlaylistSummary[];
  summary: LibrarySummary;
  loading: boolean;
  hydrated: boolean;
  error: string | null;
  favoriteOverrides: Record<string, boolean>;
};

export const isTauriRuntime = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as unknown as object);

const hueFrom = (value: string) => {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
};

const formatDuration = (durationMs: number) => {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
};

export const toLibraryTrack = (track: BackendTrack): Track => ({
  id: track.id,
  title: track.title || "未知曲目",
  artist: track.artist || "未知艺人",
  album: track.album || "未知专辑",
  duration: formatDuration(track.durationMs),
  seconds: Math.round(track.durationMs / 1_000),
  year: track.year ?? 0,
  genre: track.genre ?? "未知",
  hue: hueFrom(track.artworkUrl ?? track.album ?? track.id),
  liked: libraryStore.getState().favoriteOverrides[track.id] ?? track.favorite,
  artworkUrl: track.artworkUrl,
  trackNumber: track.trackNumber,
  discNumber: track.discNumber,
});

export const libraryStore = createStore<LibraryState>(() => ({
  tracks: isTauriRuntime() ? [] : mockTracks,
  playlists: isTauriRuntime() ? [] : mockPlaylists,
  playlistSummaries: [],
  summary: {
    trackCount: isTauriRuntime() ? 0 : mockTracks.length,
    albumCount: isTauriRuntime() ? 0 : mockAlbums.length,
    artistCount: isTauriRuntime() ? 0 : mockArtists.length,
    playlistCount: isTauriRuntime() ? 0 : mockPlaylists.length,
    totalDurationMs: isTauriRuntime() ? 0 : mockTracks.reduce((sum, track) => sum + track.seconds * 1_000, 0),
    playlistItemCount: 0,
    playlistDurationMs: 0,
    favoriteCount: isTauriRuntime() ? 0 : mockTracks.filter((track) => track.liked).length,
  },
  loading: false,
  hydrated: false,
  error: null,
  favoriteOverrides: {},
}));

let hydration: Promise<void> | null = null;

export const libraryActions = {
  hydrate() {
    if (hydration) return hydration;
    libraryStore.setState({ loading: true, error: null });
    hydration = (async () => {
      const [first, remotePlaylists, summary] = await Promise.all([
        backend.libraryListTracks({ view: "recent", offset: 0, limit: 48 }),
        backend.listPlaylists(),
        backend.libraryGetSummary(),
      ]);
      libraryStore.setState({
        tracks: first.items.map(toLibraryTrack),
        playlists: remotePlaylists.map((playlist) => ({
          id: playlist.id,
          name: playlist.name,
          subtitle: playlist.description ?? `${playlist.trackCount} 首歌曲`,
          hue: hueFrom(playlist.id),
          count: playlist.trackCount,
        })),
        playlistSummaries: remotePlaylists,
        summary,
        loading: false,
        hydrated: true,
      });
    })().catch((error) => {
      libraryStore.setState({
        loading: false,
        hydrated: true,
        error: String(error),
      });
    });
    return hydration;
  },
  refresh() {
    hydration = null;
    return this.hydrate();
  },
  async refreshPlaylists() {
    const [remotePlaylists, summary] = await Promise.all([
      backend.listPlaylists(),
      backend.libraryGetSummary(),
    ]);
    libraryStore.setState({
      playlistSummaries: remotePlaylists,
      playlists: remotePlaylists.map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        subtitle: playlist.description ?? `${playlist.trackCount} 首歌曲`,
        hue: hueFrom(playlist.id),
        count: playlist.trackCount,
      })),
      summary,
    });
  },
  setFavorite(trackId: string, favorite: boolean, knownPrevious?: boolean) {
    const state = libraryStore.getState();
    const previous = state.favoriteOverrides[trackId]
      ?? state.tracks.find((track) => track.id === trackId)?.liked
      ?? knownPrevious;
    libraryStore.setState({
      tracks: state.tracks.map((track) => track.id === trackId ? { ...track, liked: favorite } : track),
      favoriteOverrides: { ...state.favoriteOverrides, [trackId]: favorite },
      summary: {
        ...state.summary,
        favoriteCount: Math.max(0, state.summary.favoriteCount + (previous === favorite ? 0 : favorite ? 1 : -1)),
      },
    });
    return backend.librarySetFavorite({ trackId, favorite }).catch((error) => {
      const currentOverrides = { ...libraryStore.getState().favoriteOverrides };
      if (previous === undefined) delete currentOverrides[trackId];
      else currentOverrides[trackId] = previous;
      libraryStore.setState({ tracks: state.tracks, summary: state.summary, favoriteOverrides: currentOverrides });
      throw error;
    });
  },
};

let albumCache: { source: Track[]; value: Album[] } | null = null;
let artistCache: { source: Track[]; value: Artist[] } | null = null;

export function deriveAlbums(tracks: Track[]): Album[] {
  if (tracks === mockTracks) return mockAlbums;
  if (albumCache?.source === tracks) return albumCache.value;
  const grouped = new Map<string, Track[]>();
  for (const track of tracks) {
    const key = `${track.album}\0${track.artist}`;
    const group = grouped.get(key);
    if (group) group.push(track);
    else grouped.set(key, [track]);
  }
  const value = [...grouped.entries()].map(([key, items]) => {
    items.sort((left, right) =>
      (left.discNumber ?? 0) - (right.discNumber ?? 0) ||
      (left.trackNumber ?? 0) - (right.trackNumber ?? 0) ||
      left.title.localeCompare(right.title),
    );
    const artworkTrack = items.find((track) => track.artworkUrl) ?? items[0];
    return {
      id: key,
      title: items[0].album,
      artist: items[0].artist,
      year: Math.max(...items.map((track) => track.year)),
      hue: hueFrom(key),
      trackCount: items.length,
      description: `${items.length} 首歌曲`,
      artworkTrackId: artworkTrack.id,
      trackIds: items.map((track) => track.id),
    };
  });
  albumCache = { source: tracks, value };
  return value;
}

export function deriveArtists(tracks: Track[]): Artist[] {
  if (tracks === mockTracks) return mockArtists;
  if (artistCache?.source === tracks) return artistCache.value;
  const grouped = new Map<string, Track[]>();
  for (const track of tracks) {
    const items = grouped.get(track.artist);
    if (items) items.push(track);
    else grouped.set(track.artist, [track]);
  }
  const value = [...grouped.entries()].map(([name, items]) => ({
    id: name,
    name,
    hue: hueFrom(name),
    listeners: `${items.length} 首歌曲`,
    caption: "本地媒体库艺人",
    artworkTrackId: (items.find((track) => track.artworkUrl) ?? items[0]).id,
    trackIds: items.map((track) => track.id),
  }));
  artistCache = { source: tracks, value };
  return value;
}

export function useLibraryStore<T>(selector: (state: LibraryState) => T): T {
  return useStore(libraryStore, selector);
}
