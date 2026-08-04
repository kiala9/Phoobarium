import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ForwardedRef, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { clampScrollOffset, flushViewMemory, getViewMemory, saveViewMemory, type ViewMemorySnapshot } from "../../lib/viewMemory";

type VirtualMediaGridProps<T> = {
  items: T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  variant?: "album" | "artist";
  hasMore?: boolean;
  loading?: boolean;
  onEndReached?: () => void;
  ensureLoadedThrough?: (index: number) => Promise<boolean>;
  viewKey?: string;
  returnLocation?: ViewMemorySnapshot | null;
};

export type VirtualMediaGridHandle = {
  saveSnapshot: (anchorItemId?: string | null) => ViewMemorySnapshot | null;
};

const COLUMN_GAP = 16;
const ROW_GAP = 24;
const ARTIST_COVER_MAX = 140;
const LOADING_FOOTER_HEIGHT = 48;

function getColumnCount(width: number, minimumCellWidth: number) {
  return Math.max(
    1,
    Math.min(6, Math.floor((Math.max(width, minimumCellWidth) + COLUMN_GAP) / (minimumCellWidth + COLUMN_GAP))),
  );
}

function VirtualMediaGridInner<T>({
  items,
  itemKey,
  renderItem,
  variant = "album",
  hasMore = false,
  loading = false,
  onEndReached,
  ensureLoadedThrough,
  viewKey,
  returnLocation,
}: VirtualMediaGridProps<T>, ref: ForwardedRef<VirtualMediaGridHandle>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const restoredViewKey = useRef<string | null>(null);
  const restoringViewKey = useRef<string | null>(null);
  const minimumCellWidth = variant === "artist" ? 136 : 148;
  const metadataHeight = variant === "artist" ? 68 : 64;
  const [layout, setLayout] = useState({ columns: 1, width: 0 });
  const columns = layout.columns;
  const cellWidth = Math.max(
    minimumCellWidth,
    (Math.max(layout.width, minimumCellWidth) - COLUMN_GAP * (columns - 1)) / columns,
  );
  const visualHeight = variant === "artist" ? Math.min(cellWidth, ARTIST_COVER_MAX) : cellWidth;
  const rowHeight = Math.ceil(visualHeight + metadataHeight + ROW_GAP);
  const rowCount = Math.ceil(items.length / columns);
  const rows = useMemo(
    () => Array.from({ length: rowCount }, (_, row) => items.slice(row * columns, (row + 1) * columns)),
    [columns, items, rowCount],
  );
  const virtualizer = useVirtualizer({
    count: rowCount,
    estimateSize: () => rowHeight,
    getScrollElement: () => scrollRef.current,
    overscan: 1,
  });

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    let resizeFrame: number | undefined;

    const commitWidth = (width: number) => {
      const nextColumns = getColumnCount(width, minimumCellWidth);
      setLayout((current) => current.width === width && current.columns === nextColumns
        ? current
        : { columns: nextColumns, width });
    };

    const update = () => {
      // ResizeObserver can fire several times inside one WebView frame. Commit
      // at most once per animation frame so the grid follows the window instead
      // of freezing for 120 ms and then visibly snapping to the new width.
      if (resizeFrame !== undefined) return;
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = undefined;
        commitWidth(element.clientWidth);
      });
    };

    commitWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (resizeFrame !== undefined) window.cancelAnimationFrame(resizeFrame);
    };
  }, [minimumCellWidth]);

  useEffect(() => {
    virtualizer.measure();
  }, [columns, rowHeight, virtualizer]);

  const visibleRows = virtualizer.getVirtualItems();
  const virtualCanvasHeight = virtualizer.getTotalSize();
  const snapshot = useCallback((anchorItemId?: string | null) => {
    if (!viewKey || !scrollRef.current) return null;
    const container = scrollRef.current;
    const containerRect = container.getBoundingClientRect();
    const active = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>("[data-view-item-id]")
      : null;
    const cells = [...container.querySelectorAll<HTMLElement>("[data-view-item-id]")];
    const anchor = anchorItemId
      ? cells.find((cell) => cell.dataset.viewItemId === anchorItemId) ?? null
      : cells.find((cell) => {
          const rect = cell.getBoundingClientRect();
          return rect.bottom > containerRect.top && rect.top >= containerRect.top;
        }) ?? cells[0] ?? null;
    const anchorRect = anchor?.getBoundingClientRect();
    return saveViewMemory({
      viewKey,
      anchorItemId: anchor?.dataset.viewItemId ?? anchorItemId ?? null,
      anchorItemIndex: anchor?.dataset.viewItemIndex ? Number(anchor.dataset.viewItemIndex) : null,
      anchorOffsetPx: anchorRect ? anchorRect.top - containerRect.top : 0,
      scrollOffsetPx: container.scrollTop,
      focusedItemId: active?.dataset.viewItemId ?? null,
    });
  }, [viewKey]);
  useImperativeHandle(ref, () => ({ saveSnapshot: snapshot }), [snapshot]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || !viewKey) return;
    let saveFrame: number | undefined;
    const saveAfterScroll = () => {
      if (restoringViewKey.current === viewKey) return;
      if (saveFrame !== undefined) return;
      saveFrame = window.requestAnimationFrame(() => {
        saveFrame = undefined;
        snapshot();
      });
    };
    container.addEventListener("scroll", saveAfterScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", saveAfterScroll);
      if (saveFrame !== undefined) window.cancelAnimationFrame(saveFrame);
      snapshot();
      flushViewMemory();
    };
  }, [snapshot, viewKey]);

  useEffect(() => {
    restoredViewKey.current = null;
    restoringViewKey.current = null;
  }, [viewKey]);

  useEffect(() => {
    if (!viewKey || restoredViewKey.current === viewKey || items.length === 0) return;
    const exactReturn = returnLocation?.viewKey === viewKey ? returnLocation : null;
    const memory = exactReturn ?? getViewMemory(viewKey);
    if (!memory) {
      restoredViewKey.current = viewKey;
      restoringViewKey.current = null;
      return;
    }
    if (
      memory.anchorItemIndex !== null &&
      memory.anchorItemIndex >= items.length &&
      ensureLoadedThrough
    ) {
      restoringViewKey.current = viewKey;
      let cancelled = false;
      void ensureLoadedThrough(memory.anchorItemIndex).then((ready) => {
        if (cancelled) return;
        if (ready) return;
        const current = scrollRef.current;
        if (current) {
          current.scrollTop = clampScrollOffset(
            memory.scrollOffsetPx,
            current.scrollHeight - current.clientHeight,
          );
        }
        restoredViewKey.current = viewKey;
        restoringViewKey.current = null;
      });
      return () => {
        cancelled = true;
      };
    }
    restoredViewKey.current = viewKey;
    restoringViewKey.current = viewKey;
    let cancelled = false;
    const container = scrollRef.current;
    if (!container) return;
    container.scrollTop = clampScrollOffset(memory.scrollOffsetPx, container.scrollHeight - container.clientHeight);
    const restoreFrame = () => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (cancelled) return;
          const currentContainer = scrollRef.current;
          if (!currentContainer) return;
          const currentAnchor = memory.anchorItemId
            ? currentContainer.querySelector<HTMLElement>(`[data-view-item-id="${CSS.escape(memory.anchorItemId)}"]`)
            : null;
          if (currentAnchor) {
            const currentRect = currentAnchor.getBoundingClientRect();
            const containerRect = currentContainer.getBoundingClientRect();
            currentContainer.scrollTop = clampScrollOffset(
              currentContainer.scrollTop + currentRect.top - containerRect.top - memory.anchorOffsetPx,
              currentContainer.scrollHeight - currentContainer.clientHeight,
            );
          } else {
            currentContainer.scrollTop = clampScrollOffset(
              memory.scrollOffsetPx,
              currentContainer.scrollHeight - currentContainer.clientHeight,
            );
          }
          const focusId = exactReturn?.focusedItemId ?? exactReturn?.anchorItemId ?? memory.focusedItemId;
          if (focusId) {
            currentContainer
              .querySelector<HTMLElement>(`[data-view-item-id="${CSS.escape(focusId)}"] button`)
              ?.focus({ preventScroll: true });
          }
          restoringViewKey.current = null;
        });
      });
    };
    restoreFrame();
    return () => {
      cancelled = true;
    };
  }, [ensureLoadedThrough, items, returnLocation, viewKey]);

  useEffect(() => {
    if (hasMore && !loading && visibleRows[visibleRows.length - 1]?.index === rowCount - 1) onEndReached?.();
  }, [hasMore, loading, onEndReached, rowCount, visibleRows]);

  return (
    <div className="virtual-media-grid" data-variant={variant} ref={scrollRef}>
      <div
        className="virtual-media-grid__canvas"
        style={{ height: virtualCanvasHeight + (loading ? LOADING_FOOTER_HEIGHT : 0), width: "100%" }}
      >
        {visibleRows.map((virtualRow) => (
          <div
            className={`virtual-media-grid__row virtual-media-grid__row--${variant}`}
            key={virtualRow.key}
            style={{
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              height: rowHeight - ROW_GAP,
              transform: `translateY(${virtualRow.start}px)`,
            }}
          >
            {rows[virtualRow.index].map((item, columnIndex) => (
              <div className="virtual-media-grid__cell" data-view-item-id={itemKey(item)} data-view-item-index={virtualRow.index * columns + columnIndex} key={itemKey(item)}>
                {renderItem(item)}
              </div>
            ))}
          </div>
        ))}
        {loading && (
          <div
            aria-label="正在载入更多内容"
            className="virtual-grid-loading"
            role="status"
            style={{ transform: `translate3d(0, ${virtualCanvasHeight}px, 0)` }}
          >
            <span aria-hidden="true" className="virtual-grid-loading__spinner" />
          </div>
        )}
      </div>
    </div>
  );
}

export const VirtualMediaGrid = forwardRef(VirtualMediaGridInner) as <T>(
  props: VirtualMediaGridProps<T> & { ref?: ForwardedRef<VirtualMediaGridHandle> },
) => ReturnType<typeof VirtualMediaGridInner>;
