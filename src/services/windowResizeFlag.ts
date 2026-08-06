const SETTLE_MS = 160;

/**
 * Flags `<html data-window-resizing>` while the window is being dragged to a
 * new width. Horizontal drags recompute the whole page layout every frame;
 * CSS keys off the flag to drop live blur surfaces and transitions until the
 * drag settles. Vertical-only drags cause no relayout, so the flag ignores
 * them (window resize events fire for both).
 */
export function startWindowResizeFlag(): () => void {
  const root = document.documentElement;
  let lastWidth = window.innerWidth;
  let settleTimer: number | undefined;

  const clear = () => {
    settleTimer = undefined;
    delete root.dataset.windowResizing;
  };
  const onResize = () => {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    root.dataset.windowResizing = "";
    if (settleTimer !== undefined) window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(clear, SETTLE_MS);
  };

  window.addEventListener("resize", onResize, { passive: true });
  return () => {
    window.removeEventListener("resize", onResize);
    if (settleTimer !== undefined) window.clearTimeout(settleTimer);
    clear();
  };
}
