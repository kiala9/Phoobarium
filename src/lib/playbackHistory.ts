import type { ArtistCredit } from "./artistCredit";

export const RESUME_MIN_PLAYED_MS = 10_000;
export const RESUME_MIN_REMAINING_MS = 15_000;
export const COMPLETION_REMAINING_MS = 15_000;
export const COMPLETION_RATIO = 0.9;
export const LISTENING_RETENTION_DAYS = 90;

export type PlaybackResumeRecord = {
  trackId: string;
  positionMs: number;
  durationMs: number;
  updatedAt: string;
  completed: boolean;
};

export type ListeningDailyRecord = {
  trackId: string;
  localDay: string;
  listenedMs: number;
  qualifyingPlays: number;
  lastPlayedAt: string;
};

export type ArtistListeningInput = {
  trackId: string;
  artistCredit: ArtistCredit;
  listenedMs: number;
  lastPlayedAt: string;
};

export type RankedArtistListening = {
  artistId: string;
  displayName: string;
  listenedMs: number;
  lastPlayedAt: string;
};

export function qualifyingPlayThresholdMs(durationMs: number): number {
  const normalized = Math.max(0, durationMs);
  return Math.min(normalized, Math.max(10_000, Math.min(30_000, normalized * 0.5)));
}

export function isCompletedPlayback(positionMs: number, durationMs: number): boolean {
  const duration = Math.max(0, durationMs);
  if (duration <= 0) return false;
  const position = Math.max(0, Math.min(positionMs, duration));
  return position >= duration * COMPLETION_RATIO || duration - position <= COMPLETION_REMAINING_MS;
}

export function isResumeEligible(record: Pick<PlaybackResumeRecord, "positionMs" | "durationMs" | "completed">): boolean {
  const duration = Math.max(0, record.durationMs);
  const position = Math.max(0, Math.min(record.positionMs, duration));
  if (duration <= 0 || record.completed) return false;
  return position >= RESUME_MIN_PLAYED_MS && duration - position >= RESUME_MIN_REMAINING_MS;
}

export function localDayKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function rankArtistsByListening(inputs: ArtistListeningInput[]): RankedArtistListening[] {
  const ranked = new Map<string, RankedArtistListening>();
  for (const input of inputs) {
    const contributors = input.artistCredit.contributors.filter((item, index, all) =>
      all.findIndex((candidate) => candidate.artistId === item.artistId) === index,
    );
    const safeContributors = contributors.length > 0
      ? contributors
      : [{ artistId: `artist:${input.artistCredit.raw.toLocaleLowerCase() || "unknown"}`, displayName: input.artistCredit.raw || "Unknown Artist" }];
    const share = input.listenedMs / safeContributors.length;
    for (const contributor of safeContributors) {
      const current = ranked.get(contributor.artistId);
      if (!current) {
        ranked.set(contributor.artistId, {
          artistId: contributor.artistId,
          displayName: contributor.displayName,
          listenedMs: share,
          lastPlayedAt: input.lastPlayedAt,
        });
      } else {
        current.listenedMs += share;
        if (input.lastPlayedAt > current.lastPlayedAt) current.lastPlayedAt = input.lastPlayedAt;
      }
    }
  }
  return [...ranked.values()].sort((left, right) =>
    right.listenedMs - left.listenedMs ||
    right.lastPlayedAt.localeCompare(left.lastPlayedAt) ||
    left.artistId.localeCompare(right.artistId),
  );
}
