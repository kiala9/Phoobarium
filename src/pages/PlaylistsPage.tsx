import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useMotionIn } from "../hooks/useMotionIn";
import { backend, describeBackendError, type PlaylistItem } from "../services/backend";
import { libraryActions, toLibraryTrack, useLibraryStore } from "../store/libraryStore";
import { playerActions, playerStore, usePlayerStore } from "../store/playerStore";
import { PlaylistCard } from "../components/ui/MediaCards";
import { CoverArt } from "../components/ui/CoverArt";
import { Icon } from "../components/ui/Icon";
import { playlistMenuItems, TrackMoreButton } from "../components/ui/ItemActions";
import { setTrackFavorite } from "../components/ui/ItemActions";
import { MenuButton } from "../components/ui/MenuSurface";
import { promptDialog } from "../components/ui/DialogSurface";
import { makeViewKey } from "../lib/viewMemory";
import { useScrollViewMemory } from "../hooks/useScrollViewMemory";
import { FAVORITES_PLAYLIST_ID } from "../lib/systemPlaylists";

const PAGE_SIZE = 160;
const ROW_HEIGHT = 58;

type PlaylistOverviewReturnLocation = {
  playlistId: string;
  scrollTop: number;
  anchorOffsetPx: number | null;
};

const formatDuration = (durationMs: number) => {
  const hours = Math.floor(durationMs / 3_600_000);
  const minutes = Math.floor((durationMs % 3_600_000) / 60_000);
  return hours > 0 ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
};

const moveLoadedPlaylistItem = (items: PlaylistItem[], fromPosition: number, toPosition: number) => {
  if (fromPosition === toPosition || fromPosition < 0 || toPosition < 0 || fromPosition >= items.length || toPosition >= items.length) return items;
  const next = [...items];
  const [moved] = next.splice(fromPosition, 1);
  if (!moved) return items;
  next.splice(toPosition, 0, moved);
  return next.map((item, position) => ({ ...item, position }));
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
  const [reordering, setReordering] = useState(false);
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const [confirmedMovePosition, setConfirmedMovePosition] = useState<number | null>(null);
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const overviewReturnLocation = useRef<PlaylistOverviewReturnLocation | null>(null);
  const inFlight = useRef(new Set<string>());
  const mutationInFlight = useRef(false);
  const dropSlotRef = useRef<number | null>(null);
  const confirmedMoveTimer = useRef<number | undefined>(undefined);
  const requestGeneration = useRef(0);
  const itemsLengthRef = useRef(0);
  const totalRef = useRef(0);
  useMotionIn(pageRef, activePlaylistId ?? "playlists", { duration: 140, easing: "cubic-bezier(.16,1,.3,1)", initialOpacity: .72, translateY: 4, scale: .998 });
  const playlist = playlists.find((item) => item.id === activePlaylistId);
  const isFavoritesPlaylist = activePlaylistId === FAVORITES_PLAYLIST_ID;
  const playlistSummary = summaries.find((item) => item.id === activePlaylistId);
  const viewKey = makeViewKey(["playlist-detail", activePlaylistId]);
  itemsLengthRef.current = items.length;
  totalRef.current = total;

  useEffect(() => () => {
    if (confirmedMoveTimer.current !== undefined) window.clearTimeout(confirmedMoveTimer.current);
  }, []);

  useLayoutEffect(() => {
    if (activePlaylistId || !overviewReturnLocation.current) return;
    const location = overviewReturnLocation.current;
    let frame: number | undefined;
    let settleFrame: number | undefined;
    let observer: ResizeObserver | undefined;
    let releaseTimer: number | undefined;
    const attach = () => {
      const page = pageRef.current;
      const scroller = page?.closest<HTMLElement>(".content-scroll");
      if (!page || !scroller) return;
      const cardSelector = `[data-context-id="${CSS.escape(location.playlistId)}"]`;
      const restore = () => {
        scroller.scrollTop = location.scrollTop;
        const card = page.querySelector<HTMLElement>(cardSelector);
        if (card && location.anchorOffsetPx !== null) {
          const offset = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          scroller.scrollTop += offset - location.anchorOffsetPx;
        }
      };
      const settleUntil = performance.now() + 400;
      const settle = () => {
        restore();
        if (performance.now() < settleUntil) settleFrame = window.requestAnimationFrame(settle);
      };
      settle();
      page.querySelector<HTMLElement>(`${cardSelector} .media-card__open`)?.focus({ preventScroll: true });

      // Covers late cover/font/layout settlement. ResizeObserver only reapplies
      // the target when the overview geometry changes, so it does not own or
      // fight normal user scrolling after the page has settled.
      observer = new ResizeObserver(restore);
      observer.observe(page);
      const grid = page.querySelector<HTMLElement>(".media-grid");
      if (grid) observer.observe(grid);
      releaseTimer = window.setTimeout(() => {
        observer?.disconnect();
        overviewReturnLocation.current = null;
      }, 1_500);
    };
    frame = window.requestAnimationFrame(attach);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (settleFrame !== undefined) window.cancelAnimationFrame(settleFrame);
      observer?.disconnect();
      if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
    };
  }, [activePlaylistId, playlists.length]);

  const captureOverviewLocation = (playlistId: string) => {
    const page = pageRef.current;
    const scroller = page?.closest<HTMLElement>(".content-scroll");
    if (!page || !scroller) return;
    const card = page.querySelector<HTMLElement>(`[data-context-id="${CSS.escape(playlistId)}"]`);
    overviewReturnLocation.current = {
      playlistId,
      scrollTop: scroller.scrollTop,
      anchorOffsetPx: card ? card.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null,
    };
  };

  const load = useCallback(async (reset = false) => {
    if (!activePlaylistId) return;
    const playlistId = activePlaylistId;
    const generation = requestGeneration.current;
    const offset = reset ? 0 : itemsLengthRef.current;
    const requestKey = `${generation}:${playlistId}:${offset}`;
    if (inFlight.current.has(requestKey)) return;
    inFlight.current.add(requestKey);
    setLoading(true);
    setError(null);
    try {
      const page = isFavoritesPlaylist
        ? await backend.libraryListTracks({ view: "favorites", sort: "title:asc", offset, limit: PAGE_SIZE }).then((result) => ({
            ...result,
            items: result.items.map((track, index) => ({ position: result.offset + index, track })),
          }))
        : await backend.playlistGetItems({ playlistId, offset, limit: PAGE_SIZE });
      if (generation !== requestGeneration.current || playlistId !== playerStore.getState().activePlaylistId) return;
      setItems((current) => reset ? page.items : [...current, ...page.items]);
      setTotal(page.total);
      itemsLengthRef.current = reset ? page.items.length : itemsLengthRef.current + page.items.length;
      totalRef.current = page.total;
    } catch (cause) {
      if (generation === requestGeneration.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current.delete(requestKey);
      if (generation === requestGeneration.current && inFlight.current.size === 0) setLoading(false);
    }
  }, [activePlaylistId, isFavoritesPlaylist]);

  const ensureLoadedThrough = useCallback(async (index: number) => {
    const target = Math.max(0, Math.floor(index));
    let attempts = 0;
    while (itemsLengthRef.current <= target && itemsLengthRef.current < totalRef.current && attempts < 32) {
      const before = itemsLengthRef.current;
      await load(false);
      attempts += 1;
      if (itemsLengthRef.current === before) break;
    }
    return itemsLengthRef.current > target || itemsLengthRef.current >= totalRef.current;
  }, [load]);
  useScrollViewMemory({ ensureLoadedThrough, viewKey, ref: listRef, items, itemKey: (item) => item.track.id });

  useEffect(() => {
    requestGeneration.current += 1;
    setItems([]);
    setTotal(0);
    itemsLengthRef.current = 0;
    totalRef.current = 0;
    setLoading(false);
    setReordering(false);
    setDragPosition(null);
    dropSlotRef.current = null;
    setDropSlot(null);
    setConfirmedMovePosition(null);
    setReorderAnnouncement("");
    if (confirmedMoveTimer.current !== undefined) {
      window.clearTimeout(confirmedMoveTimer.current);
      confirmedMoveTimer.current = undefined;
    }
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

  const movePlaylistItem = async (fromPosition: number, toPosition: number, focusMovedHandle = false) => {
    if (!activePlaylistId || isFavoritesPlaylist || fromPosition === toPosition || mutationInFlight.current) return;
    const movingItem = items.find((item) => item.position === fromPosition);
    if (!movingItem) return;
    const playlistId = activePlaylistId;
    const trackTitle = movingItem.track.title;
    setError(null);
    setReorderAnnouncement("");
    mutationInFlight.current = true;
    setReordering(true);
    requestGeneration.current += 1;
    inFlight.current.clear();
    setLoading(false);
    setItems((current) => moveLoadedPlaylistItem(current, fromPosition, toPosition));
    let restoreFocusPosition: number | null = null;
    try {
      await backend.playlistMoveItem({
        playlistId,
        fromPosition,
        toPosition,
        expectedTrackId: movingItem.track.id,
      });
      setConfirmedMovePosition(toPosition);
      if (confirmedMoveTimer.current !== undefined) window.clearTimeout(confirmedMoveTimer.current);
      confirmedMoveTimer.current = window.setTimeout(() => {
        setConfirmedMovePosition(null);
        confirmedMoveTimer.current = undefined;
      }, 720);
      await libraryActions.refreshPlaylists();
      if (playlistId === playerStore.getState().activePlaylistId) {
        setReorderAnnouncement(`已将《${trackTitle}》移到第 ${toPosition + 1} 首`);
        if (focusMovedHandle) restoreFocusPosition = toPosition;
      }
    } catch (cause) {
      setError(`调整顺序失败：${describeBackendError(cause)}`);
      await load(true);
    } finally {
      mutationInFlight.current = false;
      setReordering(false);
      if (restoreFocusPosition !== null) {
        window.requestAnimationFrame(() => {
          listRef.current
            ?.querySelector<HTMLButtonElement>(`[data-playlist-position="${restoreFocusPosition}"] .playlist-song-row__drag`)
            ?.focus({ preventScroll: true });
        });
      }
    }
  };

  const clearDrag = () => {
    setDragPosition(null);
    dropSlotRef.current = null;
    setDropSlot(null);
  };

  const beginDrag = (event: DragEvent<HTMLButtonElement>, position: number) => {
    if (reordering) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(position));
    setDragPosition(position);
    dropSlotRef.current = position;
    setDropSlot(position);
  };

  const updateDropSlot = (event: DragEvent<HTMLDivElement>, position: number) => {
    if (dragPosition === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const bounds = event.currentTarget.getBoundingClientRect();
    const nextSlot = event.clientY >= bounds.top + bounds.height / 2 ? position + 1 : position;
    dropSlotRef.current = nextSlot;
    setDropSlot(nextSlot);

    const listBounds = listRef.current?.getBoundingClientRect();
    if (!listBounds || !listRef.current) return;
    if (event.clientY < listBounds.top + 36) listRef.current.scrollBy({ top: -18 });
    else if (event.clientY > listBounds.bottom - 36) listRef.current.scrollBy({ top: 18 });
  };

  const commitDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const resolvedDropSlot = dropSlotRef.current;
    if (dragPosition === null || resolvedDropSlot === null) return;
    const fromPosition = dragPosition;
    const toPosition = Math.max(0, Math.min(total - 1, resolvedDropSlot > fromPosition ? resolvedDropSlot - 1 : resolvedDropSlot));
    clearDrag();
    void movePlaylistItem(fromPosition, toPosition);
  };

  const moveWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>, position: number) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    const toPosition = event.key === "ArrowUp" ? Math.max(0, position - 1) : Math.min(total - 1, position + 1);
    void movePlaylistItem(position, toPosition, true);
  };

  if (activePlaylistId && playlist) {
    const source = isFavoritesPlaylist
      ? { type: "library" as const, view: "favorites", sort: "title:asc" as const }
      : { type: "playlist" as const, playlistId: activePlaylistId };
    return (
      <div className="page page-playlist-detail page-library-browser" data-testid="page-playlist-detail" ref={pageRef}>
        <header className="playlist-detail__header">
          <button className="icon-button icon-button--quiet" aria-label="返回歌单" onClick={() => playerActions.openPlaylist("")}><Icon name="chevron-left" size={18} /></button>
          <CoverArt artworkUrl={playlist.artworkUrl} hue={playlist.hue} label={playlist.name.slice(0, 4)} size="medium" title={playlist.name} trackId={playlist.artworkTrackId ?? undefined} />
          <div><span className="eyebrow">{isFavoritesPlaylist ? "系统歌单" : "歌单"}</span><h1>{playlist.name}</h1><p>{total.toLocaleString("zh-CN")} 首歌曲{!isFavoritesPlaylist && ` · ${formatDuration(playlistSummary?.durationMs ?? 0)}`}</p><div className="playlist-detail__actions"><button className="primary-button" disabled={total === 0} onClick={() => playerActions.playSource(source)}><Icon name="play" size={16} />播放歌单</button>{!isFavoritesPlaylist && <MenuButton ariaLabel={`歌单操作：${playlist.name}`} items={playlistMenuItems(playlist)}><Icon name="more" size={18} /></MenuButton>}</div></div>
        </header>
        <div className="song-table-head"><span>#</span><span>标题</span><span>专辑</span><span>年份</span><span>类型</span><span><Icon name="music" size={15} /></span></div>
        <div aria-busy={reordering ? "true" : undefined} className="song-list" ref={listRef}>
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualRows.map((row) => {
              const item = items[row.index];
              if (!item) return <div className="virtual-load-row" key="load" style={{ position: "absolute", transform: `translateY(${row.start}px)` }}>正在载入…</div>;
              const track = toLibraryTrack(item.track);
              const selected = track.id === currentTrack.id;
              const isDragging = item.position === dragPosition;
              const dropBefore = dragPosition !== null && dropSlot === item.position && !isDragging;
              const dropAfter = dragPosition !== null && dropSlot === item.position + 1 && !isDragging;
              return <div aria-current={selected ? "true" : undefined} className={`song-row playlist-song-row ${selected ? "is-selected" : ""}${isDragging ? " is-dragging" : ""}${dropBefore ? " is-drop-before" : ""}${dropAfter ? " is-drop-after" : ""}${confirmedMovePosition === item.position ? " is-reorder-confirmed" : ""}`} data-context-id={track.id} data-context-title={track.title} data-context-type="track" data-favorite={track.liked} data-playlist-position={item.position} data-track-id={track.id} data-view-item-id={track.id} data-view-item-index={row.index} key={`${item.position}-${track.id}`} onDoubleClick={() => playerActions.playSource(source, track)} onDragOver={isFavoritesPlaylist ? undefined : (event) => updateDropSlot(event, item.position)} onDrop={isFavoritesPlaylist ? undefined : commitDrop} role="row" style={{ position: "absolute", transform: `translateY(${row.start}px)` }}>
                {isFavoritesPlaylist
                  ? <span className="song-row__index playlist-song-row__readonly-index">{item.position + 1}</span>
                  : <span className="playlist-song-row__position"><button aria-disabled={reordering} aria-keyshortcuts="ArrowUp ArrowDown" aria-label={`调整《${track.title}》的顺序，当前第 ${item.position + 1} 首；可拖动或按上下方向键`} className="playlist-song-row__drag" draggable={!reordering} onClick={(event) => event.stopPropagation()} onDragEnd={clearDrag} onDragStart={(event) => beginDrag(event, item.position)} onKeyDown={(event) => moveWithKeyboard(event, item.position)} title="拖动排序；也可按上下方向键"><Icon name="grip" size={14} /></button><span className="song-row__index">{item.position + 1}</span></span>}
                <button className="song-row__title" onClick={() => playerActions.playSource(source, track)}><CoverArt albumId={track.albumId} artworkTrackIds={track.albumArtworkTrackIds} artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} /><span><strong>{track.title}</strong><small>{track.artist}</small></span></button><span>{track.album}</span><span>{track.year || "—"}</span><span>{track.genre}</span><span className="song-row__duration">{track.duration}<TrackMoreButton source={source} track={track} />{isFavoritesPlaylist ? <button aria-label="取消收藏" className="icon-button icon-button--quiet is-favorite" onClick={async () => { await setTrackFavorite(track.id, false); requestGeneration.current += 1; inFlight.current.clear(); setItems((current) => current.filter((entry) => entry.track.id !== track.id).map((entry, index) => ({ ...entry, position: index }))); setTotal((current) => Math.max(0, current - 1)); }}><Icon fill="currentColor" name="heart" size={14} /></button> : <button aria-label="从歌单移除" className="icon-button icon-button--quiet" onClick={async () => { await backend.playlistRemoveItems({ playlistId: activePlaylistId, positions: [item.position] }); requestGeneration.current += 1; inFlight.current.clear(); setItems([]); setTotal(0); await load(true); await libraryActions.refreshPlaylists(); }}><Icon name="x" size={14} /></button>}</span>
                <span aria-hidden="true" className="playlist-song-row__confirm"><i className="playlist-song-row__confirm-line" /><i className="playlist-song-row__confirm-glint" /></span>
              </div>;
            })}
          </div>
        </div>
        <p aria-live="polite" className="visually-hidden" role="status">{reorderAnnouncement}</p>
        {error && <div className="page-notice" role="alert">{error}</div>}
      </div>
    );
  }

  return (
    <div className="page page-library-browser" data-testid="page-playlists" ref={pageRef}>
      <div className="library-header"><div><span className="eyebrow">为你的每个时刻</span><h1>歌单</h1><p>{playlists.length.toLocaleString("zh-CN")} 个歌单 · {summary.playlistCount.toLocaleString("zh-CN")} 个私人歌单 · {summary.favoriteCount.toLocaleString("zh-CN")} 首已喜欢</p></div><button className="primary-button" onClick={() => void createPlaylist()}><Icon name="plus" size={17} /> 新建歌单</button></div>
      <div className="media-grid media-grid--responsive">{playlists.map((item) => <PlaylistCard key={item.id} onOpen={() => captureOverviewLocation(item.id)} playlist={item} />)}</div>
    </div>
  );
}
