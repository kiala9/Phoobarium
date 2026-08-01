import { useEffect, useState, type CSSProperties } from "react";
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
  artworkUrl?: string | null;
};

type ArtworkRequestEntry = {
  promise: Promise<string | null>;
  expiresAt: number;
};

const artworkRequests = new Map<string, ArtworkRequestEntry>();

export function CoverArt({
  hue,
  title,
  size = "medium",
  circle = false,
  className = "",
  label,
  missing = false,
  trackId,
  artworkUrl,
}: CoverArtProps) {
  const requestedSize = size === "hero" ? 512 : size === "tiny" || size === "small" ? 128 : 256;
  const matchingArtwork =
    artworkUrl?.endsWith(`/${requestedSize}`) ? artworkUrl : null;
  const [resolvedArtwork, setResolvedArtwork] = useState<string | null>(matchingArtwork);
  const [artworkState, setArtworkState] = useState<"loading" | "ready" | "missing">(
    matchingArtwork ? "ready" : trackId ? "loading" : "missing",
  );
  const showMissingCover =
    missing ||
    (size === "hero" &&
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("e2e") === "no-cover");
  const style = {
    "--cover-hue": hue,
    "--cover-hue-2": (hue + 68) % 360,
  } as CSSProperties;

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
    if (!trackId || !/^[a-z0-9-]+$/i.test(trackId)) {
      setResolvedArtwork(null);
      setArtworkState("missing");
      return;
    }
    // Keep the previous bitmap mounted while the new track's artwork is
    // fetched and decoded. Clearing it here made every track change flash the
    // generated placeholder even when both covers were already cached.
    setArtworkState("loading");
    const key = `${trackId}:${requestedSize}`;
    let entry = artworkRequests.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      const nextEntry: ArtworkRequestEntry = {
        expiresAt: Number.POSITIVE_INFINITY,
        promise: Promise.resolve(null),
      };
      nextEntry.promise = backend.getArtwork(trackId, requestedSize).then((url) => {
        nextEntry.expiresAt = url ? Number.POSITIVE_INFINITY : Date.now() + 30_000;
        return url;
      });
      artworkRequests.set(key, nextEntry);
      entry = nextEntry;
    }
    let active = true;
    void entry.promise
      .then((url) => {
        if (!active) return;
        if (!url) {
          setResolvedArtwork(null);
          setArtworkState("missing");
          return;
        }
        const image = new Image();
        const accept = () => {
          if (!active) return;
          setResolvedArtwork(url);
          setArtworkState("ready");
        };
        image.onload = accept;
        image.onerror = () => {
          if (!active) return;
          artworkRequests.delete(key);
          setResolvedArtwork(null);
          setArtworkState("missing");
        };
        image.src = url;
        if (image.complete && image.naturalWidth > 0) accept();
      })
      .catch(() => {
        artworkRequests.delete(key);
        if (active) {
          setResolvedArtwork(null);
          setArtworkState("missing");
        }
      });
    return () => {
      active = false;
    };
  }, [matchingArtwork, requestedSize, showMissingCover, trackId]);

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
          draggable={false}
          onError={() => {
            setResolvedArtwork(null);
            setArtworkState("missing");
          }}
          src={resolvedArtwork}
        />
      )}
      {label && artworkState === "ready" && <span className="cover-art__label">{label}</span>}
    </div>
  );
}
