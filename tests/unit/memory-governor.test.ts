/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifySample,
  createMemoryGovernor,
  type MemoryGovernor,
} from "../../src/services/memoryGovernor";

const makeGovernor = (deps: Parameters<typeof createMemoryGovernor>[0] = {}) => {
  const trimArtwork = vi.fn();
  const governor = createMemoryGovernor({
    sampleHeapRatio: () => null,
    mountedArtworkCount: () => 0,
    trimArtwork,
    ...deps,
  });
  return { governor, trimArtwork };
};

describe("classifySample", () => {
  it("classifies by real WebView2 working set first", () => {
    expect(classifySample({ heapRatio: null, webviewTotalMb: 180, mountedArtwork: 0 })).toBe("normal");
    expect(classifySample({ heapRatio: null, webviewTotalMb: 280, mountedArtwork: 0 })).toBe("elevated");
    expect(classifySample({ heapRatio: null, webviewTotalMb: 400, mountedArtwork: 0 })).toBe("critical");
  });

  it("falls back to heap ratio and mounted artwork when no working set is known", () => {
    expect(classifySample({ heapRatio: 0.85, webviewTotalMb: null, mountedArtwork: 0 })).toBe("critical");
    expect(classifySample({ heapRatio: 0.65, webviewTotalMb: null, mountedArtwork: 0 })).toBe("elevated");
    expect(classifySample({ heapRatio: null, webviewTotalMb: null, mountedArtwork: 500 })).toBe("elevated");
    expect(classifySample({ heapRatio: null, webviewTotalMb: null, mountedArtwork: 12 })).toBe("normal");
  });
});

describe("memory governor", () => {
  let active: MemoryGovernor | null = null;

  afterEach(() => {
    active?.stop();
    active = null;
    delete document.documentElement.dataset.memoryPressure;
  });

  it("escalates immediately on critical usage and clears the artwork caches", () => {
    const { governor, trimArtwork } = makeGovernor();
    active = governor;
    const pressures: string[] = [];
    window.addEventListener("foobaka:memory-pressure", (event) => {
      pressures.push((event as CustomEvent<{ pressure: string }>).detail.pressure);
    });
    const releases: string[] = [];
    window.addEventListener("foobaka:release-artwork", () => releases.push("released"));

    governor.start();
    governor.noteWebviewUsage(1_600);
    expect(governor.sampleNow()).toBe("critical");

    expect(trimArtwork).toHaveBeenCalledWith(0);
    expect(releases).toHaveLength(1);
    expect(document.documentElement.dataset.memoryPressure).toBe("critical");
    expect(pressures).toContain("critical");
  });

  it("halves the caches on elevated pressure", () => {
    const { governor, trimArtwork } = makeGovernor();
    active = governor;
    governor.start();
    governor.noteWebviewUsage(280);
    expect(governor.sampleNow()).toBe("elevated");
    expect(trimArtwork).toHaveBeenCalledWith(0.5);
  });

  it("de-escalates only after a streak of calm samples", () => {
    const { governor } = makeGovernor();
    active = governor;
    governor.start();
    governor.noteWebviewUsage(1_600);
    governor.sampleNow();
    expect(governor.pressure()).toBe("critical");

    governor.noteWebviewUsage(150);
    governor.sampleNow();
    governor.sampleNow();
    expect(governor.pressure()).toBe("critical");
    governor.sampleNow();
    expect(governor.pressure()).toBe("normal");
    expect(document.documentElement.dataset.memoryPressure).toBe("normal");
  });

  it("reclaims immediately when the window is hidden", () => {
    const { governor, trimArtwork } = makeGovernor();
    active = governor;
    governor.start();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(governor.pressure()).toBe("critical");
    expect(trimArtwork).toHaveBeenCalledWith(0);
    visibility.mockRestore();
  });

  it("honors an external trim request from the Rust monitor", () => {
    const { governor, trimArtwork } = makeGovernor();
    active = governor;
    governor.start();
    window.dispatchEvent(new Event("foobaka:memory-trim"));
    expect(governor.pressure()).toBe("critical");
    expect(trimArtwork).toHaveBeenCalledWith(0);
  });
});
