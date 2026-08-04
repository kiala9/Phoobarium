import { useCallback, useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";
import { LocateCurrentButton } from "../components/ui/LocateCurrentButton";
import { Select } from "../components/ui/MenuSurface";
import { setTrackFavorite, TrackMoreButton } from "../components/ui/ItemActions";
import { usePagedTracks } from "../hooks/usePagedLibrary";
import { useMotionIn } from "../hooks/useMotionIn";
import { backend } from "../services/backend";
import { EMPTY_TRACK_ID, playerActions, usePlayerStore } from "../store/playerStore";
import { useLibraryStore } from "../store/libraryStore";
import { getViewControl, makeViewKey, saveViewControl } from "../lib/viewMemory";
import { useScrollViewMemory } from "../hooks/useScrollViewMemory";

const ROW_HEIGHT = 58;
const END_GUTTER_HEIGHT = 64;
const sortOptions = [
  { value: "title:asc", label: "标题 A–Z" },
  { value: "artist:asc", label: "艺人 A–Z" },
  { value: "album:asc", label: "专辑 A–Z" },
  { value: "year:desc", label: "年份（新到旧）" },
  { value: "recent:desc", label: "最近添加" },
];

const formatLongDuration = (durationMs: number) => {
  const hours = Math.floor(durationMs / 3_600_000);
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  if (days > 0) return `${days} 天 ${remainingHours} 小时`;
  const minutes = Math.floor(durationMs / 60_000);
  return hours > 0 ? `${hours} 小时` : `${minutes} 分钟`;
};

export function SongsPage() {
  const [query, setQuery] = useState(() => getViewControl("controls:songs:query", ""));
  const [sort, setSort] = useState(() => getViewControl("controls:songs:sort", "title:asc"));
  const [locating, setLocating] = useState(false);
  const [locatingIndex, setLocatingIndex] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const summary = useLibraryStore((state) => state.summary);
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const playing = usePlayerStore((state) => state.playing);
  const pendingLocateTrackId = usePlayerStore((state) => state.pendingLocateTrackId);
  const pageRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useMotionIn(pageRef, "songs");
  const paged = usePagedTracks({ view: "tracks", query: query || undefined, sort });
  const viewKey = makeViewKey(["songs", query, sort]);
  const changeQuery = (value: string) => {
    saveViewControl("controls:songs:query", value);
    setQuery(value);
  };
  const changeSort = (value: string) => {
    saveViewControl("controls:songs:sort", value);
    setSort(value);
  };
  useScrollViewMemory({ ensureLoadedThrough: paged.ensureLoadedThrough, viewKey, ref: listRef, items: paged.items, itemKey: (track) => track.id });
  const source = { type: "library" as const, view: "tracks", query: query || undefined, sort };
  const virtualizer = useVirtualizer({
    count: paged.items.length + (paged.hasMore ? 1 : 0),
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  const virtualRows = virtualizer.getVirtualItems();

  const showNotice = useCallback((message: string, durationMs = 2_000) => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    setNotice(message);
    noticeTimer.current = durationMs > 0
      ? window.setTimeout(() => {
          setNotice(null);
          noticeTimer.current = null;
        }, durationMs)
      : null;
  }, []);

  useEffect(() => () => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
  }, []);

  useEffect(() => {
    if (virtualRows[virtualRows.length - 1]?.index === paged.items.length && paged.hasMore && !paged.loading) paged.loadMore();
  }, [paged.hasMore, paged.items.length, paged.loading, paged.loadMore, virtualRows]);

  useEffect(() => {
    if (locatingIndex === null) return;
    if (locatingIndex < paged.items.length) {
      virtualizer.scrollToIndex(locatingIndex, { align: "center" });
      setLocatingIndex(null);
      setLocating(false);
      showNotice(`已定位到第 ${locatingIndex + 1} 首`);
    } else if (paged.hasMore && !paged.loading) {
      paged.loadMore();
    } else if (!paged.hasMore) {
      setLocatingIndex(null);
      setLocating(false);
      showNotice("当前筛选中找不到正在播放的曲目", 4_000);
    }
  }, [locatingIndex, paged.hasMore, paged.items.length, paged.loading, paged.loadMore, showNotice, virtualizer]);

  const locate = useCallback(async (trackId = currentTrack.id) => {
    if (!trackId || trackId === EMPTY_TRACK_ID) {
      showNotice("当前没有正在播放的曲目");
      return;
    }
    setLocating(true);
    try {
      const result = await backend.libraryLocateTrack({ trackId, view: "tracks", query: query || undefined, sort });
      if (!result.found || result.index === null) {
        setLocating(false);
        showNotice("当前筛选中找不到这首曲目", 4_000);
      }
      else setLocatingIndex(result.index);
    } catch (error) {
      setLocating(false);
      showNotice(error instanceof Error ? error.message : String(error), 4_000);
    }
  }, [currentTrack.id, query, showNotice, sort]);

  useEffect(() => {
    const onLocate = (event: Event) => {
      const detail = (event as CustomEvent<{ trackId?: string }>).detail;
      void locate(detail?.trackId);
    };
    window.addEventListener("phoobarium:locate-track", onLocate);
    return () => window.removeEventListener("phoobarium:locate-track", onLocate);
  }, [locate]);

  useEffect(() => {
    if (!pendingLocateTrackId) return;
    playerActions.consumeLocateTrack(pendingLocateTrackId);
    void locate(pendingLocateTrackId);
  }, [locate, pendingLocateTrackId]);

  return (
    <div className="page page-songs" data-testid="page-songs" ref={pageRef}>
      <div className="library-header songs-header">
        <div><span className="eyebrow">资料库</span><h1>歌曲</h1><p>{(query ? paged.total : summary.trackCount).toLocaleString("zh-CN")} 首歌曲 · {formatLongDuration(summary.totalDurationMs)}</p></div>
        <div className="songs-header__actions">
          <label className="songs-filter"><Icon name="search" size={15} /><input onChange={(event) => changeQuery(event.target.value)} placeholder="在歌曲中筛选" value={query} /></label>
          <Select ariaLabel="歌曲排序" className="sort-button custom-select" onChange={changeSort} options={sortOptions} value={sort} />
          <button className="primary-button" disabled={paged.total === 0} onClick={() => playerActions.playSource(source)}><Icon name="play" size={16} /> 播放全部</button>
        </div>
      </div>
      <div className="song-table-head"><span>#</span><span>标题</span><span>专辑</span><span>年份</span><span>类型</span><span><Icon name="music" size={15} /></span></div>
      <div className="song-list-shell">
        <div className="song-list" data-testid="song-list" ref={listRef}>
          <div style={{ height: virtualizer.getTotalSize() + END_GUTTER_HEIGHT, position: "relative" }}>
            {virtualRows.map((virtualRow) => {
            const track = paged.items[virtualRow.index];
            if (!track) return <div className="virtual-load-row" key="loader" style={{ position: "absolute", transform: `translateY(${virtualRow.start}px)` }}>{paged.error ? <button onClick={paged.reload}>加载失败，重试</button> : "正在载入更多歌曲…"}</div>;
            const selected = track.id === currentTrack.id;
            return (
              <div
                aria-current={selected ? "true" : undefined}
                className={`song-row ${selected ? "is-selected" : ""}`}
                data-context-id={track.id}
                data-context-title={track.title}
                data-context-type="track"
                data-favorite={track.liked}
                data-track-id={track.id}
                data-view-item-id={track.id}
                data-view-item-index={virtualRow.index}
                key={track.id}
                onDoubleClick={() => playerActions.playSource(source, track)}
                role="row"
                style={{ position: "absolute", top: 0, left: 0, transform: `translateY(${virtualRow.start}px)` }}
              >
                <span className="song-row__index">{selected && playing ? <span className="playing-bars"><i /><i /><i /></span> : virtualRow.index + 1}</span>
                <button className="song-row__title" onClick={() => playerActions.playSource(source, track)}><CoverArt albumId={track.albumId} artworkTrackIds={track.albumArtworkTrackIds} artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} /><span><strong>{track.title}</strong><small>{track.artist}</small></span></button>
                <span>{track.album}</span><span>{track.year || "—"}</span><span>{track.genre}</span>
                <span className="song-row__duration">
                  <button aria-label={track.liked ? "取消收藏" : "收藏"} className={`icon-button icon-button--quiet ${track.liked ? "is-favorite" : ""}`} onClick={() => void setTrackFavorite(track.id, !track.liked)}><Icon fill={track.liked ? "currentColor" : "none"} name="heart" size={14} /></button>
                  {track.duration}<TrackMoreButton source={source} track={track} />
                </span>
              </div>
            );
            })}
          </div>
        </div>
        <LocateCurrentButton
          disabled={!currentTrack.id || currentTrack.id === EMPTY_TRACK_ID || locating}
          locating={locating}
          onClick={() => void locate()}
        />
      </div>
      {notice && <div className="page-notice" role="status">{notice}</div>}
    </div>
  );
}
