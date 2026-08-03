import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Album, Artist, Track } from "../data/library";
import {
  backend,
  describeBackendError,
  type BackendAlbum,
  type BackendArtist,
  type LibrarySort,
  type Page,
  type PlaybackSource,
} from "../services/backend";
import { toLibraryTrack, useLibraryStore } from "../store/libraryStore";

const hueFrom = (value: string) => {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) hash = (hash * 31 + value.charCodeAt(index)) | 0;
  return Math.abs(hash) % 360;
};

export const toLibraryAlbum = (album: BackendAlbum): Album => ({
  id: album.id,
  title: album.title || "未知专辑",
  artist: album.artist || "未知艺人",
  year: album.year ?? 0,
  hue: hueFrom(album.artworkUrl ?? album.id),
  trackCount: album.trackCount,
  description: `${album.trackCount} 首歌曲`,
  artworkTrackId: album.artworkTrackId ?? undefined,
  artworkTrackIds: album.artworkTrackIds ?? (album.artworkTrackId ? [album.artworkTrackId] : undefined),
  // The list payload already carries the generated cover URL; passing it
  // through lets cards skip the getArtwork invoke entirely while scrolling.
  artworkUrl: album.artworkUrl ?? null,
});

export const toLibraryArtist = (artist: BackendArtist): Artist => ({
  id: artist.id,
  name: artist.name || "未知艺人",
  hue: hueFrom(artist.artworkUrl ?? artist.id),
  listeners: `${artist.trackCount} 首歌曲`,
  caption: `${artist.albumCount} 张专辑`,
  artworkTrackId: artist.artworkTrackId ?? undefined,
  artworkUrl: artist.artworkUrl ?? null,
});

type PagedState<T> = {
  items: T[];
  total: number;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
  reload: () => void;
};

function usePagedResource<TWire, TView>(
  fetchPage: (offset: number, limit: number) => Promise<Page<TWire>>,
  map: (item: TWire) => TView,
  resetKey: string,
  pageSize = 120,
): PagedState<TView> {
  const [items, setItems] = useState<TView[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const nextOffset = useRef(0);
  const inFlight = useRef(false);

  const request = useCallback(async (reset = false) => {
    if (inFlight.current) return;
    inFlight.current = true;
    const token = generation.current;
    const offset = reset ? 0 : nextOffset.current;
    setLoading(true);
    setError(null);
    try {
      const page = await fetchPage(offset, pageSize);
      if (token !== generation.current) return;
      const mapped = page.items.map(map);
      setItems((current) => reset ? mapped : [...current, ...mapped]);
      setTotal(page.total);
      nextOffset.current = page.offset + page.items.length;
    } catch (cause) {
      if (token === generation.current) setError(describeBackendError(cause));
    } finally {
      if (token === generation.current) setLoading(false);
      inFlight.current = false;
    }
  }, [fetchPage, map, pageSize]);

  useEffect(() => {
    generation.current += 1;
    nextOffset.current = 0;
    inFlight.current = false;
    setItems([]);
    setTotal(0);
    void request(true);
  }, [resetKey, request]);

  return {
    items,
    total,
    loading,
    error,
    hasMore: items.length < total,
    loadMore: () => void request(false),
    reload: () => {
      generation.current += 1;
      nextOffset.current = 0;
      inFlight.current = false;
      setItems([]);
      void request(true);
    },
  };
}

const identityTrack = (value: ReturnType<typeof toLibraryTrack>) => value;

function useTrackFavoriteOverlay(paged: PagedState<Track>): PagedState<Track> {
  const overrides = useLibraryStore((state) => state.favoriteOverrides);
  const items = useMemo(
    () => paged.items.map((track) => overrides[track.id] === undefined
      ? track
      : { ...track, liked: overrides[track.id] }),
    [overrides, paged.items],
  );
  return useMemo(() => ({ ...paged, items }), [items, paged]);
}

export function usePagedTracks(options: { view?: string; query?: string; sort?: LibrarySort } = {}, pageSize = 160) {
  const { view, query, sort } = options;
  const sortKey = typeof sort === "string" ? sort : JSON.stringify(sort ?? null);
  const fetchPage = useCallback((offset: number, limit: number) =>
    backend.libraryListTracks({ view, query, sort, offset, limit }), [query, sortKey, view]);
  const map = useCallback((track: Parameters<typeof toLibraryTrack>[0]) => identityTrack(toLibraryTrack(track)), []);
  return useTrackFavoriteOverlay(usePagedResource(fetchPage, map, `tracks:${view ?? "tracks"}:${query ?? ""}:${sortKey}`, pageSize));
}

export function usePagedCollectionTracks(source: PlaybackSource, pageSize = 160) {
  const sourceKey = JSON.stringify(source);
  const fetchPage = useCallback((offset: number, limit: number) =>
    backend.libraryListCollectionTracks({ source, offset, limit }), [sourceKey]);
  const map = useCallback((track: Parameters<typeof toLibraryTrack>[0]) => identityTrack(toLibraryTrack(track)), []);
  return useTrackFavoriteOverlay(usePagedResource(fetchPage, map, `collection:${sourceKey}`, pageSize));
}

export function usePagedAlbums(options: { query?: string; sort?: LibrarySort } = {}, pageSize = 80) {
  const { query, sort } = options;
  const sortKey = typeof sort === "string" ? sort : JSON.stringify(sort ?? null);
  const fetchPage = useCallback((offset: number, limit: number) =>
    backend.libraryListAlbums({ query, sort, offset, limit }), [query, sortKey]);
  return usePagedResource(fetchPage, toLibraryAlbum, `albums:${query ?? ""}:${sortKey}`, pageSize);
}

export function usePagedArtists(options: { query?: string; sort?: LibrarySort } = {}, pageSize = 80) {
  const { query, sort } = options;
  const sortKey = typeof sort === "string" ? sort : JSON.stringify(sort ?? null);
  const fetchPage = useCallback((offset: number, limit: number) =>
    backend.libraryListArtists({ query, sort, offset, limit }), [query, sortKey]);
  return usePagedResource(fetchPage, toLibraryArtist, `artists:${query ?? ""}:${sortKey}`, pageSize);
}

export type { PagedState };
