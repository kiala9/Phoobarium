import { listen } from "@tauri-apps/api/event";
import { isTauriRuntime } from "../store/libraryStore";
import { getMountedArtworkCount, trimArtworkRequests } from "../components/ui/CoverArt";

export type MemoryPressure = "normal" | "elevated" | "critical";

export type MemorySample = {
  /** usedJSHeapSize / jsHeapSizeLimit; null when the engine does not report it. */
  heapRatio: number | null;
  /** WebView2 working set in MB as reported by the Rust sampler; null elsewhere. */
  webviewTotalMb: number | null;
  /** Cover bitmaps currently mounted in the DOM. */
  mountedArtwork: number;
};

export const ELEVATED_WEBVIEW_MB = 250;
export const CRITICAL_WEBVIEW_MB = 320;
export const ELEVATED_HEAP_RATIO = 0.6;
export const CRITICAL_HEAP_RATIO = 0.8;
export const ELEVATED_MOUNTED_ARTWORK = 400;

const SAMPLE_INTERVAL_MS = 2_000;
const DEESCALATE_SAMPLES = 3;
const PRESSURE_RANK: Record<MemoryPressure, number> = { normal: 0, elevated: 1, critical: 2 };

export const classifySample = (sample: MemorySample): MemoryPressure => {
  if (
    (sample.webviewTotalMb ?? 0) >= CRITICAL_WEBVIEW_MB ||
    (sample.heapRatio ?? 0) >= CRITICAL_HEAP_RATIO
  ) {
    return "critical";
  }
  if (
    (sample.webviewTotalMb ?? 0) >= ELEVATED_WEBVIEW_MB ||
    (sample.heapRatio ?? 0) >= ELEVATED_HEAP_RATIO ||
    sample.mountedArtwork >= ELEVATED_MOUNTED_ARTWORK
  ) {
    return "elevated";
  }
  return "normal";
};

export type MemoryGovernorDeps = {
  sampleHeapRatio?: () => number | null;
  mountedArtworkCount?: () => number;
  trimArtwork?: (keepRatio: number) => void;
};

/** Breakdown emitted by the Rust memory monitor on `memory-usage`. */
export type MemoryUsagePayload = {
  webview_mb: number;
  host_mb: number;
  backend_mb: number;
};

const defaultHeapRatio = () => {
  if (typeof performance === "undefined") return null;
  const memory = (
    performance as unknown as {
      memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
    }
  ).memory;
  if (!memory || !memory.jsHeapSizeLimit) return null;
  return memory.usedJSHeapSize / memory.jsHeapSizeLimit;
};

export type MemoryGovernor = {
  start: () => void;
  stop: () => void;
  pressure: () => MemoryPressure;
  /** Feed the real WebView2 working set (MB) reported by the Rust sampler. */
  noteWebviewUsage: (totalMb: number) => void;
  /** Run one sampling pass synchronously. Shared by the interval and tests. */
  sampleNow: () => MemoryPressure;
  /** Force a one-shot reclaim at the given level (e.g. the window was minimized). */
  requestTrim: (level: Exclude<MemoryPressure, "normal">) => void;
};

export const createMemoryGovernor = (deps: MemoryGovernorDeps = {}): MemoryGovernor => {
  const sampleHeapRatio = deps.sampleHeapRatio ?? defaultHeapRatio;
  const mountedArtworkCount = deps.mountedArtworkCount ?? getMountedArtworkCount;
  const trimArtwork = deps.trimArtwork ?? trimArtworkRequests;

  let pressure: MemoryPressure = "normal";
  let webviewTotalMb: number | null = null;
  let calmStreak = 0;
  let intervalId: number | undefined;
  let unlistenUsage: (() => void) | undefined;
  let started = false;

  const publish = () => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.memoryPressure = pressure;
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("foobaka:memory-pressure", { detail: { pressure } }));
    }
  };

  const runTrimActions = (level: Exclude<MemoryPressure, "normal">) => {
    if (level === "critical") {
      trimArtwork(0);
      if (typeof window !== "undefined") {
        // Mounted CoverArt instances self-check against the viewport and
        // detach offscreen bitmaps so WebView2 can release the decoded
        // surfaces instead of waiting for a memory-pressure GC.
        window.dispatchEvent(new CustomEvent("foobaka:release-artwork"));
      }
      return;
    }
    trimArtwork(0.5);
  };

  const setPressure = (next: MemoryPressure) => {
    if (next === pressure) return;
    const escalated = PRESSURE_RANK[next] > PRESSURE_RANK[pressure];
    pressure = next;
    if (escalated && next !== "normal") runTrimActions(next);
    publish();
  };

  const sampleNow = () => {
    if (typeof document !== "undefined" && document.hidden) {
      // While parked the renderer may be suspended and the Rust monitor
      // reclaims natively; sampling here would only keep the page awake.
      return pressure;
    }
    const classified = classifySample({
      heapRatio: sampleHeapRatio(),
      webviewTotalMb,
      mountedArtwork: mountedArtworkCount(),
    });
    if (PRESSURE_RANK[classified] > PRESSURE_RANK[pressure]) {
      // Escalate immediately; a browsing burst can double the working set in
      // seconds, so waiting for a streak here would defeat the purpose.
      calmStreak = 0;
      setPressure(classified);
    } else if (PRESSURE_RANK[classified] < PRESSURE_RANK[pressure]) {
      calmStreak += 1;
      if (calmStreak >= DEESCALATE_SAMPLES) {
        calmStreak = 0;
        setPressure(classified);
      }
    } else {
      calmStreak = 0;
    }
    return pressure;
  };

  const requestTrim: MemoryGovernor["requestTrim"] = (level) => {
    if (PRESSURE_RANK[level] > PRESSURE_RANK[pressure]) {
      setPressure(level);
      return;
    }
    runTrimActions(level);
  };

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      // Closing the window parks Foobaka in the tray (see lib.rs). Reclaim
      // immediately instead of waiting for the sampler to notice.
      calmStreak = 0;
      setPressure("critical");
    }
  };

  const onExternalTrim = () => requestTrim("critical");

  const start = () => {
    if (started) return;
    started = true;
    publish();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("foobaka:memory-trim", onExternalTrim);
      intervalId = window.setInterval(sampleNow, SAMPLE_INTERVAL_MS);
    }
    if (isTauriRuntime()) {
      void listen<MemoryUsagePayload>("memory-usage", (event) => {
        const webviewMb = event.payload?.webview_mb;
        webviewTotalMb =
          typeof webviewMb === "number" && Number.isFinite(webviewMb) ? webviewMb : null;
      }).then((unlisten) => {
        unlistenUsage = unlisten;
      });
    }
  };

  const stop = () => {
    if (!started) return;
    started = false;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("foobaka:memory-trim", onExternalTrim);
      if (intervalId !== undefined) window.clearInterval(intervalId);
    }
    unlistenUsage?.();
    unlistenUsage = undefined;
    intervalId = undefined;
  };

  return {
    start,
    stop,
    pressure: () => pressure,
    noteWebviewUsage: (totalMb) => {
      webviewTotalMb = totalMb;
    },
    sampleNow,
    requestTrim,
  };
};

export const memoryGovernor = createMemoryGovernor();
