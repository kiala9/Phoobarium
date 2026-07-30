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
import { backend, type BackendTrack } from "../services/backend";

type LibraryState = {
  tracks: Track[];
  playlists: Playlist[];
  loading: boolean;
  hydrated: boolean;
  error: string | null;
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
  liked: track.favorite,
});

export const libraryStore = createStore<LibraryState>(() => ({
  tracks: mockTracks,
  playlists: mockPlaylists,
  loading: false,
  hydrated: false,
  error: null,
}));

let hydration: Promise<void> | null = null;

export const libraryActions = {
  hydrate() {
    if (hydration) return hydration;
    if (!isTauriRuntime()) {
      libraryStore.setState({ hydrated: true });
      hydration = Promise.resolve();
      return hydration;
    }

    libraryStore.setState({ loading: true, error: null });
    hydration = (async () => {
      const first = await backend.listLibrary({ view: "tracks", offset: 0, limit: 250 });
      const collected = [...first.items];
      for (let offset = first.items.length; offset < first.total; offset += 250) {
        const page = await backend.listLibrary({ view: "tracks", offset, limit: 250 });
        collected.push(...page.items);
      }
      const remotePlaylists = await backend.listPlaylists();
      libraryStore.setState({
        tracks: collected.length > 0 ? collected.map(toLibraryTrack) : mockTracks,
        playlists:
          remotePlaylists.length > 0
            ? remotePlaylists.map((playlist) => ({
                id: playlist.id,
                name: playlist.name,
                subtitle: playlist.description ?? `${playlist.trackCount} 首歌曲`,
                hue: hueFrom(playlist.id),
                count: playlist.trackCount,
              }))
            : mockPlaylists,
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
};

export function deriveAlbums(tracks: Track[]): Album[] {
  if (tracks === mockTracks) return mockAlbums;
  const grouped = new Map<string, Track[]>();
  for (const track of tracks) {
    const key = `${track.album}\0${track.artist}`;
    const group = grouped.get(key);
    if (group) group.push(track);
    else grouped.set(key, [track]);
  }
  return [...grouped.entries()].map(([key, items]) => ({
    id: key,
    title: items[0].album,
    artist: items[0].artist,
    year: Math.max(...items.map((track) => track.year)),
    hue: hueFrom(key),
    trackCount: items.length,
    description: `${items.length} 首歌曲`,
  }));
}

export function deriveArtists(tracks: Track[]): Artist[] {
  if (tracks === mockTracks) return mockArtists;
  const counts = new Map<string, number>();
  for (const track of tracks) counts.set(track.artist, (counts.get(track.artist) ?? 0) + 1);
  return [...counts.entries()].map(([name, count]) => ({
    id: name,
    name,
    hue: hueFrom(name),
    listeners: `${count} 首歌曲`,
    caption: "本地媒体库艺人",
  }));
}

export function useLibraryStore<T>(selector: (state: LibraryState) => T): T {
  return useStore(libraryStore, selector);
}
