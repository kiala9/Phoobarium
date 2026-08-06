/** Pure helpers for the home "继续播放" context list: a strict MRU stack. */

export const RESUME_LIST_LIMIT = 5;

export type ResumePhase = "idle" | "switching" | "establishing";

export type ResumePending = {
  targetId: string;
  trackId: string;
  outgoingId: string | null;
  confirmationRevision: number;
  historyCommitted: boolean;
  /** True when the row was inserted as a local loading placeholder for a new queue. */
  provisional?: boolean;
};

export type ResumeIdentity = { contextId: string };

/** Minimal shape for executable-queue fingerprinting (matches PlaybackResumeItem.source). */
export type ResumeQueueSource = {
  type: string;
  trackIds?: string[];
} | null | undefined;

export type ResumeWithSource = ResumeIdentity & {
  source?: ResumeQueueSource;
  updatedAt?: string;
};

/** Pin a resume context to the head so UI never settles on a stale outgoing row. */
export const pinResumeContext = <T extends ResumeIdentity>(
  rows: T[],
  contextId: string,
): T[] | null => {
  const activeIndex = rows.findIndex((item) => item.contextId === contextId);
  if (activeIndex < 0) return null;
  if (activeIndex === 0) return rows;
  const activeRow = rows[activeIndex];
  return [activeRow, ...rows.filter((_, index) => index !== activeIndex)];
};

/**
 * Cap list length from the tail. With MRU discipline the active context is
 * always the head, so tail eviction is the only eviction the stack needs.
 */
export const capResumeRows = <T extends ResumeIdentity>(
  rows: T[],
  limit = RESUME_LIST_LIMIT,
  protectId?: string | null,
): T[] => {
  const max = Math.max(0, limit);
  if (rows.length <= max) return rows;
  if (!protectId) return rows.slice(0, max);
  const protectedRow = rows.find((row) => row.contextId === protectId);
  if (!protectedRow) return rows.slice(0, max);
  const rest = rows.filter((row) => row.contextId !== protectId).slice(0, Math.max(0, max - 1));
  return [protectedRow, ...rest];
};

/**
 * Fingerprint for multi-track explicit queues. Null when the row is not an
 * executable multi-track snapshot (do not merge by content in that case).
 */
export const executableQueueKey = (row: ResumeWithSource): string | null => {
  const source = row.source;
  if (!source || source.type !== "explicit") return null;
  const trackIds = source.trackIds;
  if (!trackIds || trackIds.length <= 1) return null;
  return trackIds.join("\u001f");
};

export const sameExecutableQueue = (
  left: ResumeWithSource | null | undefined,
  right: ResumeWithSource | null | undefined,
): boolean => {
  if (!left || !right) return false;
  if (left.contextId === right.contextId) return true;
  const leftKey = executableQueueKey(left);
  const rightKey = executableQueueKey(right);
  return leftKey !== null && leftKey === rightKey;
};

/**
 * The only reorder the stack allows: move `contextId` to the front (MRU head),
 * every other row keeps its relative order, tail evicted beyond the limit.
 */
export const mruActivate = <T extends ResumeIdentity>(
  rows: T[],
  contextId: string,
  limit = RESUME_LIST_LIMIT,
): T[] | null => {
  const pinned = pinResumeContext(rows, contextId);
  return pinned ? capResumeRows(pinned, limit) : null;
};

/**
 * Insert a brand-new row as the MRU head (new queue established). Any stale
 * entry with the same id is dropped first; the oldest (tail) row is evicted
 * beyond the limit. The head is never evicted.
 */
export const mruInsert = <T extends ResumeIdentity>(
  rows: T[],
  row: T,
  limit = RESUME_LIST_LIMIT,
): T[] => capResumeRows([row, ...rows.filter((item) => item.contextId !== row.contextId)], limit);

/**
 * Apply a backend snapshot to the MRU stack.
 *
 * Contract (rewritten after the patch-era regressions — rows vanishing,
 * reappearing at the bottom, order avalanches, >5 rows):
 * - **Order never changes.** `next[i]` is `local[i]` (or its confirmed twin id).
 * - **Membership never changes.** Ids missing from the snapshot stay in place;
 *   unknown backend ids are ignored (cold start and explicit establish are the
 *   only membership sources besides user remove / MRU eviction).
 * - **Fields update in place** for ids the backend returns; since the backend
 *   row replaces the local row, `provisional` clears exactly when the backend
 *   confirms the id.
 * - **Twin swap:** a backend row with a fresh id that replays a known
 *   executable queue replaces the stale local id *at the same index* — never
 *   appended as a new row.
 */
export const patchResumeRowsFromSnapshot = <T extends ResumeWithSource>(
  local: T[],
  backend: T[],
): T[] => {
  if (local.length === 0 || backend.length === 0) return local;
  const backendById = new Map(backend.map((row) => [row.contextId, row]));
  const claimed = new Set<string>();
  const next = local.map((row) => {
    const direct = backendById.get(row.contextId);
    if (!direct) return row;
    claimed.add(direct.contextId);
    return direct;
  });
  for (const candidate of backend) {
    if (claimed.has(candidate.contextId)) continue;
    if (next.some((row) => row.contextId === candidate.contextId)) continue;
    const twinIndex = next.findIndex((row) => sameExecutableQueue(row, candidate));
    if (twinIndex < 0) continue;
    next[twinIndex] = candidate;
    claimed.add(candidate.contextId);
  }
  return next;
};

/**
 * Cold start: the one moment backend order is consulted. Local rows (usually a
 * provisional head for the just-started queue) keep their spots and get
 * patched; unseen backend ids append in backend order; capped at the limit.
 */
export const mruColdFill = <T extends ResumeWithSource>(
  local: T[],
  backend: T[],
  limit = RESUME_LIST_LIMIT,
): T[] => {
  const patched = patchResumeRowsFromSnapshot(local, backend);
  const known = new Set(patched.map((row) => row.contextId));
  const next = [...patched];
  for (const row of backend) {
    if (next.length >= limit) break;
    if (known.has(row.contextId)) continue;
    known.add(row.contextId);
    next.push(row);
  }
  return capResumeRows(next, limit);
};

export type SwitchSettleInput = {
  pending: ResumePending | null;
  phase: ResumePhase;
  rows: Array<ResumeIdentity & { provisional?: boolean }>;
  resumeConfirmationRevision: number;
  activeResumeContextId: string | null;
  currentTrackId: string;
  playing: boolean;
  queueTrackIds: readonly string[];
};

/**
 * Whether the continue-row loading treatment may clear.
 *
 * historyCommitted must mean "backend list contained the target", never "local
 * provisional is still sitting at row 0".
 */
export const canSettleSwitch = (input: SwitchSettleInput): boolean => {
  const pending = input.pending;
  if (!pending) return false;
  if (input.phase !== "switching" && input.phase !== "establishing") return false;
  if (!pending.historyCommitted) return false;
  if (input.activeResumeContextId !== pending.targetId) return false;
  if (input.currentTrackId !== pending.trackId) return false;
  if (!input.playing) return false;
  const head = input.rows[0];
  if (head?.contextId !== pending.targetId) return false;
  if (head.provisional) return false;
  if (input.phase === "switching") {
    if (input.resumeConfirmationRevision <= pending.confirmationRevision) return false;
    return input.queueTrackIds.includes(pending.trackId);
  }
  return true;
};

/** Whether the list already represents this playback identity or executable queue. */
export const listHasPlaybackIdentity = <T extends ResumeWithSource>(
  rows: T[],
  contextId: string | null,
  source?: ResumeQueueSource,
): boolean => {
  if (!contextId) return false;
  if (rows.some((row) => row.contextId === contextId)) return true;
  if (!source) return false;
  if (source.type !== "explicit") {
    return rows.some((row) => {
      const candidate = row.source;
      if (!candidate || candidate.type !== source.type) return false;
      return JSON.stringify(candidate) === JSON.stringify(source);
    });
  }
  const probe = { contextId, source };
  return rows.some((row) => sameExecutableQueue(row, probe));
};

/**
 * playSource without a startTrack keeps the previous context's currentTrack
 * until the next player snapshot. Establishing a provisional row in that
 * window fabricates it from the *outgoing* queue's track. Defer when the new
 * source provably cannot contain the current track (verifiable only for
 * explicit sources); the effect re-runs once the snapshot lands a track that
 * belongs to the new queue.
 */
export const shouldDeferEstablish = (
  source: ResumeQueueSource,
  currentTrackId: string,
): boolean => {
  if (!source || source.type !== "explicit") return false;
  const trackIds = source.trackIds;
  if (!trackIds || trackIds.length === 0) return false;
  return !trackIds.includes(currentTrackId);
};
