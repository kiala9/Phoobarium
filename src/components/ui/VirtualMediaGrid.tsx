import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

type VirtualMediaGridProps<T> = {
  items: T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  variant?: "album" | "artist";
  hasMore?: boolean;
  loading?: boolean;
  onEndReached?: () => void;
};

const COLUMN_GAP = 16;
const ROW_GAP = 24;

function getColumnCount(width: number, minimumCellWidth: number) {
  return Math.max(
    1,
    Math.min(6, Math.floor((Math.max(width, minimumCellWidth) + COLUMN_GAP) / (minimumCellWidth + COLUMN_GAP))),
  );
}

export function VirtualMediaGrid<T>({
  items,
  itemKey,
  renderItem,
  variant = "album",
  hasMore = false,
  loading = false,
  onEndReached,
}: VirtualMediaGridProps<T>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const minimumCellWidth = variant === "artist" ? 136 : 148;
  const metadataHeight = variant === "artist" ? 68 : 64;
  const [layout, setLayout] = useState({ columns: 1, width: 0 });
  const columns = layout.columns;
  const cellWidth = Math.max(
    minimumCellWidth,
    (Math.max(layout.width, minimumCellWidth) - COLUMN_GAP * (columns - 1)) / columns,
  );
  const rowHeight = Math.ceil(cellWidth + metadataHeight + ROW_GAP);
  const rowCount = Math.ceil(items.length / columns);
  const rows = useMemo(
    () => Array.from({ length: rowCount }, (_, row) => items.slice(row * columns, (row + 1) * columns)),
    [columns, items, rowCount],
  );
  const virtualizer = useVirtualizer({
    count: rowCount,
    estimateSize: () => rowHeight,
    getScrollElement: () => scrollRef.current,
    overscan: 2,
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
  useEffect(() => {
    if (hasMore && !loading && visibleRows[visibleRows.length - 1]?.index === rowCount - 1) onEndReached?.();
  }, [hasMore, loading, onEndReached, rowCount, visibleRows]);

  return (
    <div className="virtual-media-grid" data-variant={variant} ref={scrollRef}>
      <div
        className="virtual-media-grid__canvas"
        style={{ height: virtualizer.getTotalSize(), width: "100%" }}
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
            {rows[virtualRow.index].map((item) => (
              <div className="virtual-media-grid__cell" key={itemKey(item)}>
                {renderItem(item)}
              </div>
            ))}
          </div>
        ))}
      </div>
      {loading && <div className="virtual-grid-loading" role="status">正在载入…</div>}
    </div>
  );
}
