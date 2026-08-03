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

// Mounted bitmap registry. The memory governor dispatches
// `foobaka:release-artwork` under critical pressure; every offscreen <img>
// then detaches its src so WebView2 can release the decoded surface, and the
// shared IntersectionObserver re-attaches it when the card scrolls back in.
const liveImages = new Set<HTMLImageElement>();
const detachedImages = new Map<HTMLImageElement, string>();

const restoreDetachedImage: IntersectionObserverCallback = (entries, observer) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const image = entry.target as HTMLImageElement;
    const url = detachedImages.get(image);
    observer.unobserve(image);
    if (!url) continue;
    // React may already have re-rendered a fresher src; only restore an
    // element that is still detached.
    if (!image.getAttribute("src")) image.src = url;
    detachedImages.delete(image);
  }
};

const viewportObserver =
  typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(restoreDetachedImage);

export const getMountedArtworkCount = () => liveImages.size;

if (typeof window !== "undefined") {
  window.addEventListener("foobaka:release-artwork", () => {
    // Without an IntersectionObserver there is no way to notice the image
    // scrolling back in, so keep bitmaps attached in that environment.
    if (!viewportObserver) return;
    for (const image of liveImages) {
      if (!image.isConnected) {
        liveImages.delete(image);
        continue;
      }
      const url = image.currentSrc || image.src;
      if (!url) continue;
      const rect = image.getBoundingClientRect();
      const offscreen =
        rect.bottom <= 0 ||
        rect.top >= window.innerHeight ||
        rect.right <= 0 ||
        rect.left >= window.innerWidth;
      if (!offscreen) continue;
      detachedImages.set(image, url);
      image.removeAttribute("src");
      viewportObserver.observe(image);
    }
  });
}

const rememberAlbumArtwork = (
  albumId: string,
  requestedSize: 128 | 256 | 512,
  artworkUrl: string,
) => {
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
  const matchingArtwork =
    artworkUrl && /\/(128|256|512)$/.test(artworkUrl)
      ? artworkUrl.replace(/\/(128|256|512)$/, `/${requestedSize}`)
      : null;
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
    return () => {
      liveImages.delete(image);
      detachedImages.delete(image);
      viewportObserver?.unobserve(image);
    };
  }, [resolvedArtwork]);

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
          <small>FOOBAKA</small>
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
