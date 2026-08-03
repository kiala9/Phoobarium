export const VIEW_MEMORY_MAX_ENTRIES = 64;

export type ViewMemorySnapshot = {
  viewKey: string;
  anchorItemId: string | null;
  anchorOffsetPx: number;
  scrollOffsetPx: number;
  focusedItemId: string | null;
  savedAt: number;
};

export type ViewMemorySaveInput = Omit<ViewMemorySnapshot, "savedAt"> & {
  savedAt?: number;
};

const snapshots = new Map<string, ViewMemorySnapshot>();

export function makeViewKey(parts: Array<string | number | null | undefined | boolean>): string {
  return parts.map((part) => encodeURIComponent(String(part ?? ""))).join("|");
}

export function saveViewMemory(input: ViewMemorySaveInput, now = Date.now()): ViewMemorySnapshot {
  const snapshot: ViewMemorySnapshot = {
    ...input,
    anchorItemId: input.anchorItemId ?? null,
    focusedItemId: input.focusedItemId ?? null,
    anchorOffsetPx: Number.isFinite(input.anchorOffsetPx) ? input.anchorOffsetPx : 0,
    scrollOffsetPx: Math.max(0, Number.isFinite(input.scrollOffsetPx) ? input.scrollOffsetPx : 0),
    savedAt: input.savedAt ?? now,
  };
  snapshots.delete(snapshot.viewKey);
  snapshots.set(snapshot.viewKey, snapshot);
  while (snapshots.size > VIEW_MEMORY_MAX_ENTRIES) {
    const oldestKey = snapshots.keys().next().value;
    if (oldestKey === undefined) break;
    snapshots.delete(oldestKey);
  }
  return snapshot;
}

export function getViewMemory(viewKey: string): ViewMemorySnapshot | null {
  const snapshot = snapshots.get(viewKey);
  if (!snapshot) return null;
  snapshots.delete(viewKey);
  snapshots.set(viewKey, snapshot);
  return snapshot;
}

export function deleteViewMemory(viewKey: string): void {
  snapshots.delete(viewKey);
}

export function clearViewMemory(): void {
  snapshots.clear();
}

export function clampScrollOffset(value: number, maxScroll: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Math.max(0, maxScroll), value));
}
