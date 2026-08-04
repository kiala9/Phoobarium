import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { backend } from "../../services/backend";

type CoverArtProps = {
  hue: number;
  title: string;
  size?: "tiny" | "small" | "medium" | "large" | "hero";
  circle?: boolean;
  className?: string;
  label?: string;
  missing?: boolean;
  trackId?: string;
  albumId?: string;
  artworkTrackIds?: string[];
  artworkUrl?: string | null;
};

type ArtworkRequestEntry = {
  promise: Promise<string | null>;
  expiresAt: number;
};

type AlbumArtworkRequestEntry = ArtworkRequestEntry & {
  candidateTrackIds: Set<string>;
  attemptedTrackIds: Set<string>;
  state: "pending" | "ready" | "missing";
};

const artworkRequests = new Map<string, ArtworkRequestEntry>();
const albumArtworkRequests = new Map<string, AlbumArtworkRequestEntry>();
const TRACK_ARTWORK_CACHE_LIMIT = 192;
const ALBUM_ARTWORK_CACHE_LIMIT = 96;
// Keep only the canonical URL string after request-promise caches are trimmed.
// This lets a known album cover survive an idle/critical reclaim without
// retaining a decoded bitmap or increasing the existing artwork cache budgets.
const albumArtworkHints = new Map<string, string>();
const ALBUM_ARTWORK_HINT_LIMIT = 96;

const normalizePersistedArtworkUrl = (url: string | null | undefined) => {
  if (!url) return null;
  // The application identifier intentionally stayed unchanged during the
  // product rename, so existing libraries can still contain URLs written by
  // the previous custom-protocol host. Translate them at the rendering
  // boundary as well as in the native migration so a running dev WebView
  // recovers immediately through HMR instead of waiting for a Rust restart.
  return url
    .replace(/^http:\/\/foobaka-art\.localhost\//i, "http://phoobarium-art.localhost/")
    .replace(/^foobaka-art:\/\/localhost\//i, "phoobarium-art://localhost/");
};

const artworkUrlAtSize = (url: string | null | undefined, requestedSize: 128 | 256 | 512) => {
  const normalized = normalizePersistedArtworkUrl(url);
  return normalized && /\/(128|256|512)$/.test(normalized)
    ? normalized.replace(/\/(128|256|512)$/, `/${requestedSize}`)
    : null;
};

const rememberAlbumArtworkHint = (albumId: string, artworkUrl: string) => {
  const normalized = normalizePersistedArtworkUrl(artworkUrl);
  if (!normalized || !/\/(128|256|512)$/.test(normalized)) return;
  albumArtworkHints.delete(albumId);
  albumArtworkHints.set(albumId, normalized);
  while (albumArtworkHints.size > ALBUM_ARTWORK_HINT_LIMIT) {
    const oldestKey = albumArtworkHints.keys().next().value as string | undefined;
    if (!oldestKey) break;
    albumArtworkHints.delete(oldestKey);
  }
};

const getAlbumArtworkHint = (albumId: string, requestedSize: 128 | 256 | 512) => {
  const hint = albumArtworkHints.get(albumId);
  if (!hint) return null;
  albumArtworkHints.delete(albumId);
  albumArtworkHints.set(albumId, hint);
  return artworkUrlAtSize(hint, requestedSize);
};

const cacheArtworkRequest = <T extends ArtworkRequestEntry>(
  cache: Map<string, T>,
  key: string,
  entry: T,
  limit: number,
) => {
  // Map insertion order gives us a compact LRU. Keeping every artwork Promise
  // for the lifetime of the WebView made a full-library browse monotonically
  // grow renderer memory even after the corresponding cards were virtualized
  // out of the DOM.
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > limit) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
};

/** Drop the oldest cached artwork promises, keeping `keepRatio` of each LRU. */
export const trimArtworkRequests = (keepRatio: number) => {
  const ratio = Math.min(1, Math.max(0, keepRatio));
  const trim = <T extends ArtworkRequestEntry>(cache: Map<string, T>, limit: number) => {
    const keep = Math.floor(limit * ratio);
    while (cache.size > keep) {
      const oldestKey = cache.keys().next().value as string | undefined;
      if (!oldestKey) break;
      cache.delete(oldestKey);
    }
  };
  trim(artworkRequests, TRACK_ARTWORK_CACHE_LIMIT);
  trim(albumArtworkRequests, ALBUM_ARTWORK_CACHE_LIMIT);
};

export const getArtworkRequestCacheSizes = () => ({
  track: artworkRequests.size,
  album: albumArtworkRequests.size,
});

// Mounted bitmap registry with an always-on viewport window: a cover that
// scrolls more than WINDOW_MARGIN past the viewport gets its src detached so
// WebView2 can release the decoded surface immediately, and the shared
// observer re-attaches it (a cheap re-decode from the short-lived memory
// cache) when it comes back. Decoded-cover memory stays proportional to the
// visible window instead of growing with scroll distance; the trade-off is
// an occasional re-decode when scrolling back, which is cheap for local
// 128px thumbnails.
const WINDOW_MARGIN = "300px";
const liveImages = new Set<HTMLImageElement>();
const detachedImages = new Map<HTMLImageElement, string>();

const windowedImage: IntersectionObserverCallback = (entries) => {
  for (const entry of entries) {
    const image = entry.target as HTMLImageElement;
    if (entry.isIntersecting) {
      const url = detachedImages.get(image);
      if (!url) continue;
      // React may already have re-rendered a fresher src; only restore an
      // element that is still detached.
      if (!image.getAttribute("src")) image.src = url;
      detachedImages.delete(image);
      continue;
    }
    const url = image.currentSrc || image.src;
    if (!url) continue;
    detachedImages.set(image, url);
    image.removeAttribute("src");
  }
};

const windowObserver =
  typeof IntersectionObserver === "undefined"
    ? null
    : new IntersectionObserver(windowedImage, { rootMargin: WINDOW_MARGIN });

export const getMountedArtworkCount = () => liveImages.size;

const rememberAlbumArtwork = (
  albumId: string,
  requestedSize: 128 | 256 | 512,
  artworkUrl: string,
) => {
  rememberAlbumArtworkHint(albumId, artworkUrl);
  const key = `${albumId}:${requestedSize}`;
  const current = albumArtworkRequests.get(key);
  const entry: AlbumArtworkRequestEntry = {
    candidateTrackIds: current?.candidateTrackIds ?? new Set(),
    attemptedTrackIds: current?.attemptedTrackIds ?? new Set(),
    expiresAt: Number.POSITIVE_INFINITY,
    promise: Promise.resolve(artworkUrl),
    state: "ready",
  };
  cacheArtworkRequest(albumArtworkRequests, key, entry, ALBUM_ARTWORK_CACHE_LIMIT);
};

const requestTrackArtwork = (trackId: string, requestedSize: 128 | 256 | 512) => {
  const key = `${trackId}:${requestedSize}`;
  let entry = artworkRequests.get(key);
  if (entry && entry.expiresAt > Date.now()) {
    cacheArtworkRequest(artworkRequests, key, entry, TRACK_ARTWORK_CACHE_LIMIT);
    return entry.promise;
  }
  const nextEntry: ArtworkRequestEntry = {
    expiresAt: Number.POSITIVE_INFINITY,
    promise: Promise.resolve(null),
  };
  nextEntry.promise = backend.getArtwork(trackId, requestedSize).then((url) => {
      if (!url) {
        nextEntry.expiresAt = Date.now() + 30_000;
        return null;
      }
      // The custom protocol already serves immutable local WebP thumbnails.
      // Let the mounted <img decoding="async"> own decoding; preloading every
      // virtualized cover through a second off-DOM Image pinned decoded-image
      // cache entries after the card itself had left the viewport.
      nextEntry.expiresAt = Number.POSITIVE_INFINITY;
      return url;
    });
  cacheArtworkRequest(artworkRequests, key, nextEntry, TRACK_ARTWORK_CACHE_LIMIT);
  return nextEntry.promise;
};

const requestAlbumArtwork = (albumId: string, candidateTrackIds: string[], requestedSize: 128 | 256 | 512) => {
  const key = `${albumId}:${requestedSize}`;
  let entry = albumArtworkRequests.get(key);
  const nextCandidates = candidateTrackIds.filter((id) => /^[a-z0-9-]+$/i.test(id));
  if (entry) {
    nextCandidates.forEach((candidate) => entry?.candidateTrackIds.add(candidate));
  }
  if (entry?.state === "ready" && entry.expiresAt > Date.now()) {
    cacheArtworkRequest(albumArtworkRequests, key, entry, ALBUM_ARTWORK_CACHE_LIMIT);
    return entry.promise;
  }
  const hintedArtwork = getAlbumArtworkHint(albumId, requestedSize);
  if (hintedArtwork) {
    const hintedEntry: AlbumArtworkRequestEntry = {
      candidateTrackIds: entry?.candidateTrackIds ?? new Set(nextCandidates),
      attemptedTrackIds: entry?.attemptedTrackIds ?? new Set(),
      expiresAt: Number.POSITIVE_INFINITY,
      promise: Promise.resolve(hintedArtwork),
      state: "ready",
    };
    cacheArtworkRequest(albumArtworkRequests, key, hintedEntry, ALBUM_ARTWORK_CACHE_LIMIT);
    return hintedEntry.promise;
  }
  const hasUnattemptedCandidate = entry
    ? [...entry.candidateTrackIds].some((candidate) => !entry?.attemptedTrackIds.has(candidate))
    : nextCandidates.length > 0;
  if (entry && entry.expiresAt > Date.now() && (entry.state !== "missing" || !hasUnattemptedCandidate)) {
    cacheArtworkRequest(albumArtworkRequests, key, entry, ALBUM_ARTWORK_CACHE_LIMIT);
    return entry.promise;
  }
  const nextEntry: AlbumArtworkRequestEntry = entry ?? {
    candidateTrackIds: new Set(nextCandidates),
    attemptedTrackIds: new Set(),
    expiresAt: Number.POSITIVE_INFINITY,
    promise: Promise.resolve(null),
    state: "pending",
  };
  nextCandidates.forEach((candidate) => nextEntry.candidateTrackIds.add(candidate));
  nextEntry.expiresAt = Number.POSITIVE_INFINITY;
  nextEntry.state = "pending";
  nextEntry.promise = (async () => {
      // Candidate sets are shared by all visible rows from this album. Calls
      // made while the first RPC is awaiting can contribute later tracks, so a
      // cover embedded in any sibling song becomes the canonical album cover.
      let yieldedForSiblings = false;
      while (true) {
        const canonicalEntry = albumArtworkRequests.get(key);
        if (canonicalEntry !== nextEntry && canonicalEntry?.state === "ready") {
          return canonicalEntry.promise;
        }
        let candidate = [...nextEntry.candidateTrackIds]
          .find((trackId) => !nextEntry.attemptedTrackIds.has(trackId));
        if (!candidate && !yieldedForSiblings) {
          // Sibling cards fire their requests one fling-delay apart; give the
          // next macrotask a chance to contribute its candidate before
          // declaring the album missing.
          yieldedForSiblings = true;
          await new Promise((resolve) => {
            setTimeout(resolve, 0);
          });
          candidate = [...nextEntry.candidateTrackIds]
            .find((trackId) => !nextEntry.attemptedTrackIds.has(trackId));
        }
        if (!candidate) break;
        nextEntry.attemptedTrackIds.add(candidate);
        try {
          const url = await requestTrackArtwork(candidate, requestedSize);
          if (url) {
            rememberAlbumArtworkHint(albumId, url);
            nextEntry.expiresAt = Number.POSITIVE_INFINITY;
            nextEntry.state = "ready";
            return url;
          }
        } catch {
          // Try the next stable album candidate.
        }
      }
      const canonicalEntry = albumArtworkRequests.get(key);
      if (canonicalEntry !== nextEntry && canonicalEntry?.state === "ready") {
        return canonicalEntry.promise;
      }
      nextEntry.expiresAt = Date.now() + 30_000;
      nextEntry.state = "missing";
      return null;
    })();
  cacheArtworkRequest(albumArtworkRequests, key, nextEntry, ALBUM_ARTWORK_CACHE_LIMIT);
  return nextEntry.promise;
};

export function CoverArt({
  hue,
  title,
  size = "medium",
  circle = false,
  className = "",
  label,
  missing = false,
  trackId,
  albumId,
  artworkTrackIds,
  artworkUrl,
}: CoverArtProps) {
  // Grid cards settle for 128px thumbs: a 256px bitmap costs 4x the decoded
  // memory, and with a multi-thousand-track library the grid is by far the
  // largest producer of decoded surfaces while scrolling.
  const requestedSize = size === "hero" ? 512 : size === "large" ? 256 : 128;
  // Cover URLs carry their size as the last path segment and every cached
  // cover exists in all three sizes, so rewriting the segment is safe and
  // lets album/artist cards reuse the payload URL without an invoke.
  const matchingArtwork = artworkUrlAtSize(artworkUrl, requestedSize);
  const [resolvedArtwork, setResolvedArtwork] = useState<string | null>(matchingArtwork);
  const [artworkState, setArtworkState] = useState<"loading" | "ready" | "missing">(
    matchingArtwork ? "ready" : trackId ? "loading" : "missing",
  );
  const imageRef = useRef<HTMLImageElement>(null);
  const showMissingCover =
    missing ||
    (size === "hero" &&
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("e2e") === "no-cover");
  const style = {
    "--cover-hue": hue,
    "--cover-hue-2": (hue + 68) % 360,
  } as CSSProperties;

  useLayoutEffect(() => {
    // Layout effects for every visible card run before passive fetch effects.
    // Seed the shared album entry first so rows without embedded art reuse a
    // sibling's already-known cover instead of each rendering a placeholder.
    if (albumId && matchingArtwork) rememberAlbumArtwork(albumId, requestedSize, matchingArtwork);
  }, [albumId, matchingArtwork, requestedSize]);

  useEffect(() => () => {
    // WebView2 can retain decoded image surfaces after a virtualized card has
    // left the DOM. Detaching the resource before unmount gives the renderer an
    // explicit release point instead of waiting for a later memory-pressure GC.
    imageRef.current?.removeAttribute("src");
  }, []);

  useEffect(() => {
    const image = imageRef.current;
    if (!image || !resolvedArtwork) return undefined;
    liveImages.add(image);
    // The hero cover is the home page centerpiece; re-decoding it would
    // flicker, so it never gets windowed out.
    if (size !== "hero") windowObserver?.observe(image);
    return () => {
      liveImages.delete(image);
      detachedImages.delete(image);
      windowObserver?.unobserve(image);
    };
  }, [resolvedArtwork, size]);

  useEffect(() => {
    if (showMissingCover) {
      setResolvedArtwork(null);
      setArtworkState("missing");
      return;
    }
    if (matchingArtwork) {
      setResolvedArtwork(matchingArtwork);
      setArtworkState("ready");
      return;
    }
    const candidateTrackIds = artworkTrackIds?.length ? artworkTrackIds : trackId ? [trackId] : [];
    if ((!albumId && !trackId) || candidateTrackIds.length === 0) {
      setResolvedArtwork(null);
      setArtworkState("missing");
      return;
    }
    // Keep the previous bitmap mounted while the new track's artwork is
    // fetched and decoded. Clearing it here made every track change flash the
    // generated placeholder even when both covers were already cached.
    setArtworkState("loading");
    let active = true;
    // Fling guard: a card that unmounts within 150 ms (fast scrolling) never
    // issues a request, so a quick pass through a large grid decodes nothing
    // and only shows the gradient placeholder.
    const requestTimer = window.setTimeout(() => {
      const request = albumId
        ? requestAlbumArtwork(albumId, candidateTrackIds, requestedSize)
        : trackId && /^[a-z0-9-]+$/i.test(trackId)
          ? requestTrackArtwork(trackId, requestedSize)
          : Promise.resolve(null);
      void request
        .then((url) => {
          if (!active) return;
          if (!url) {
            setResolvedArtwork(null);
            setArtworkState("missing");
            return;
          }
          setResolvedArtwork(url);
          setArtworkState("ready");
        })
        .catch(() => {
          if (active) {
            setResolvedArtwork(null);
            setArtworkState("missing");
          }
        });
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(requestTimer);
    };
  }, [albumId, artworkTrackIds, matchingArtwork, requestedSize, showMissingCover, trackId]);

  return (
    <div
      aria-label={artworkState === "missing" || showMissingCover ? `${title} 暂无封面` : `${title} 封面`}
      className={`cover-art cover-art--${size} ${circle ? "cover-art--circle" : ""} ${artworkState === "loading" ? "cover-art--loading" : ""} ${artworkState === "missing" || showMissingCover ? "cover-art--missing" : ""} ${className}`}
      role="img"
      style={style}
    >
      {(artworkState === "missing" || showMissingCover) && (
        <span aria-hidden="true" className="cover-art__missing" data-testid={showMissingCover ? "no-cover-state" : undefined}>
          <span>{title.trim().slice(0, 2).toLocaleUpperCase() || "—"}</span>
          <small>PHOOBARIUM</small>
        </span>
      )}
      {!showMissingCover && artworkState !== "missing" && resolvedArtwork && (
        <img
          alt=""
          className="cover-art__image"
          decoding="async"
          draggable={false}
          loading={size === "hero" ? "eager" : "lazy"}
          onError={() => {
            setResolvedArtwork(null);
            setArtworkState("missing");
          }}
          ref={imageRef}
          src={resolvedArtwork}
        />
      )}
      {label && artworkState === "ready" && <span className="cover-art__label">{label}</span>}
    </div>
  );
}
