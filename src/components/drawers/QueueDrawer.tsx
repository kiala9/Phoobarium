import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  backend,
  describeBackendError,
  type QueueItem,
  type QueuePage,
} from "../../services/backend";
import { toLibraryTrack } from "../../store/libraryStore";
import { libraryActions } from "../../store/libraryStore";
import { playerActions, usePlayerStore } from "../../store/playerStore";
import { CoverArt } from "../ui/CoverArt";
import { Icon } from "../ui/Icon";
import { LocateCurrentButton } from "../ui/LocateCurrentButton";
import { MenuButton } from "../ui/MenuSurface";
import { promptDialog } from "../ui/DialogSurface";

const PAGE_SIZE = 120;

type QueueItemsByPosition = Map<number, QueueItem>;

export function QueueDrawer() {
  const open = usePlayerStore((state) => state.queueOpen);
  const current = usePlayerStore((state) => state.currentTrack);
  const currentIndex = usePlayerStore((state) => state.currentIndex);
  const playing = usePlayerStore((state) => state.playing);
  const [itemsByPosition, setItemsByPosition] = useState<QueueItemsByPosition>(new Map());
  const [total, setTotal] = useState(0);
  const [rebuildTick, setRebuildTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [locating, setLocating] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<QueueItemsByPosition>(new Map());
  const revisionRef = useRef<number | null>(null);
  const dropSlotRef = useRef<number | null>(null);
  const requestGeneration = useRef(0);
  const pendingPages = useRef(new Set<string>());
  const suppressNextQueueRefresh = useRef(false);
  const mutationInFlight = useRef(false);
  const autoLocateKey = useRef<string | null>(null);
  const autoLocatePendingKey = useRef<string | null>(null);

  const loadPage = useCallback(async (requestedOffset = 0, reset = false): Promise<QueuePage | undefined> => {
    const offset = Math.max(0, Math.floor(requestedOffset / PAGE_SIZE) * PAGE_SIZE);
    if (reset) {
      requestGeneration.current += 1;
      revisionRef.current = null;
    }

    const generation = requestGeneration.current;
    const requestKey = `${generation}:${offset}`;
    if (pendingPages.current.has(requestKey)) return undefined;
    pendingPages.current.add(requestKey);
    setLoading(true);

    try {
      const page = await backend.queueGetPage({ offset, limit: PAGE_SIZE });
      if (generation !== requestGeneration.current) return page;

      const revisionChanged = revisionRef.current !== null && revisionRef.current !== page.revision;
      const next = reset || revisionChanged ? new Map<number, QueueItem>() : new Map(itemsRef.current);
      for (const item of page.items) next.set(item.position, item);
      itemsRef.current = next;
      revisionRef.current = page.revision;
      setItemsByPosition(next);
      setTotal(page.total);
      if (reset || revisionChanged) setRebuildTick((tick) => tick + 1);

      const loadedTracks = [...next.values()]
        .sort((left, right) => left.position - right.position)
        .map((item) => toLibraryTrack(item.track));
      playerActions.replaceQueue(loadedTracks, {
        queueRevision: page.revision,
        queueTotal: page.total,
        currentIndex: page.currentIndex,
        autoplaySimilar: page.autoplaySimilar,
      });
      return page;
    } finally {
      pendingPages.current.delete(requestKey);
      if (pendingPages.current.size === 0) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadPage(0, true);
  }, [loadPage, open]);

  useEffect(() => {
    if (open) return;
    // The drawer component stays mounted while closed. Drop the paged queue
    // data so a long session does not pin every scrolled-past queue page (and
    // its mirrored track objects) in memory. Reopening reloads on demand.
    requestGeneration.current += 1;
    revisionRef.current = null;
    itemsRef.current = new Map();
    setItemsByPosition(new Map());
    setTotal(0);
    autoLocateKey.current = null;
    autoLocatePendingKey.current = null;
  }, [open]);

  useEffect(() => {
    if (!actionError) return;
    const timer = window.setTimeout(() => setActionError(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [actionError]);

  useEffect(() => {
    if (!actionNotice) return;
    const timer = window.setTimeout(() => setActionNotice(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [actionNotice]);

  useEffect(() => {
    if (!open) return;
    const refresh = () => {
      if (suppressNextQueueRefresh.current) {
        suppressNextQueueRefresh.current = false;
        return;
      }
      void loadPage(0, true);
    };
    window.addEventListener("phoobarium:queue-changed", refresh);
    return () => window.removeEventListener("phoobarium:queue-changed", refresh);
  }, [loadPage, open]);

  const indexedCurrent = currentIndex === null
    ? undefined
    : itemsByPosition.get(currentIndex);
  const loadedCurrentPosition = [...itemsByPosition.values()]
    .find((item) => item.track.id === current.id)?.position;
  const currentPosition = currentIndex !== null && !indexedCurrent
    ? currentIndex
    : indexedCurrent?.track.id === current.id
      ? currentIndex
      : loadedCurrentPosition ?? null;

  const virtualizer = useVirtualizer({
    count: total,
    estimateSize: () => 72,
    getScrollElement: () => listRef.current,
    getItemKey: (index) => {
      const item = itemsByPosition.get(index);
      return item ? `${item.position}-${item.track.id}` : `queue-placeholder-${index}`;
    },
    overscan: 8,
  });
  const rows = virtualizer.getVirtualItems();

  useLayoutEffect(() => {
    if (!open) return;
    // The drawer can be inserted while its flex layout is still settling. A
    // virtualizer that observes a zero-height list has no range to paint, and
    // the next scroll event is what normally causes it to recalculate. Measure
    // before the first paint and once after the next frame so opening the
    // drawer never depends on a user gesture.
    virtualizer.measure();
    const frame = window.requestAnimationFrame(() => virtualizer.measure());
    return () => window.cancelAnimationFrame(frame);
  }, [open, rebuildTick, total, virtualizer]);

  useEffect(() => {
    const missing = rows.find((row) => row.index < total && !itemsByPosition.has(row.index));
    if (missing && !loading) void loadPage(missing.index);
  }, [itemsByPosition, loadPage, loading, rows, total]);

  useEffect(() => {
    if (!open || total === 0 || currentPosition === null || currentPosition < 0 || currentPosition >= total) return;
    const key = `${current.id}:${currentPosition}`;
    if (autoLocateKey.current === key || autoLocatePendingKey.current === key) return;
    autoLocatePendingKey.current = key;
    let cancelled = false;
    let firstFrame: number | undefined;
    let secondFrame: number | undefined;

    const run = async () => {
      if (!itemsRef.current.has(currentPosition)) await loadPage(currentPosition);
      const targetItem = itemsRef.current.get(currentPosition);
      if (cancelled || !targetItem || targetItem.track.id !== current.id) {
        if (autoLocatePendingKey.current === key) autoLocatePendingKey.current = null;
        return;
      }
      autoLocatePendingKey.current = null;
      autoLocateKey.current = key;
      firstFrame = window.requestAnimationFrame(() => {
        virtualizer.measure();
        secondFrame = window.requestAnimationFrame(() => {
          if (!cancelled) virtualizer.scrollToIndex(currentPosition, { align: "center" });
        });
      });
    };

    void run().catch((error) => {
      if (!cancelled) setActionError(describeBackendError(error));
      if (autoLocatePendingKey.current === key) autoLocatePendingKey.current = null;
    });
    return () => {
      cancelled = true;
      if (firstFrame !== undefined) window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== undefined) window.cancelAnimationFrame(secondFrame);
      if (autoLocatePendingKey.current === key) autoLocatePendingKey.current = null;
    };
  }, [current.id, currentPosition, loadPage, open, total, virtualizer]);

  if (!open) return null;

  const releaseRefreshSuppression = () => {
    window.setTimeout(() => {
      suppressNextQueueRefresh.current = false;
    }, 250);
  };

  const refreshAround = async (position: number) => {
    await loadPage(position, true);
    requestAnimationFrame(() => {
      virtualizer.scrollToIndex(position, { align: "center" });
    });
  };

  const playQueueItem = async (item: QueueItem) => {
    const track = toLibraryTrack(item.track);
    setActionError(null);
    try {
      await playerActions.playQueueItem(item.position, track);
    } catch (error) {
      setActionError(describeBackendError(error));
    }
  };

  const locateCurrent = async () => {
    const target = currentPosition;
    if (target === null || target < 0 || target >= total) {
      setActionError("当前歌曲不在这份播放队列中");
      return;
    }
    setActionError(null);
    setLocating(true);
    try {
      if (!itemsRef.current.has(target)) await loadPage(target);
      requestAnimationFrame(() => {
        virtualizer.scrollToIndex(target, { align: "center" });
      });
    } catch (error) {
      setActionError(describeBackendError(error));
    } finally {
      setLocating(false);
    }
  };

  const moveQueueItem = async (fromPosition: number, toPosition: number) => {
    if (fromPosition === toPosition || mutationInFlight.current) return;
    const expectedTrackId = itemsRef.current.get(fromPosition)?.track.id;
    const expectedRevision = revisionRef.current ?? undefined;
    setActionError(null);
    mutationInFlight.current = true;
    setReordering(true);
    suppressNextQueueRefresh.current = true;
    try {
      await backend.queueMove(fromPosition, toPosition, expectedRevision, expectedTrackId);
      await refreshAround(toPosition);
    } catch (error) {
      suppressNextQueueRefresh.current = false;
      setActionError(`调整顺序失败：${describeBackendError(error)}`);
    } finally {
      releaseRefreshSuppression();
      mutationInFlight.current = false;
      setReordering(false);
    }
  };

  const removeQueueItem = async (position: number) => {
    if (mutationInFlight.current || position === currentPosition) return;
    const expectedTrackId = itemsRef.current.get(position)?.track.id;
    const expectedRevision = revisionRef.current ?? undefined;
    setActionError(null);
    mutationInFlight.current = true;
    setReordering(true);
    suppressNextQueueRefresh.current = true;
    try {
      await backend.queueRemove(position, expectedRevision, expectedTrackId);
      await refreshAround(Math.min(position, Math.max(0, total - 2)));
    } catch (error) {
      suppressNextQueueRefresh.current = false;
      setActionError(`移除失败：${describeBackendError(error)}`);
    } finally {
      releaseRefreshSuppression();
      mutationInFlight.current = false;
      setReordering(false);
    }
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
    if (event.clientY < listBounds.top + 34) listRef.current.scrollBy({ top: -18 });
    else if (event.clientY > listBounds.bottom - 34) listRef.current.scrollBy({ top: 18 });
  };

  const commitDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const resolvedDropSlot = dropSlotRef.current;
    if (dragPosition === null || resolvedDropSlot === null) return;
    const fromPosition = dragPosition;
    const insertionSlot = resolvedDropSlot;
    const toPosition = Math.max(
      0,
      Math.min(total - 1, insertionSlot > fromPosition ? insertionSlot - 1 : insertionSlot),
    );
    setDragPosition(null);
    dropSlotRef.current = null;
    setDropSlot(null);
    void moveQueueItem(fromPosition, toPosition);
  };

  const clearQueue = async () => {
    suppressNextQueueRefresh.current = true;
    try {
      await playerActions.clearQueue();
      requestGeneration.current += 1;
      itemsRef.current = new Map();
      revisionRef.current = null;
      setItemsByPosition(new Map());
      setTotal(0);
    } catch (error) {
      suppressNextQueueRefresh.current = false;
      setActionError(`清除失败：${describeBackendError(error)}`);
    } finally {
      releaseRefreshSuppression();
    }
  };
  const saveQueueAsPlaylist = async () => {
    const now = new Date();
    const defaultName = `播放队列 ${now.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })}`;
    const name = (await promptDialog(
      "按当前播放顺序保存，重复曲目也会保留。",
      defaultName,
      "保存播放队列为歌单",
      "保存",
    ))?.trim();
    if (!name) return;
    setActionError(null);
    try {
      const playlist = await backend.playlistCreateFromQueue({ name });
      await libraryActions.refreshPlaylists();
      setActionNotice(`已保存为“${playlist.name}”`);
    } catch (error) {
      setActionError(`保存失败：${describeBackendError(error)}`);
    }
  };
  const closeAndFocusToggle = () => {
    playerActions.closeQueue();
    window.requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-testid='queue-toggle']")?.focus());
  };

  return (
    <aside aria-labelledby="queue-drawer-title" className="drawer queue-drawer" data-testid="queue-drawer" id="queue-drawer">
      <div className="drawer__header">
        <div>
          <span className="eyebrow">播放队列</span>
          <h2 id="queue-drawer-title">接下来播放</h2>
          <p>{total.toLocaleString("zh-CN")} 首</p>
        </div>
        <div className="drawer__header-actions">
          <button aria-label="保存播放队列为歌单" className="queue-save-playlist" disabled={total === 0} onClick={() => void saveQueueAsPlaylist()} title="保存为歌单">
            <Icon name="playlist" size={15} /><span>保存</span>
          </button>
          <button aria-label="关闭待播清单" className="icon-button" onClick={closeAndFocusToggle}>
            <Icon name="x" size={18} />
          </button>
        </div>
      </div>

      <div className="queue-now">
        <span className="eyebrow">正在播放</span>
        <div className="queue-row is-current" data-context-id={current.id} data-context-title={current.title} data-context-type="track">
          <CoverArt artworkUrl={current.artworkUrl} hue={current.hue} size="small" title={current.title} trackId={current.id} />
          <div><strong>{current.title}</strong><span>{current.artist}</span></div>
          <div className="playing-bars"><i /><i /><i /></div>
        </div>
      </div>

      {actionError && <div className="queue-action-error" role="alert">{actionError}</div>}
      {actionNotice && <div className="queue-action-notice" role="status">{actionNotice}</div>}

      <div className="queue-section queue-section--virtual">
        <div className="queue-section__label">
          <span className="eyebrow">播放顺序</span>
          <span className="queue-section__actions">
            <button disabled={total === 0 || reordering} onClick={() => void clearQueue()}>清除</button>
          </span>
        </div>

        <div className="queue-virtual-list-shell">
          <div className="queue-virtual-list" ref={listRef}>
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {rows.map((row) => {
              const item = itemsByPosition.get(row.index);
              const rowStyle = {
                left: 0,
                position: "absolute" as const,
                top: 0,
                transform: `translateY(${row.start}px)`,
                width: "100%",
              };
              if (!item) {
                return (
                  <div
                    className="virtual-load-row queue-row-placeholder"
                    data-index={row.index}
                    key={row.key}
                    ref={virtualizer.measureElement}
                    style={rowStyle}
                  >
                    正在载入…
                  </div>
                );
              }

              const track = toLibraryTrack(item.track);
              const isCurrent = item.position === currentPosition;
              const isDragging = item.position === dragPosition;
              const dropBefore = dragPosition !== null && dropSlot === item.position && !isDragging;
              const dropAfter = dragPosition !== null && dropSlot === item.position + 1 && !isDragging;
              return (
                <div
                  aria-current={isCurrent ? "true" : undefined}
                  className={`queue-row queue-row--list${isCurrent ? " is-current" : ""}${isDragging ? " is-dragging" : ""}${dropBefore ? " is-drop-before" : ""}${dropAfter ? " is-drop-after" : ""}`}
                  data-context-id={track.id}
                  data-context-title={track.title}
                  data-context-type="queue"
                  data-current={isCurrent ? "true" : undefined}
                  data-index={row.index}
                  data-queue-position={item.position}
                  key={row.key}
                  onDragOver={(event) => updateDropSlot(event, item.position)}
                  onDrop={commitDrop}
                  ref={virtualizer.measureElement}
                  style={rowStyle}
                >
                  <div className="queue-row__surface">
                    <button
                      aria-label={`${isCurrent ? "当前播放，" : ""}队列第 ${item.position + 1} 首：${track.title}`}
                      className="queue-row__main"
                      onClick={() => isCurrent ? playerActions.togglePlaying() : void playQueueItem(item)}
                    >
                      <span aria-label={isCurrent ? (playing ? "正在播放" : "已暂停") : undefined} className="queue-row__number">
                        {isCurrent ? <Icon name={playing ? "pause" : "play"} size={12} /> : item.position + 1}
                      </span>
                      <CoverArt artworkUrl={track.artworkUrl} hue={track.hue} size="tiny" title={track.title} trackId={track.id} />
                      <span className="queue-row__meta"><strong>{track.title}</strong><span>{track.artist}</span></span>
                      <span className="queue-row__duration">{track.duration}</span>
                    </button>
                    <button
                      aria-label={`拖动调整 ${track.title} 的顺序`}
                      className="queue-row__drag"
                      draggable={!reordering}
                      onClick={(event) => event.stopPropagation()}
                      onDragEnd={() => { setDragPosition(null); dropSlotRef.current = null; setDropSlot(null); }}
                      onDragStart={(event) => beginDrag(event, item.position)}
                      title="拖动调整顺序"
                    >
                      <Icon name="grip" size={14} />
                    </button>
                    <MenuButton
                      ariaLabel={`队列操作：${track.title}`}
                      items={[
                        { id: "play", label: isCurrent ? (playing ? "暂停" : "继续播放") : "立即播放", icon: "play", onSelect: () => isCurrent ? playerActions.togglePlaying() : playQueueItem(item) },
                        { id: "remove", label: "从队列移除", icon: "x", danger: true, disabled: isCurrent, separatorBefore: true, onSelect: () => removeQueueItem(item.position) },
                        { id: "up", label: "移到下一首", icon: "chevron-left", disabled: isCurrent || item.position <= (currentPosition ?? -1) + 1, onSelect: () => moveQueueItem(item.position, Math.min(total - 1, (currentPosition ?? -1) + 1)) },
                        { id: "down", label: "向后移动", icon: "chevron-right", disabled: isCurrent || item.position >= total - 1, onSelect: () => moveQueueItem(item.position, item.position + 1) },
                      ]}
                    >
                      <Icon name="more" size={16} />
                    </MenuButton>
                  </div>
                </div>
              );
              })}
            </div>
          </div>
          <LocateCurrentButton
            disabled={currentPosition === null || total === 0 || locating}
            locating={locating}
            onClick={() => void locateCurrent()}
          />
        </div>
      </div>
    </aside>
  );
}
