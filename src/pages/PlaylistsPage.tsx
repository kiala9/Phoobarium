import { useCallback, useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useMotionIn } from "../hooks/useMotionIn";
import { backend, type PlaylistItem } from "../services/backend";
import { libraryActions, toLibraryTrack, useLibraryStore } from "../store/libraryStore";
import { playerActions, playerStore, usePlayerStore } from "../store/playerStore";
import { PlaylistCard } from "../components/ui/MediaCards";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";
import { playlistMenuItems, TrackMoreButton } from "../components/ui/ItemActions";
import { MenuButton } from "../components/ui/MenuSurface";
import { promptDialog } from "../components/ui/DialogSurface";

const PAGE_SIZE = 160;
const ROW_HEIGHT = 58;

const formatDuration = (durationMs: number) => {
  const hours = Math.floor(durationMs / 3_600_000);
  const minutes = Math.floor((durationMs % 3_600_000) / 60_000);
  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
};

export function PlaylistsPage() {
  const playlists = useLibraryStore((state) => state.playlists);
  const summaries = useLibraryStore((state) => state.playlistSummaries);
  const summary = useLibraryStore((state) => state.summary);
  const activePlaylistId = usePlayerStore((state) => state.activePlaylistId);
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const [items, setItems] = useState<PlaylistItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const inFlight = useRef(new Set<string>());
  const requestGeneration = useRef(0);
  useMotionIn(pageRef, activePlaylistId ?? "playlists");
  const playlist = playlists.find((item) => item.id === activePlaylistId);
  const playlistSummary = summaries.find((item) => item.id === activePlaylistId);

  const load = useCallback(async (reset = false) => {
    if (!activePlaylistId) return;
    const playlistId = activePlaylistId;
    const generation = requestGeneration.current;
    const offset = reset ? 0 : items.length;
    const requestKey = `${generation}:${playlistId}:${offset}`;
    if (inFlight.current.has(requestKey)) return;
    inFlight.current.add(requestKey);
    setLoading(true);
    setError(null);
    try {
      const page = await backend.playlistGetItems({ playlistId, offset, limit: PAGE_SIZE });
      if (generation !== requestGeneration.current || playlistId !== playerStore.getState().activePlaylistId) return;
      setItems((current) => reset ? page.items : [...current, ...page.items]);
      setTotal(page.total);
    } catch (cause) {
      if (generation === requestGeneration.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current.delete(requestKey);
      if (generation === requestGeneration.current && inFlight.current.size === 0) setLoading(false);
    }
  }, [activePlaylistId, items.length]);

  useEffect(() => {
    requestGeneration.current += 1;
    setItems([]);
    setTotal(0);
    setLoading(false);
    inFlight.current.clear();
    if (activePlaylistId) void load(true);
  }, [activePlaylistId]);

  const virtualizer = useVirtualizer({ count: items.length + (items.length < total ? 1 : 0), estimateSize: () => ROW_HEIGHT, getScrollElement: () => listRef.current, overscan: 10 });
  const virtualRows = virtualizer.getVirtualItems();
  useEffect(() => {
    if (virtualRows[virtualRows.length - 1]?.index === items.length && items.length < total && !loading) void load();
  }, [items.length, load, loading, total, virtualRows]);

  const createPlaylist = async () => {
    const name = (await promptDialog("为新歌单输入名称。", "", "新建歌单", "创建"))?.trim();
    if (!name) return;
    const created = await backend.playlistCreate({ name });
    await libraryActions.refreshPlaylists();
    playerActions.openPlaylist(created.id);
  };

  if (activePlaylistId && playlist) {
    const source = { type: "playlist" as const, playlistId: activePlaylistId };
    return (
      <div className="page page-playlist-detail" data-testid="page-playlist-detail" ref={pageRef}>
        <header className="playlist-detail__header">
          <button className="icon-button icon-button--quiet" aria-label="返回歌单" onClick={() => playerActions.openPlaylist("")}><Icon name="chevron-left" size={18} /></button>
          <CoverArt hue={playlist.hue} label={playlist.name.slice(0, 4)} size="medium" title={playlist.name} />
          <div><span className="eyebrow">歌单</span><h1>{playlist.name}</h1><p>{total.toLocaleString("zh-CN")} 首歌曲 · {formatDuration(playlistSummary?.durationMs ?? 0)}</p><div className="playlist-detail__actions"><button className="primary-button" disabled={total === 0} onClick={() => playerActions.playSource(source)}><Icon name="play" size={16} />播放歌单</button><MenuButton ariaLabel={`歌单操作：${playlist.name}`} items={playlistMenuItems(playlist)}><Icon name="more" size={18} /></MenuButton></div></div>
        </header>
        <div className="song-table-head"><span>#</span><span>标题</span><span>专辑</span><span>年份</span><span>类型</span><span><Icon name="music" size={15} /></span></div>
        <div className="song-list" ref={listRef}>
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualRows.map((row) => {
              const item = items[row.index];
              if (!item) return <div className="virtual-load-row" key="load" style={{ position: "absolute", transform: `translateY(${row.start}px)` }}>正在载入…</div>;
              const track = toLibraryTrack(item.track);
              const selected = track.id === currentTrack.id;
              return <div aria-current={selected ? "true" : undefined} className={`song-row ${selected ? "is-selected" : ""}`} data-context-id={track.id} data-context-title={track.title} data-context-type="track" data-track-id={track.id} key={`${item.position}-${track.id}`} onDoubleClick={() => playerActions.playSource(source, track)} role="row" style={{ position: "absolute", transform: `translateY(${row.start}px)` }}>
                <span className="song-row__index">{item.position + 1}</span><button className="song-row__title" onClick={() => playerActions.playSource(source, track)}><CoverArt artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} /><span><strong>{track.title}</strong><small>{track.artist}</small></span></button><span>{track.album}</span><span>{track.year || "—"}</span><span>{track.genre}</span><span className="song-row__duration">{track.duration}<TrackMoreButton source={source} track={track} /><button aria-label="从歌单移除" className="icon-button icon-button--quiet" onClick={async () => { await backend.playlistRemoveItems({ playlistId: activePlaylistId, positions: [item.position] }); requestGeneration.current += 1; inFlight.current.clear(); setItems([]); setTotal(0); await load(true); await libraryActions.refreshPlaylists(); }}><Icon name="x" size={14} /></button></span>
              </div>;
            })}
          </div>
        </div>
        {error && <div className="page-notice" role="alert">{error}</div>}
      </div>
    );
  }

  return (
    <div className="page" data-testid="page-playlists" ref={pageRef}>
      <div className="library-header"><div><span className="eyebrow">为你的每个时刻</span><h1>歌单</h1><p>{summary.playlistCount.toLocaleString("zh-CN")} 个私人歌单 · {summary.playlistItemCount.toLocaleString("zh-CN")} 首收录</p></div><button className="primary-button" onClick={() => void createPlaylist()}><Icon name="plus" size={17} /> 新建歌单</button></div>
      <div className="playlist-feature"><div><span className="eyebrow">你的收藏</span><h2>所有歌单</h2><p>Foobaka 中的歌单共收录 {summary.playlistItemCount.toLocaleString("zh-CN")} 首歌曲，总时长 {formatDuration(summary.playlistDurationMs)}。</p>{playlists[0] && <button onClick={() => playerActions.playSource({ type: "playlist", playlistId: playlists[0].id })}><Icon name="play" size={16} /> 播放第一个歌单</button>}</div><div className="playlist-feature__stat"><strong>{summary.playlistCount}</strong><span>个歌单</span></div><div className="playlist-feature__stat"><strong>{summary.playlistItemCount}</strong><span>首收录</span></div></div>
      <div className="media-grid media-grid--responsive">{playlists.map((item) => <PlaylistCard key={item.id} playlist={item} />)}</div>
    </div>
  );
}
