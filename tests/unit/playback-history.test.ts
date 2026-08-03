import { describe, expect, it } from "vitest";
import { parseArtistCredit } from "../../src/lib/artistCredit";
import {
  isCompletedPlayback,
  isResumeEligible,
  qualifyingPlayThresholdMs,
  rankArtistsByListening,
} from "../../src/lib/playbackHistory";

describe("playback history helpers", () => {
  it("computes qualifying play thresholds for short and normal tracks", () => {
    expect(qualifyingPlayThresholdMs(5_000)).toBe(5_000);
    expect(qualifyingPlayThresholdMs(20_000)).toBe(10_000);
    expect(qualifyingPlayThresholdMs(120_000)).toBe(30_000);
  });

  it("filters resume candidates by completion, played time, and remaining time", () => {
    expect(isCompletedPlayback(91_000, 100_000)).toBe(true);
    expect(isCompletedPlayback(86_000, 100_000)).toBe(true);
    expect(isCompletedPlayback(60_000, 100_000)).toBe(false);

    expect(isResumeEligible({ positionMs: 9_999, durationMs: 100_000, completed: false })).toBe(false);
    expect(isResumeEligible({ positionMs: 10_000, durationMs: 24_000, completed: false })).toBe(false);
    expect(isResumeEligible({ positionMs: 10_000, durationMs: 30_000, completed: false })).toBe(true);
    expect(isResumeEligible({ positionMs: 10_000, durationMs: 30_000, completed: true })).toBe(false);
  });

  it("averages collaboration listening time across contributors and sorts stably", () => {
    const ranked = rankArtistsByListening([
      {
        trackId: "collab",
        artistCredit: parseArtistCredit("A/B/C"),
        listenedMs: 90_000,
        lastPlayedAt: "2026-08-01T10:00:00.000Z",
      },
      {
        trackId: "solo",
        artistCredit: parseArtistCredit("B"),
        listenedMs: 40_000,
        lastPlayedAt: "2026-08-01T11:00:00.000Z",
      },
    ]);

    expect(ranked.map((item) => [item.displayName, item.listenedMs])).toEqual([
      ["B", 70_000],
      ["A", 30_000],
      ["C", 30_000],
    ]);
  });
});
