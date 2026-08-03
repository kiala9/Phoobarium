import { useEffect, type RefObject } from "react";
import { clampScrollOffset, getViewMemory, saveViewMemory } from "../lib/viewMemory";

type UseScrollViewMemoryOptions<T> = {
  viewKey: string;
  ref: RefObject<HTMLElement | null>;
  items: T[];
  itemKey: (item: T) => string;
  selector?: string;
};

export function useScrollViewMemory<T>({
  viewKey,
  ref,
  items,
  selector = "[data-view-item-id]",
}: UseScrollViewMemoryOptions<T>) {
  useEffect(() => {
    const element = ref.current;
    const memory = getViewMemory(viewKey);
    if (!element || !memory || items.length === 0) return;
    element.scrollTop = clampScrollOffset(memory.scrollOffsetPx, element.scrollHeight - element.clientHeight);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const current = ref.current;
        if (!current) return;
        current.scrollTop = clampScrollOffset(
          memory.scrollOffsetPx,
          current.scrollHeight - current.clientHeight,
        );
        if (memory.focusedItemId) {
          current.querySelector<HTMLElement>(`[data-view-item-id="${CSS.escape(memory.focusedItemId)}"] button`)?.focus({ preventScroll: true });
        }
      });
    });
  }, [items, ref, viewKey]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let saveFrame: number | undefined;
    const save = () => {
      const current = ref.current;
      if (!current) return;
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
      saveViewMemory({
        viewKey,
        anchorItemId: anchor?.dataset.viewItemId ?? null,
        anchorOffsetPx: anchorRect ? anchorRect.top - containerRect.top : 0,
        scrollOffsetPx: current.scrollTop,
        focusedItemId: active?.dataset.viewItemId ?? null,
      });
    };
    const saveAfterScroll = () => {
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
      save();
    };
  }, [ref, selector, viewKey]);
}
