import { useEffect, useMemo, useRef, useState } from "react";
import { lyrics as previewLyrics } from "../../data/library";
import { parseLrc, type LrcLine } from "../../lib/lrc";
import { backend, isTauriBackend } from "../../services/backend";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { Icon } from "../ui/Icon";
import { MenuButton } from "../ui/MenuSurface";

type DisplayLine = LrcLine & { key: string };

const formatTime = (timeMs: number) => {
  const total = Math.max(0, Math.floor(timeMs / 1_000));
  return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, "0")}`;
};

const previewLines: DisplayLine[] = previewLyrics.map((item, index) => {
  const [minutes, seconds] = item.time.split(":").map(Number);
  return {
    key: `preview-${index}`,
    timeMs: (minutes * 60 + seconds) * 1_000,
    text: item.line,
  };
});

export function LyricsDrawer() {
  const previewMode = !isTauriBackend();
  const open = usePlayerStore((state) => state.lyricsOpen);
  const track = usePlayerStore((state) => state.currentTrack);
  const progress = usePlayerStore((state) => state.progress);
  const [lines, setLines] = useState<DisplayLine[]>(() => previewMode ? previewLines : []);
  const [source, setSource] = useState<string | null>(previewMode ? "Phoobarium 预览" : null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const [fontSize, setFontSize] = useState(24);
  const [offsetMs, setOffsetMs] = useState(0);
  const [reloadToken, setReloadToken] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const manualUntil = useRef(0);
  const resumeTimer = useRef<number | null>(null);
  const requestSerial = useRef(0);

  useEffect(() => {
    if (!open) return;
    const requestId = ++requestSerial.current;
    const requestedTrackId = track.id;
    let active = true;
    setLoadError(false);
    if (previewMode) {
      setLines(previewLines);
      setSource("Phoobarium 预览");
      setLoading(false);
      // Browser screenshots use deterministic fixture lyrics. Avoid a second
      // async assignment of the same lines, which would retrigger automatic
      // centering midway through visual capture.
      return () => {
        active = false;
      };
    } else {
      lineRefs.current = [];
      // Clear the previous track immediately. Keeping it visible until the new
      // request resolves makes unrelated lyrics appear under the new title.
      setLines([]);
      setSource(null);
      setLoading(true);
    }
    void backend
      .getLyrics(requestedTrackId)
      .then((payload) => {
        if (!active || requestSerial.current !== requestId || payload.trackId !== requestedTrackId) return;
        if (payload.source === "browser-preview") {
          setLines(previewLines);
          setSource("Phoobarium 预览");
          setLoading(false);
          return;
        }
        const text = payload.text?.trim();
        if (!text) {
          setLines([]);
          setSource(null);
          setLoading(false);
          return;
        }
        const parsed = parseLrc(text);
        const next =
          parsed.lines.length > 0
            ? parsed.lines.map((line, index) => ({ ...line, key: `${line.timeMs}-${index}` }))
            : text
                .split(/\r?\n/)
                .map((text) => text.trim())
                .filter(Boolean)
                .map((text, index) => ({ key: `plain-${index}`, timeMs: -1, text }));
        setLines(next);
        setSource(payload.source ?? "本地歌词");
        setLoading(false);
      })
      .catch(() => {
        if (!active || requestSerial.current !== requestId) return;
        setLines(previewMode ? previewLines : []);
      setSource(previewMode ? "Phoobarium 预览" : null);
        setLoadError(!previewMode);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, reloadToken, track.id]);

  const positionMs = progress * track.seconds * 1_000;
  const currentIndex = useMemo(() => {
    if (lines.length === 0 || lines[0].timeMs < 0) return -1;
    let current = 0;
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index].timeMs <= positionMs + offsetMs) current = index;
      else break;
    }
    return current;
  }, [lines, offsetMs, positionMs]);

  const followCurrent = () => {
    if (currentIndex < 0) return;
    const deterministicCapture = new URLSearchParams(window.location.search).has("e2e");
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    lineRefs.current[currentIndex]?.scrollIntoView({
      behavior: deterministicCapture || reduceMotion ? "auto" : "smooth",
      block: "center",
    });
  };

  useEffect(() => {
    if (!open || !autoFollow || Date.now() < manualUntil.current) return;
    followCurrent();
  }, [autoFollow, currentIndex, open]);

  const pauseFollowing = () => {
    manualUntil.current = Date.now() + 4_000;
    if (resumeTimer.current !== null) window.clearTimeout(resumeTimer.current);
    resumeTimer.current = window.setTimeout(() => {
      manualUntil.current = 0;
      followCurrent();
    }, 4_000);
  };

  useEffect(
    () => () => {
      if (resumeTimer.current !== null) window.clearTimeout(resumeTimer.current);
    },
    [],
  );

  if (!open) return null;
  const closeAndFocusToggle = () => {
    playerActions.closeLyrics();
    window.requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-testid='lyrics-toggle']")?.focus());
  };

  return (
    <aside aria-labelledby="lyrics-drawer-title" className="drawer lyrics-drawer" data-testid="lyrics-drawer" id="lyrics-drawer">
      <div className="drawer__header lyrics-drawer__header">
        <div>
          <span className="eyebrow">正在播放</span>
          <h2 id="lyrics-drawer-title">{track.title}</h2>
          <p>{track.artist} · {track.album}</p>
        </div>
        <button aria-label="关闭歌词" className="icon-button" onClick={closeAndFocusToggle}>
          <Icon name="x" size={18} />
        </button>
      </div>
      <div
        className="lyrics-lines"
        onPointerDown={pauseFollowing}
        onWheel={pauseFollowing}
        ref={containerRef}
        style={{ "--lyrics-font-size": `${fontSize}px` } as React.CSSProperties}
      >
        {lines.length > 0 ? (
          lines.map((item, index) => (
            <button
              className={index === currentIndex ? "lyric-line is-current" : "lyric-line"}
              key={item.key}
              onClick={() => {
                if (item.timeMs >= 0) {
                  playerActions.setProgress(item.timeMs / Math.max(1, track.seconds * 1_000), "lyrics");
                }
              }}
              ref={(element) => {
                lineRefs.current[index] = element;
              }}
            >
              <span>{item.text}</span>
              {item.timeMs >= 0 && <time>{formatTime(item.timeMs)}</time>}
            </button>
          ))
        ) : (
          <div className="lyrics-empty">{loading ? "正在查找本地歌词…" : loadError ? "歌词读取失败，可从歌词选项重新载入" : "这首歌暂时没有本地歌词"}</div>
        )}
      </div>
      <div className="lyrics-drawer__footer">
        <MenuButton
          ariaLabel="歌词选项"
          className="lyrics-options-button"
          items={[
            { id: "follow", label: "自动跟随", checked: autoFollow, onSelect: () => setAutoFollow((value) => !value) },
            { id: "font-small", label: "小号歌词", checked: fontSize === 20, separatorBefore: true, onSelect: () => setFontSize(20) },
            { id: "font-normal", label: "标准歌词", checked: fontSize === 24, onSelect: () => setFontSize(24) },
            { id: "font-large", label: "大号歌词", checked: fontSize === 30, onSelect: () => setFontSize(30) },
            { id: "offset-minus", label: "歌词提前 0.5 秒", shortcut: `${(offsetMs / 1_000).toFixed(1)}s`, separatorBefore: true, onSelect: () => setOffsetMs((value) => value - 500) },
            { id: "offset-plus", label: "歌词延后 0.5 秒", onSelect: () => setOffsetMs((value) => value + 500) },
            { id: "offset-reset", label: "重置时间偏移", disabled: offsetMs === 0, onSelect: () => setOffsetMs(0) },
            { id: "reload", label: "重新载入歌词", icon: "repeat", separatorBefore: true, onSelect: () => setReloadToken((value) => value + 1) },
          ]}
        ><Icon name="more" size={18} /> 歌词选项</MenuButton>
        <span>{loading ? "正在查找本地歌词…" : loadError ? "歌词读取失败" : source ? `歌词来自 ${source}` : "未找到本地歌词"}{offsetMs !== 0 ? ` · 偏移 ${offsetMs > 0 ? "+" : ""}${(offsetMs / 1_000).toFixed(1)}s` : ""}</span>
      </div>
    </aside>
  );
}
