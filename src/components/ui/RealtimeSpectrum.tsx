import { useEffect, useRef } from "react";
import { backend } from "../../services/backend";

const BAND_COUNT = 64;
const FFT_SIZE = 1024;
const ACTIVE_POLL_MS = 100;
const IDLE_POLL_MS = 1_000;

type RealtimeSpectrumProps = {
  active: boolean;
};

const clearBands = (bands: Float32Array) => bands.fill(0);

export function RealtimeSpectrum({ active }: RealtimeSpectrumProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activeRef = useRef(active);
  const targetBandsRef = useRef(new Float32Array(BAND_COUNT));
  const visibleBandsRef = useRef(new Float32Array(BAND_COUNT));

  useEffect(() => {
    activeRef.current = active;
    if (!active) clearBands(targetBandsRef.current);
  }, [active]);

  useEffect(() => {
    let cancelled = false;
    let timeoutId: number | undefined;
    let consecutiveFailures = 0;

    const poll = async () => {
      if (cancelled) return;

      const startedAt = performance.now();
      const shouldPoll =
        activeRef.current &&
        document.visibilityState === "visible" &&
        document.hasFocus();
      if (shouldPoll) {
        try {
          const snapshot = await backend.audioGetSpectrum(BAND_COUNT, FFT_SIZE);
          if (!cancelled) {
            consecutiveFailures = 0;
            const targets = targetBandsRef.current;
            for (let index = 0; index < BAND_COUNT; index += 1) {
              const value = snapshot.available ? snapshot.bands[index] ?? 0 : 0;
              targets[index] = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
            }
          }
        } catch {
          if (!cancelled) {
            consecutiveFailures += 1;
            clearBands(targetBandsRef.current);
          }
        }
      } else {
        clearBands(targetBandsRef.current);
      }

      if (!cancelled) {
        const elapsed = performance.now() - startedAt;
        const activeDelay = consecutiveFailures > 0
          ? Math.min(1_000, ACTIVE_POLL_MS * 2 ** Math.min(consecutiveFailures, 4))
          : ACTIVE_POLL_MS;
        const delay = shouldPoll ? Math.max(0, activeDelay - elapsed) : IDLE_POLL_MS;
        timeoutId = window.setTimeout(poll, delay);
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const context = canvas.getContext("2d");
    if (!context) return undefined;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frameId = 0;
    let cssWidth = 0;
    let cssHeight = 0;

    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      cssWidth = Math.max(1, bounds.width);
      cssHeight = Math.max(1, bounds.height);
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.round(cssWidth * pixelRatio);
      const height = Math.round(cssHeight * pixelRatio);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();

    const shouldAnimate = () => active && document.visibilityState === "visible" && document.hasFocus();

    const draw = () => {
      frameId = 0;
      context.clearRect(0, 0, cssWidth, cssHeight);

      const targets = targetBandsRef.current;
      const visible = visibleBandsRef.current;
      const centerY = cssHeight / 2;
      const maxHalfHeight = Math.max(1, cssHeight * 0.44);
      const slot = cssWidth / BAND_COUNT;
      const barWidth = Math.max(1.15, Math.min(2, slot * 0.28));
      const attack = reducedMotion ? 0.18 : 0.38;
      const release = reducedMotion ? 0.08 : 0.12;

      context.shadowColor = "rgb(255 255 255 / 18%)";
      context.shadowBlur = 3;

      let framePeak = 0;
      for (let index = 0; index < BAND_COUNT; index += 1) {
        framePeak = Math.max(framePeak, targets[index]);
      }
      const adaptiveGain = Math.min(7, 0.82 / Math.max(framePeak, 0.06));

      for (let index = 0; index < BAND_COUNT; index += 1) {
        const compressed = Math.pow(Math.min(1, targets[index] * adaptiveGain), 0.72);
        const response = compressed > visible[index] ? attack : release;
        visible[index] += (compressed - visible[index]) * response;

        const halfHeight = visible[index] > 0.006
          ? Math.max(0.75, visible[index] * maxHalfHeight)
          : 0;
        if (halfHeight <= 0) continue;

        const alpha = 0.42 + visible[index] * 0.5;
        const x = index * slot + (slot - barWidth) / 2;
        context.fillStyle = `rgb(255 255 255 / ${alpha})`;
        context.fillRect(x, centerY - halfHeight, barWidth, halfHeight * 2);
      }

      if (shouldAnimate()) frameId = window.requestAnimationFrame(draw);
    };

    const syncAnimation = () => {
      if (!shouldAnimate()) {
        if (frameId !== 0) window.cancelAnimationFrame(frameId);
        frameId = 0;
        clearBands(targetBandsRef.current);
        clearBands(visibleBandsRef.current);
        context.clearRect(0, 0, cssWidth, cssHeight);
        return;
      }
      if (frameId === 0) frameId = window.requestAnimationFrame(draw);
    };

    window.addEventListener("focus", syncAnimation);
    window.addEventListener("blur", syncAnimation);
    document.addEventListener("visibilitychange", syncAnimation);
    syncAnimation();
    return () => {
      observer.disconnect();
      if (frameId !== 0) window.cancelAnimationFrame(frameId);
      window.removeEventListener("focus", syncAnimation);
      window.removeEventListener("blur", syncAnimation);
      document.removeEventListener("visibilitychange", syncAnimation);
    };
  }, [active]);

  return (
    <canvas
      aria-label="实时音频频谱"
      className="home-now-playing__spectrum"
      data-testid="home-realtime-spectrum"
      ref={canvasRef}
      role="img"
    />
  );
}
