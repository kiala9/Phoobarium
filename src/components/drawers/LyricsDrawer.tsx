import { useEffect, useMemo, useRef, useState } from "react";
import { lyrics as previewLyrics } from "../../data/library";
import { parseLrc, type LrcLine } from "../../lib/lrc";
import { backend } from "../../services/backend";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { Icon } from "../ui/Icon";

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
  const open = usePlayerStore((state) => state.lyricsOpen);
  const track = usePlayerStore((state) => state.currentTrack);
  const progress = usePlayerStore((state) => state.progress);
  const [lines, setLines] = useState<DisplayLine[]>(previewLines);
  const [source, setSource] = useState("Foobaka 匹配");
  const containerRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const manualUntil = useRef(0);
  const resumeTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void backend
      .getLyrics(track.id)
      .then((payload) => {
        if (!active || !payload.text || payload.source === "browser-preview") return;
        const parsed = parseLrc(payload.text);
        const next =
          parsed.lines.length > 0
            ? parsed.lines.map((line, index) => ({ ...line, key: `${line.timeMs}-${index}` }))
            : payload.text
                .split(/\r?\n/)
                .map((text) => text.trim())
                .filter(Boolean)
                .map((text, index) => ({ key: `plain-${index}`, timeMs: -1, text }));
        setLines(next);
        setSource(payload.source ?? "本地歌词");
      })
      .catch(() => {
        if (active) {
          setLines(previewLines);
          setSource("Foobaka 预览");
        }
      });
    return () => {
      active = false;
    };
  }, [open, track.id]);

  const positionMs = progress * track.seconds * 1_000;
  const currentIndex = useMemo(() => {
    if (lines.length === 0 || lines[0].timeMs < 0) return -1;
    let current = 0;
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index].timeMs <= positionMs) current = index;
      else break;
    }
    return current;
  }, [lines, positionMs]);

  const followCurrent = () => {
    if (currentIndex < 0) return;
    lineRefs.current[currentIndex]?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  useEffect(() => {
    if (!open || Date.now() < manualUntil.current) return;
    followCurrent();
  }, [currentIndex, open]);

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

  return (
    <aside className="drawer lyrics-drawer" data-testid="lyrics-drawer">
      <div className="lyrics-drawer__backdrop" />
      <div className="drawer__header lyrics-drawer__header">
        <div>
          <span className="eyebrow">正在播放</span>
          <h2>{track.title}</h2>
          <p>{track.artist} · {track.album}</p>
        </div>
        <button aria-label="关闭歌词" className="icon-button" onClick={playerActions.toggleLyrics}>
          <Icon name="x" size={18} />
        </button>
      </div>
      <div
        className="lyrics-lines"
        onPointerDown={pauseFollowing}
        onWheel={pauseFollowing}
        ref={containerRef}
      >
        {lines.length > 0 ? (
          lines.map((item, index) => (
            <button
              className={index === currentIndex ? "lyric-line is-current" : "lyric-line"}
              key={item.key}
              onClick={() => {
                if (item.timeMs >= 0) {
                  playerActions.setProgress(item.timeMs / Math.max(1, track.seconds * 1_000));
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
          <div className="lyrics-empty">这首歌暂时没有本地歌词</div>
        )}
      </div>
      <div className="lyrics-drawer__footer">
        <button><Icon name="more" size={18} /> 歌词选项</button>
        <span>歌词来自 {source}</span>
      </div>
    </aside>
  );
}
