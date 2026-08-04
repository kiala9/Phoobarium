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
  ensureLoadedThrough: (index: number) => Promise<boolean>;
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
  const loadedCount = useRef(0);
  const totalCount = useRef(0);
  const inFlight = useRef<Promise<boolean> | null>(null);

  const request = useCallback((reset = false, requestedLimit = pageSize): Promise<boolean> => {
    if (inFlight.current) return inFlight.current;
    const token = generation.current;
    const offset = reset ? 0 : nextOffset.current;
    const limit = Math.min(500, Math.max(1, requestedLimit));
    setLoading(true);
    setError(null);
    const promise = (async () => {
      try {
        const page = await fetchPage(offset, limit);
        if (token !== generation.current) return false;
        const mapped = page.items.map(map);
        const nextLength = reset ? mapped.length : loadedCount.current + mapped.length;
        setItems((current) => reset ? mapped : [...current, ...mapped]);
        setTotal(page.total);
        loadedCount.current = nextLength;
        totalCount.current = page.total;
        nextOffset.current = page.offset + page.items.length;
        return true;
      } catch (cause) {
        if (token === generation.current) setError(describeBackendError(cause));
        return false;
      } finally {
        if (token === generation.current) setLoading(false);
      }
    })();
    inFlight.current = promise;
    void promise.finally(() => {
      if (inFlight.current === promise) inFlight.current = null;
    });
    return promise;
  }, [fetchPage, map, pageSize]);

  const ensureLoadedThrough = useCallback(async (index: number): Promise<boolean> => {
    const target = Math.max(0, Math.floor(index));
    let attempts = 0;
    while (loadedCount.current <= target && attempts < 32) {
      if (totalCount.current > 0 && loadedCount.current >= totalCount.current) break;
      const before = loadedCount.current;
      const remaining = target + 1 - loadedCount.current;
      const loaded = await request(false, Math.max(pageSize, Math.min(500, remaining)));
      attempts += 1;
      if (!loaded) break;
      if (loadedCount.current === before) break;
    }
    return loadedCount.current > target || (totalCount.current > 0 && loadedCount.current >= totalCount.current);
  }, [pageSize, request]);

  useEffect(() => {
    generation.current += 1;
    nextOffset.current = 0;
    loadedCount.current = 0;
    totalCount.current = 0;
    inFlight.current = null;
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
    ensureLoadedThrough,
    reload: () => {
      generation.current += 1;
      nextOffset.current = 0;
      loadedCount.current = 0;
      totalCount.current = 0;
      inFlight.current = null;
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
