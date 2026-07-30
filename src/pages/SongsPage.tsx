import { useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useMotionIn } from "../hooks/useMotionIn";
import { playerActions } from "../store/playerStore";
import { useLibraryStore } from "../store/libraryStore";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";

const ROW_HEIGHT = 58;

export function SongsPage() {
  const tracks = useLibraryStore((state) => state.tracks);
  const [query, setQuery] = useState("");
  const pageRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, "songs");
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return tracks;
    return tracks.filter((track) =>
      `${track.title} ${track.artist} ${track.album}`.toLocaleLowerCase().includes(normalized),
    );
  }, [query]);
  const listRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  });
  const virtualRows = virtualizer.getVirtualItems();

  return (
    <div className="page page-songs" data-testid="page-songs" ref={pageRef}>
      <div className="library-header songs-header">
        <div><span className="eyebrow">资料库</span><h1>歌曲</h1><p>{filtered.length.toLocaleString("zh-CN")} 首歌曲 · 12 天 8 小时</p></div>
        <div className="songs-header__actions">
          <label className="songs-filter"><Icon name="search" size={15} /><input onChange={(event) => setQuery(event.target.value)} placeholder="在歌曲中筛选" value={query} /></label>
          <button className="primary-button" onClick={() => playerActions.playTrack(filtered[0], filtered.slice(0, 100))}><Icon name="play" size={16} /> 播放全部</button>
        </div>
      </div>
      <div className="song-table-head">
        <span>#</span><span>标题</span><span>专辑</span><span>年份</span><span>类型</span><span><Icon name="music" size={15} /></span>
      </div>
      <div className="song-list" data-testid="song-list" ref={listRef}>
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualRows.map((virtualRow) => {
              const index = virtualRow.index;
              const track = filtered[index];
              return (
                <button
                  className="song-row"
                  data-track-id={track.id}
                  key={track.id}
                  onDoubleClick={() => playerActions.playTrack(track, filtered.slice(index, index + 100))}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <span className="song-row__index">{index + 1}</span>
                  <span className="song-row__title"><CoverArt hue={track.hue} size="tiny" title={track.title} /><span><strong>{track.title}</strong><small>{track.artist}</small></span></span>
                  <span>{track.album}</span><span>{track.year}</span><span>{track.genre}</span>
                  <span className="song-row__duration">{track.liked && <Icon className="is-favorite" fill="currentColor" name="heart" size={14} />}{track.duration}<Icon name="more" size={16} /></span>
                </button>
              );
            })}
        </div>
      </div>
    </div>
  );
}
