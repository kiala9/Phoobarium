import { backend } from "./backend";

const BAND_COUNT = 64;
const FFT_SIZE = 1024;
const ACTIVE_POLL_MS = 100;
const IDLE_POLL_MS = 1_000;
const LOW_BAND_COUNT = 8;
const MIN_ONSET_GAP_MS = 240;

/**
 * Spectral-flux onset detector over the low (bass) bands. A beat is a sudden
 * low-band energy rise that clears an adaptive threshold (EMA of recent
 * flux); `minGapMs` caps the rate so even breakneck tracks stay readable.
 */
export const createOnsetDetector = (options?: {
  lowBandCount?: number;
  minGapMs?: number;
  thresholdScale?: number;
  thresholdFloor?: number;
}) => {
  const lowBandCount = options?.lowBandCount ?? LOW_BAND_COUNT;
  const minGapMs = options?.minGapMs ?? MIN_ONSET_GAP_MS;
  const thresholdScale = options?.thresholdScale ?? 2.2;
  const thresholdFloor = options?.thresholdFloor ?? 0.015;
  let previousEnergy = 0;
  let fluxAverage = 0;
  let lastOnsetAt = Number.NEGATIVE_INFINITY;
  let initialized = false;

  return (bands: ArrayLike<number>, now: number): boolean => {
    let energy = 0;
    const limit = Math.min(lowBandCount, bands.length);
    for (let index = 0; index < limit; index += 1) {
      energy += bands[index] * bands[index];
    }
    if (!initialized) {
      // First frame establishes the baseline; it is not a beat.
      initialized = true;
      previousEnergy = energy;
      return false;
    }
    const flux = Math.max(0, energy - previousEnergy);
    previousEnergy = energy;
    const threshold = fluxAverage * thresholdScale + thresholdFloor;
    fluxAverage += (flux - fluxAverage) * 0.12;
    if (flux > threshold && now - lastOnsetAt >= minGapMs) {
      lastOnsetAt = now;
      return true;
    }
    return false;
  };
};

type BeatListener = (at: number) => void;
type BandsListener = (bands: Float32Array) => void;

/**
 * Single spectrum poller for the app shell. RealtimeSpectrum renders the
 * bands; the hero progress marker fires friction-spark bursts on beat onsets,
 * so the spark cadence follows the song's actual tempo instead of a fixed
 * timer — no BPM metadata required.
 */
class BeatPulse {
  private beatListeners = new Set<BeatListener>();
  private bandsListeners = new Set<BandsListener>();
  private detect = createOnsetDetector();
  private timeoutId: number | undefined;
  private consecutiveFailures = 0;

  subscribeBeat = (listener: BeatListener): (() => void) => {
    this.beatListeners.add(listener);
    this.ensurePolling();
    return () => {
      this.beatListeners.delete(listener);
      this.maybeStop();
    };
  };

  subscribeBands = (listener: BandsListener): (() => void) => {
    this.bandsListeners.add(listener);
    this.ensurePolling();
    return () => {
      this.bandsListeners.delete(listener);
      this.maybeStop();
    };
  };

  private maybeStop = () => {
    if (this.beatListeners.size > 0 || this.bandsListeners.size > 0) return;
    if (this.timeoutId !== undefined) window.clearTimeout(this.timeoutId);
    this.timeoutId = undefined;
  };

  private ensurePolling = () => {
    if (this.timeoutId !== undefined) return;
    void this.poll();
  };

  private poll = async () => {
    if (this.beatListeners.size === 0 && this.bandsListeners.size === 0) {
      this.timeoutId = undefined;
      return;
    }
    const startedAt = performance.now();
    const active = document.visibilityState === "visible" && document.hasFocus();
    if (active) {
      try {
        const snapshot = await backend.audioGetSpectrum(BAND_COUNT, FFT_SIZE);
        this.consecutiveFailures = 0;
        const bands = new Float32Array(BAND_COUNT);
        for (let index = 0; index < BAND_COUNT; index += 1) {
          const value = snapshot.available ? snapshot.bands[index] ?? 0 : 0;
          bands[index] = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
        }
        for (const listener of this.bandsListeners) listener(bands);
        if (snapshot.available && this.detect(bands, startedAt)) {
          for (const listener of this.beatListeners) listener(startedAt);
        }
      } catch {
        this.consecutiveFailures += 1;
        // Mirror the old inline poller: failures dim the spectrum to silence.
        const empty = new Float32Array(BAND_COUNT);
        for (const listener of this.bandsListeners) listener(empty);
      }
    }
    const elapsed = performance.now() - startedAt;
    const activeDelay = this.consecutiveFailures > 0
      ? Math.min(1_000, ACTIVE_POLL_MS * 2 ** Math.min(this.consecutiveFailures, 4))
      : ACTIVE_POLL_MS;
    const delay = active ? Math.max(0, activeDelay - elapsed) : IDLE_POLL_MS;
    this.timeoutId = window.setTimeout(() => void this.poll(), delay);
  };
}

export const beatPulse = new BeatPulse();
