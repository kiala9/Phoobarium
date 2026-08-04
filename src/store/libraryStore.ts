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
import { albumArtistLabel, albumContributorFingerprint, parseArtistCredit } from "../lib/artistCredit";
import { FAVORITES_PLAYLIST_ID, favoritesPlaylist } from "../lib/systemPlaylists";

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

const toLibraryPlaylist = (playlist: PlaylistSummary): Playlist => ({
  id: playlist.id,
  name: playlist.name,
  subtitle: playlist.description ?? `${playlist.trackCount} 首歌曲`,
  hue: hueFrom(playlist.id),
  count: playlist.trackCount,
  artworkUrl: playlist.artworkUrls[0] ?? null,
  playCount: playlist.playCount,
});

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export const toLibraryTrack = (track: BackendTrack): Track => ({
  id: track.id,
  title: track.title || "未知曲目",
  artist: track.artist || "未知艺人",
  artistCredit: track.artistCredit ?? parseArtistCredit(track.artist || "未知艺人"),
  album: track.album || "未知专辑",
  // The native Track payload predates album identity fields. A stable display
  // key still lets every song row from the same normalized album share artwork;
  // real collection playback continues to use BackendAlbum.id.
  albumId: track.albumId ?? (track.album.trim()
    ? `album-title:${track.album.normalize("NFKC").trim().toLocaleLowerCase()}`
    : undefined),
  albumArtworkTrackIds: track.albumArtworkTrackIds,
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
  playlists: [favoritesPlaylist(isTauriRuntime() ? 0 : mockTracks.filter((track) => track.liked).length), ...(isTauriRuntime() ? [] : mockPlaylists)],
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
    favoriteArtworkUrl: null,
    favoriteArtworkTrackId: null,
    favoritePlayCount: 0,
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
      const [firstResult, playlistResult, summaryResult] = await Promise.allSettled([
        backend.libraryListTracks({ view: "recent", offset: 0, limit: 48 }),
        backend.listPlaylists(),
        backend.libraryGetSummary(),
      ]);
      const current = libraryStore.getState();
      const failures = [firstResult, playlistResult, summaryResult]
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => errorMessage(result.reason));
      const first = firstResult.status === "fulfilled" ? firstResult.value : null;
      const remotePlaylists = playlistResult.status === "fulfilled" ? playlistResult.value : current.playlistSummaries;
      let summary = summaryResult.status === "fulfilled" ? summaryResult.value : current.summary;
      if (summaryResult.status === "rejected") {
        const [albumResult, artistResult] = await Promise.allSettled([
          backend.libraryListAlbums({ offset: 0, limit: 1 }),
          backend.libraryListArtists({ offset: 0, limit: 1 }),
        ]);
        if (albumResult.status === "rejected") failures.push(errorMessage(albumResult.reason));
        if (artistResult.status === "rejected") failures.push(errorMessage(artistResult.reason));
        summary = {
          ...summary,
          trackCount: first?.total ?? summary.trackCount,
          albumCount: albumResult.status === "fulfilled" ? albumResult.value.total : summary.albumCount,
          artistCount: artistResult.status === "fulfilled" ? artistResult.value.total : summary.artistCount,
          playlistCount: playlistResult.status === "fulfilled" ? remotePlaylists.length : summary.playlistCount,
          playlistItemCount: playlistResult.status === "fulfilled"
            ? remotePlaylists.reduce((sum, playlist) => sum + playlist.trackCount, 0)
            : summary.playlistItemCount,
          playlistDurationMs: playlistResult.status === "fulfilled"
            ? remotePlaylists.reduce((sum, playlist) => sum + playlist.durationMs, 0)
            : summary.playlistDurationMs,
        };
      }
      libraryStore.setState({
        tracks: first ? first.items.map(toLibraryTrack) : current.tracks,
        playlists: [favoritesPlaylist(summary.favoriteCount, summary.favoriteArtworkUrl, summary.favoriteArtworkTrackId, summary.favoritePlayCount), ...remotePlaylists.map(toLibraryPlaylist)],
        playlistSummaries: remotePlaylists,
        summary,
        loading: false,
        hydrated: true,
        error: failures.length > 0 ? failures.join("；") : null,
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
      playlists: [favoritesPlaylist(summary.favoriteCount, summary.favoriteArtworkUrl, summary.favoriteArtworkTrackId, summary.favoritePlayCount), ...remotePlaylists.map(toLibraryPlaylist)],
      summary,
    });
  },
  applySummary(summary: LibrarySummary) {
    libraryStore.setState((state) => ({
      playlists: state.playlists.map((playlist) => playlist.id === FAVORITES_PLAYLIST_ID
        ? favoritesPlaylist(summary.favoriteCount, summary.favoriteArtworkUrl, summary.favoriteArtworkTrackId, summary.favoritePlayCount)
        : playlist),
      summary,
    }));
  },
  setFavorite(trackId: string, favorite: boolean, knownPrevious?: boolean) {
    const state = libraryStore.getState();
    const previous = state.favoriteOverrides[trackId]
      ?? state.tracks.find((track) => track.id === trackId)?.liked
      ?? knownPrevious;
    const nextTracks = state.tracks.map((track) => track.id === trackId ? { ...track, liked: favorite } : track);
    const nextFavoriteArtwork = [...nextTracks].reverse().find((track) => track.liked && track.artworkUrl);
    const nextFavoriteCount = Math.max(0, state.summary.favoriteCount + (previous === favorite ? 0 : favorite ? 1 : -1));
    libraryStore.setState({
      tracks: nextTracks,
      favoriteOverrides: { ...state.favoriteOverrides, [trackId]: favorite },
      playlists: state.playlists.map((playlist) => playlist.id === FAVORITES_PLAYLIST_ID
        ? favoritesPlaylist(nextFavoriteCount, nextFavoriteArtwork?.artworkUrl ?? state.summary.favoriteArtworkUrl, nextFavoriteArtwork?.id ?? state.summary.favoriteArtworkTrackId, state.summary.favoritePlayCount)
        : playlist),
      summary: {
        ...state.summary,
        favoriteCount: nextFavoriteCount,
        favoriteArtworkUrl: nextFavoriteArtwork?.artworkUrl ?? state.summary.favoriteArtworkUrl,
        favoriteArtworkTrackId: nextFavoriteArtwork?.id ?? state.summary.favoriteArtworkTrackId,
      },
    });
    return backend.librarySetFavorite({ trackId, favorite }).catch((error) => {
      const currentOverrides = { ...libraryStore.getState().favoriteOverrides };
      if (previous === undefined) delete currentOverrides[trackId];
      else currentOverrides[trackId] = previous;
      libraryStore.setState({ tracks: state.tracks, playlists: state.playlists, summary: state.summary, favoriteOverrides: currentOverrides });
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
    const key = track.albumId ?? track.album.normalize("NFKC").trim().toLocaleLowerCase();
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
    const credits = items.map((track) => track.artistCredit ?? parseArtistCredit(track.artist));
    const id = items[0].albumId ?? `album:${key}:${albumContributorFingerprint(credits)}`;
    const artworkTrackIds = items.flatMap((track) => track.albumArtworkTrackIds?.length ? track.albumArtworkTrackIds : [track.id]);
    const artworkTrack = items.find((track) => track.artworkUrl) ?? items[0];
    return {
      id,
      title: items[0].album,
      artist: albumArtistLabel(credits),
      year: Math.max(...items.map((track) => track.year)),
      hue: hueFrom(id),
      trackCount: items.length,
      description: `${items.length} 首歌曲`,
      artworkTrackId: artworkTrack.id,
      artworkTrackIds: [...new Set(artworkTrackIds)],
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
    const credit = track.artistCredit ?? parseArtistCredit(track.artist);
    for (const contributor of credit.contributors) {
      const items = grouped.get(contributor.artistId);
      if (items) items.push(track);
      else grouped.set(contributor.artistId, [track]);
    }
  }
  const value = [...grouped.entries()].map(([artistId, items]) => {
    const firstCredit = items.map((track) => track.artistCredit ?? parseArtistCredit(track.artist))
      .flatMap((credit) => credit.contributors)
      .find((contributor) => contributor.artistId === artistId);
    const name = firstCredit?.displayName ?? artistId.replace(/^artist:/, "");
    return {
      id: artistId,
      name,
      hue: hueFrom(artistId),
      listeners: `${items.length} 首歌曲`,
      caption: "本地媒体库艺人",
      artworkTrackId: (items.find((track) => track.artworkUrl) ?? items[0]).id,
      trackIds: items.map((track) => track.id),
    };
  });
  artistCache = { source: tracks, value };
  return value;
}

export function useLibraryStore<T>(selector: (state: LibraryState) => T): T {
  return useStore(libraryStore, selector);
}
