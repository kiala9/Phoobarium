import { describe, expect, it } from "vitest";
import { createOnsetDetector } from "../../src/services/beatPulse";

const bandsWithLowEnergy = (energy: number, count = 64) => {
  const bands = new Array(count).fill(0);
  // energy is the sum of squares across the first 8 bands; distribute evenly.
  bands.fill(Math.sqrt(energy / 8), 0, 8);
  return bands;
};

describe("createOnsetDetector", () => {
  it("stays silent on flat energy", () => {
    const detect = createOnsetDetector();
    const onsets = Array.from({ length: 40 }, (_, index) => detect(bandsWithLowEnergy(0.5), index * 100));
    expect(onsets.every((onset) => onset === false)).toBe(true);
  });

  it("fires on a sudden low-band rise, then enforces the minimum gap", () => {
    const detect = createOnsetDetector();
    // Warm up the adaptive threshold with quiet frames.
    for (let index = 0; index < 10; index += 1) detect(bandsWithLowEnergy(0.1), index * 100);
    expect(detect(bandsWithLowEnergy(1.6), 1_000)).toBe(true);
    expect(detect(bandsWithLowEnergy(3.2), 1_100)).toBe(false);
    expect(detect(bandsWithLowEnergy(5.2), 1_300)).toBe(true);
  });

  it("adapts to repeated identical rises so only true accents fire", () => {
    const detect = createOnsetDetector();
    const results: boolean[] = [];
    for (let index = 0; index < 30; index += 1) {
      detect(bandsWithLowEnergy(0.1), index * 500);
      results.push(detect(bandsWithLowEnergy(1.0), index * 500 + 250));
    }
    const lateOnsets = results.slice(15).filter(Boolean);
    expect(lateOnsets.length).toBeLessThanOrEqual(2);
  });

  it("does not treat an energy drop as a beat", () => {
    const detect = createOnsetDetector();
    detect(bandsWithLowEnergy(2.0), 0);
    expect(detect(bandsWithLowEnergy(0.1), 300)).toBe(false);
  });
});
