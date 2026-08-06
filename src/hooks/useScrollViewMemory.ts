import { useEffect, useRef, type RefObject } from "react";
import { clampScrollOffset, flushViewMemory, getViewMemory, saveViewMemory } from "../lib/viewMemory";

type UseScrollViewMemoryOptions<T> = {
  viewKey: string;
  ref: RefObject<HTMLElement | null>;
  items: T[];
  itemKey: (item: T) => string;
  ensureLoadedThrough?: (index: number) => Promise<boolean>;
  selector?: string;
};

export function useScrollViewMemory<T>({
  viewKey,
  ref,
  items,
  itemKey,
  ensureLoadedThrough,
  selector = "[data-view-item-id]",
}: UseScrollViewMemoryOptions<T>) {
  const restoringViewKey = useRef<string | null>(null);
  const restoredViewKey = useRef<string | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (restoredViewKey.current && restoredViewKey.current !== viewKey) {
      restoredViewKey.current = null;
      restoringViewKey.current = null;
    }
    if (!element || items.length === 0 || restoredViewKey.current === viewKey) return;
    const memory = getViewMemory(viewKey);
    if (!memory) {
      restoredViewKey.current = viewKey;
      restoringViewKey.current = null;
      return;
    }
    if (memory.anchorItemIndex !== null && memory.anchorItemIndex >= items.length && ensureLoadedThrough) {
      restoringViewKey.current = viewKey;
      let cancelled = false;
      void ensureLoadedThrough(memory.anchorItemIndex).then((ready) => {
        if (cancelled) return;
        if (!ready) {
          const current = ref.current;
          if (current) current.scrollTop = clampScrollOffset(memory.scrollOffsetPx, current.scrollHeight - current.clientHeight);
          restoredViewKey.current = viewKey;
          restoringViewKey.current = null;
        }
      });
      return () => {
        cancelled = true;
      };
    }
    restoredViewKey.current = viewKey;
    restoringViewKey.current = viewKey;
    element.scrollTop = clampScrollOffset(memory.scrollOffsetPx, element.scrollHeight - element.clientHeight);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const current = ref.current;
        if (!current) return;
        const anchor = memory.anchorItemId
          ? current.querySelector<HTMLElement>(`[data-view-item-id="${CSS.escape(memory.anchorItemId)}"]`)
          : null;
        if (anchor) {
          const anchorRect = anchor.getBoundingClientRect();
          const containerRect = current.getBoundingClientRect();
          current.scrollTop = clampScrollOffset(
            current.scrollTop + anchorRect.top - containerRect.top - memory.anchorOffsetPx,
            current.scrollHeight - current.clientHeight,
          );
        } else {
          current.scrollTop = clampScrollOffset(
            memory.scrollOffsetPx,
            current.scrollHeight - current.clientHeight,
          );
        }
        if (memory.focusedItemId) {
          current.querySelector<HTMLElement>(`[data-view-item-id="${CSS.escape(memory.focusedItemId)}"] button`)?.focus({ preventScroll: true });
        }
        restoringViewKey.current = null;
      });
    });
  }, [ensureLoadedThrough, itemKey, items, ref, viewKey]);

  useEffect(() => {
    restoredViewKey.current = null;
    restoringViewKey.current = null;
  }, [viewKey]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let saveFrame: number | undefined;
    const lastLiveScrollTop = { current: element.scrollTop };
    const lastSavedScrollTop = { current: element.scrollTop };
    const save = () => {
      const current = ref.current;
      if (!current) return;
      lastSavedScrollTop.current = current.scrollTop;
      const containerRect = current.getBoundingClientRect();
      const active = document.activeElement instanceof HTMLElement
        ? document.activeElement.closest<HTMLElement>(selector)
        : null;
      const cells = [...current.querySelectorAll<HTMLElement>(selector)];
      const anchor = cells.find((cell) => {
        const rect = cell.getBoundingClientRect();
        return rect.bottom > containerRect.top && rect.top >= containerRect.top;
      }) ?? cells[0] ?? null;
      const anchorRect = anchor?.getBoundingClientRect();
      const anchorIndex = anchor?.dataset.viewItemIndex
        ? Number(anchor.dataset.viewItemIndex)
        : anchor
          ? items.findIndex((item) => itemKey(item) === anchor.dataset.viewItemId)
          : -1;
      saveViewMemory({
        viewKey,
        anchorItemId: anchor?.dataset.viewItemId ?? null,
        anchorItemIndex: anchorIndex >= 0 ? anchorIndex : null,
        anchorOffsetPx: anchorRect ? anchorRect.top - containerRect.top : 0,
        scrollOffsetPx: current.scrollTop,
        focusedItemId: active?.dataset.viewItemId ?? null,
      });
    };
    const saveAfterScroll = () => {
      // Record the live offset synchronously: a cleanup that runs after React
      // has already swapped in the next view would otherwise persist the
      // browser-clamped (≈0) scrollTop under this view's key.
      lastLiveScrollTop.current = element.scrollTop;
      if (restoringViewKey.current === viewKey) return;
      if (saveFrame !== undefined) return;
      saveFrame = window.requestAnimationFrame(() => {
        saveFrame = undefined;
        save();
      });
    };
    element.addEventListener("scroll", saveAfterScroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", saveAfterScroll);
      if (saveFrame !== undefined) window.cancelAnimationFrame(saveFrame);
      // Never read the DOM here: on a viewKey switch this cleanup runs after
      // the next view is already committed, so DOM-derived fields belong to
      // the wrong page. Only top up an unscrolled gap from the live ref.
      if (lastLiveScrollTop.current !== lastSavedScrollTop.current) {
        saveViewMemory({
          viewKey,
          anchorItemId: null,
          anchorItemIndex: null,
          anchorOffsetPx: 0,
          scrollOffsetPx: lastLiveScrollTop.current,
          focusedItemId: null,
        });
      }
      flushViewMemory();
    };
  }, [items, itemKey, ref, selector, viewKey]);
}
