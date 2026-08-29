import { useEffect, useLayoutEffect, useRef, useState, type SVGProps } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../components/ui/Icon";
import type { PlaybackOrder, PlayerSnapshot } from "../services/backend";
import "./tray.css";

const EMPTY_TITLE = "未在播放";
const EMPTY_ARTIST = "添加媒体目录后开始播放";

type TrayPopupContext = { mainVisible: boolean };

const normalizeArtworkUrl = (url: string | null | undefined) => {
  if (!url) return null;
  // Same translation as the main window: libraries written before the product
  // rename can still carry the old custom-protocol host.
  const normalized = url
    .replace(/^http:\/\/foobaka-art\.localhost\//i, "http://phoobarium-art.localhost/")
    .replace(/^foobaka-art:\/\/localhost\//i, "phoobarium-art://localhost/");
  return /\/(128|256|512)$/.test(normalized)
    ? normalized.replace(/\/(128|256|512)$/, "/256")
    : normalized;
};

const nextPlaybackOrder = (snapshot: PlayerSnapshot): PlaybackOrder | null => {
  const orders = snapshot.availablePlaybackOrders ?? [];
  if (orders.length < 2) return null;
  const index = orders.findIndex((order) => order.id === snapshot.activePlaybackOrder?.id);
  return orders[(index + 1) % orders.length];
};

const orderIcon = (order: PlaybackOrder | null | undefined) => {
  const label = `${order?.id ?? ""} ${order?.name ?? ""}`.toLowerCase();
  if (label.includes("shuffle") || label.includes("随机")) return "shuffle" as const;
  if (label.includes("repeat") || label.includes("loop") || label.includes("循环")) {
    return "repeat" as const;
  }
  return "queue" as const;
};

const sendPlayerCommand = (type: string) => {
  invoke("player_command", { command: { type } }).catch(() => undefined);
};

/** Stroke-style glyph matching the shared Icon component, for the rows that
 * have no entry in its name set. */
const RowGlyph = ({
  children,
  size = 17,
  ...props
}: SVGProps<SVGSVGElement> & { size?: number }) => (
  <svg
    aria-hidden="true"
    fill="none"
    height={size}
    viewBox="0 0 24 24"
    width={size}
    stroke="currentColor"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth="1.7"
    {...props}
  >
    {children}
  </svg>
);

export default function TrayPopup() {
  const [snapshot, setSnapshot] = useState<PlayerSnapshot | null>(null);
  const [mainVisible, setMainVisible] = useState(true);
  const [artFailed, setArtFailed] = useState(false);
  const [marquee, setMarquee] = useState(false);
  const titleBoxRef = useRef<HTMLDivElement>(null);

  const track = snapshot?.track ?? null;
  const trackId = track?.id ?? null;
  const title = track?.title?.trim() || EMPTY_TITLE;
  const artist = track?.artist?.trim() || EMPTY_ARTIST;
  const playing = snapshot?.status === "playing";
  const activeOrder = snapshot?.activePlaybackOrder ?? null;

  useEffect(() => {
    let cancelled = false;
    const refreshContext = () => {
      invoke<TrayPopupContext>("tray_popup_get_context")
        .then((context) => {
          if (!cancelled) setMainVisible(context.mainVisible);
        })
        .catch(() => undefined);
    };
    invoke<PlayerSnapshot>("player_get_state")
      .then((state) => {
        if (!cancelled) setSnapshot(state);
      })
      .catch(() => undefined);
    refreshContext();
    const unlistenState = listen<PlayerSnapshot>("player-state", (event) => {
      setSnapshot(event.payload);
    });
    // The panel window stays alive hidden, so refresh the show/hide row each
    // time it regains focus instead of trusting state from the last opening.
    const unlistenFocus = getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (focused) refreshContext();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") void getCurrentWindow().hide();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelled = true;
      unlistenState.then((unlisten) => unlisten());
      unlistenFocus.then((unlisten) => unlisten());
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Resolve the cover the same way CoverArt does: use the snapshot's
  // artworkUrl when present, otherwise ask the artwork cache by track id —
  // Bridge player snapshots do not carry artworkUrl even when art exists.
  const snapshotArtworkUrl = track?.artworkUrl ?? null;
  const [resolvedArtwork, setResolvedArtwork] = useState<string | null>(null);
  useEffect(() => {
    setArtFailed(false);
    const direct = normalizeArtworkUrl(snapshotArtworkUrl);
    if (direct || !trackId) {
      setResolvedArtwork(direct);
      return;
    }
    let cancelled = false;
    invoke<string | null>("get_artwork", { trackId, size: 256 })
      .then((url) => {
        if (!cancelled) setResolvedArtwork(url);
      })
      .catch(() => {
        if (!cancelled) setResolvedArtwork(null);
      });
    return () => {
      cancelled = true;
    };
  }, [trackId, snapshotArtworkUrl]);

  useLayoutEffect(() => {
    const box = titleBoxRef.current;
    if (!box) return;
    setMarquee(box.scrollWidth > box.clientWidth + 2);
  }, [title]);

  const togglePlay = () => {
    // Flip immediately for responsiveness; the next player-state broadcast
    // (local emit or Bridge callback) reconciles the real status.
    setSnapshot((current) =>
      current
        ? { ...current, status: current.status === "playing" ? "paused" : "playing" }
        : current,
    );
    sendPlayerCommand("toggle");
  };

  const toggleFavorite = () => {
    if (!track) return;
    const favorite = !track.favorite;
    setSnapshot((current) =>
      current?.track ? { ...current, track: { ...current.track, favorite } } : current,
    );
    invoke("library_set_favorite", { trackId: track.id, favorite }).catch(() => undefined);
  };

  const cycleOrder = () => {
    if (!snapshot) return;
    const next = nextPlaybackOrder(snapshot);
    if (!next) return;
    setSnapshot({ ...snapshot, activePlaybackOrder: next });
    invoke("player_set_playback_order", { orderId: next.id }).catch(() => undefined);
  };

  const runAction = (action: "show" | "hide" | "quit") => {
    invoke("tray_popup_action", { action }).catch(() => undefined);
  };

  const artwork = artFailed ? null : resolvedArtwork;
  const orderAvailable = (snapshot?.availablePlaybackOrders?.length ?? 0) > 1;

  return (
    <div className="tray-root">
      <div className="tray-card">
        <div className="tray-now-playing">
          <div className="tray-art" aria-hidden="true">
            {artwork ? (
              <img src={artwork} alt="" draggable={false} onError={() => setArtFailed(true)} />
            ) : (
              <div className="tray-art-fallback">
                <Icon name="music" size={22} />
              </div>
            )}
          </div>
          <div className="tray-meta">
            <div className={`tray-title${marquee ? " tray-title--marquee" : ""}`} ref={titleBoxRef}>
              <span>{title}</span>
              {marquee ? <span aria-hidden="true">{title}</span> : null}
            </div>
            <div className="tray-artist" title={artist}>
              {artist}
            </div>
          </div>
        </div>

        <div className="tray-transport">
          <button type="button" aria-label="上一曲" onClick={() => sendPlayerCommand("previous")}>
            <Icon name="previous" size={20} />
          </button>
          <button
            type="button"
            className="tray-play"
            aria-label={playing ? "暂停" : "播放"}
            onClick={togglePlay}
          >
            <Icon name={playing ? "pause" : "play"} size={21} />
          </button>
          <button type="button" aria-label="下一曲" onClick={() => sendPlayerCommand("next")}>
            <Icon name="next" size={20} />
          </button>
          <button
            type="button"
            className={`tray-heart${track?.favorite ? " tray-heart--active" : ""}`}
            aria-label="喜欢"
            aria-pressed={track?.favorite ?? false}
            disabled={!track}
            onClick={toggleFavorite}
          >
            <Icon name="heart" size={19} />
          </button>
        </div>

        {orderAvailable ? (
          <>
            <div className="tray-divider" />
            <button type="button" className="tray-row" onClick={cycleOrder}>
              <Icon name={orderIcon(activeOrder)} size={16} />
              <span className="tray-row__label">播放顺序</span>
              <span className="tray-row__value">{activeOrder?.name ?? "默认"}</span>
            </button>
          </>
        ) : null}

        <div className="tray-divider" />
        <button
          type="button"
          className="tray-row"
          onClick={() => runAction(mainVisible ? "hide" : "show")}
        >
          {mainVisible ? (
            <RowGlyph>
              <path d="M12 4v9m0 0 4-4m-4 4-4-4" />
              <path d="M4 17v1.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V17" />
            </RowGlyph>
          ) : (
            <Icon name="maximize" size={16} />
          )}
          <span className="tray-row__label">{mainVisible ? "隐藏到托盘" : "显示 Phoobarium"}</span>
        </button>
        <button type="button" className="tray-row" onClick={() => runAction("quit")}>
          <RowGlyph>
            <path d="M12 3v8" />
            <path d="M6.3 6.3a8 8 0 1 0 11.4 0" />
          </RowGlyph>
          <span className="tray-row__label">退出</span>
        </button>
      </div>
    </div>
  );
}
