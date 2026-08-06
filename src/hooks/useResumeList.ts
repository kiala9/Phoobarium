import { useCallback, useEffect, useRef, useState } from "react";
import { backend, type PlaybackResumeItem, type PlaybackSource, type BackendTrack } from "../services/backend";
import { toLibraryTrack } from "../store/libraryStore";
import { EMPTY_TRACK_ID, playerStore, usePlayerStore } from "../store/playerStore";
import type { Track } from "../data/library";
import {
  canSettleSwitch,
  listHasPlaybackIdentity,
  mruActivate,
  mruColdFill,
  mruInsert,
  patchResumeRowsFromSnapshot,
  shouldDeferEstablish,
  type ResumePending,
  type ResumePhase,
} from "../lib/resumeListModel";

export type ResumeRow = PlaybackResumeItem & {
  viewTrack: Track;
  /** Local loading placeholder inserted before the backend resume write lands. */
  provisional?: boolean;
};

const toRows = (items: PlaybackResumeItem[]): ResumeRow[] =>
  items.map((item) => ({ ...item, viewTrack: toLibraryTrack(item.track) }));

const toBackendTrack = (track: Track): BackendTrack => ({
  id: track.id,
  title: track.title,
  artist: track.artist,
  artistCredit: track.artistCredit,
  album: track.album,
  albumId: track.albumId,
  albumArtworkTrackIds: track.albumArtworkTrackIds,
  durationMs: Math.max(0, Math.round(track.seconds * 1_000)),
  artworkUrl: track.artworkUrl ?? null,
  trackNumber: track.trackNumber ?? null,
  discNumber: track.discNumber ?? null,
  year: track.year || null,
  genre: track.genre,
  favorite: track.liked,
});

const makeProvisionalRow = (
  contextId: string,
  track: Track,
  source: PlaybackSource | null,
  queueTotal: number,
): ResumeRow => {
  const backendTrack = toBackendTrack(track);
  const durationMs = backendTrack.durationMs;
  return {
    contextId,
    trackId: track.id,
    positionMs: 0,
    durationMs,
    updatedAt: new Date().toISOString(),
    completed: false,
    source: source ?? { type: "explicit", trackIds: [track.id] },
    contextSource: source,
    previewTracks: [backendTrack],
    trackCount: Math.max(1, queueTotal || 1),
    track: backendTrack,
    viewTrack: track,
    provisional: true,
  };
};

const RESUME_SWITCH_RETRY_MS = 12_000;

/**
 * Single owner for the home continue-playing list: a strict MRU stack.
 *
 * rows[0] is always the most-recently-activated context. The contract:
 * - Activation (click / new queue / observed playback identity) moves that id
 *   to the front. It is the ONLY reorder; everything else keeps relative order.
 * - Backend snapshots (progress ticks, pause flush, history-changed) patch
 *   fields in place by contextId. They never reorder, never delete rows whose
 *   id is missing, and never append unknown ids.
 * - Membership changes only via: activation insert, cold start fill, user
 *   remove/clear, MRU tail eviction beyond 5.
 * - A row's loading clears only when the backend snapshot actually contains
 *   its contextId (provisional is cleared by the patch, never by timer).
 */
export function useResumeList() {
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const playing = usePlayerStore((state) => state.playing);
  const queue = usePlayerStore((state) => state.queue);
  const queueTotal = usePlayerStore((state) => state.queueTotal);
  const source = usePlayerStore((state) => state.source);
  const activeResumeContextId = usePlayerStore((state) => state.resumeContextId);
  const resumeConfirmationRevision = usePlayerStore((state) => state.resumeConfirmationRevision);

  const [rows, setRows] = useState<ResumeRow[]>([]);
  const [phase, setPhase] = useState<ResumePhase>("idle");
  const [pending, setPending] = useState<ResumePending | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [topArtistsRaw, setTopArtistsRaw] = useState<Awaited<ReturnType<typeof backend.playbackListTopArtists>>>([]);

  const phaseRef = useRef(phase);
  const pendingRef = useRef(pending);
  const rowsRef = useRef(rows);
  const fetchGen = useRef(0);
  const lastObservedContextRef = useRef<string | null>(null);
  /** True until the first successful backend fill defines the initial MRU order. */
  const coldStartRef = useRef(true);
  phaseRef.current = phase;
  pendingRef.current = pending;
  rowsRef.current = rows;

  /**
   * Patch the stack from a backend snapshot. Never reorders, never deletes,
   * never appends (post cold start). The debug line exists for the repro
   * frames: compare localIds/backendIds/nextIds before/after a vanish.
   */
  const applyBackendSnapshot = useCallback((backendRows: ResumeRow[]) => {
    const local = rowsRef.current;
    const cold = coldStartRef.current;
    const next = cold
      ? mruColdFill(local, backendRows)
      : patchResumeRowsFromSnapshot(local, backendRows);
    console.debug("[resume] snapshot", {
      cold,
      phase: phaseRef.current,
      targetId: pendingRef.current?.targetId ?? null,
      localIds: local.map((row) => row.contextId),
      backendIds: backendRows.map((row) => row.contextId),
      nextIds: next.map((row) => row.contextId),
    });
    coldStartRef.current = false;
    setRows(next);
    rowsRef.current = next;
    setHistoryError(false);
    return next;
  }, []);

  const fetchHistory = useCallback(async (options?: {
    mode?: ResumePhase;
    targetId?: string | null;
    requireTarget?: boolean;
  }) => {
    const mode = options?.mode ?? phaseRef.current;
    // Never let a background tick run as idle while a transition owns the list.
    if (mode === "idle" && phaseRef.current !== "idle" && !options?.requireTarget) {
      return rowsRef.current;
    }
    const gen = ++fetchGen.current;
    const [resume, rankedArtists] = await Promise.all([
      backend.playbackListResume(5),
      backend.playbackListTopArtists(4),
    ]);
    if (gen !== fetchGen.current) return rowsRef.current;
    if (phaseRef.current !== "idle" && mode === "idle" && !options?.requireTarget) {
      return rowsRef.current;
    }
    const backendRows = toRows(resume);
    const targetId = options?.targetId ?? pendingRef.current?.targetId ?? null;
    const backendHasTarget = Boolean(
      targetId && backendRows.some((row) => row.contextId === targetId),
    );
    if (options?.requireTarget && targetId && !backendHasTarget) {
      throw new Error(`Confirmed playback context ${targetId} is missing from resume history`);
    }
    const next = applyBackendSnapshot(backendRows);
    setTopArtistsRaw(rankedArtists);
    if (
      (mode === "switching" || mode === "establishing")
      && targetId
      && backendHasTarget
      && next[0]?.contextId === targetId
      && !next[0]?.provisional
    ) {
      setPending((current) => current?.targetId === targetId
        ? { ...current, historyCommitted: true, provisional: false }
        : current);
    }
    return next;
  }, [applyBackendSnapshot]);

  useEffect(() => {
    void fetchHistory({ mode: "idle" }).catch((error) => {
      console.error("Phoobarium home history load failed", error);
      setRows([]);
      rowsRef.current = [];
      setTopArtistsRaw([]);
      setHistoryError(true);
    });
    const onHistoryChanged = () => {
      // Progress ticks fire every 2s and on pause flush. Snapshots only patch
      // fields in place now, but during a transition they must still run in
      // transition mode so requireTarget / historyCommitted stay coherent.
      const phaseNow = phaseRef.current;
      const pendingNow = pendingRef.current;
      if (phaseNow !== "idle" && pendingNow) {
        void fetchHistory({
          mode: phaseNow,
          targetId: pendingNow.targetId,
        }).catch((error) => {
          console.error("Phoobarium home history load failed", error);
        });
        return;
      }
      void fetchHistory({ mode: "idle" }).catch((error) => {
        console.error("Phoobarium home history load failed", error);
      });
    };
    window.addEventListener("phoobarium:playback-history-changed", onHistoryChanged);
    return () => {
      fetchGen.current += 1;
      window.removeEventListener("phoobarium:playback-history-changed", onHistoryChanged);
    };
  }, [fetchHistory]);

  const beginEstablish = useCallback((
    contextId: string,
    track: Track,
    playbackSource: PlaybackSource | null,
    total: number,
  ) => {
    const outgoingId = rowsRef.current[0]?.contextId
      && rowsRef.current[0].contextId !== contextId
      ? rowsRef.current[0].contextId
      : null;
    const provisional = makeProvisionalRow(contextId, track, playbackSource, total);
    // New queue established: insert as MRU head, evict the oldest beyond 5.
    const nextRows = mruInsert(rowsRef.current, provisional);
    setRows(nextRows);
    rowsRef.current = nextRows;
    lastObservedContextRef.current = contextId;
    setPhase("establishing");
    setPending({
      targetId: contextId,
      trackId: track.id,
      outgoingId,
      confirmationRevision: playerStore.getState().resumeConfirmationRevision,
      historyCommitted: false,
      provisional: true,
    });
    void fetchHistory({
      mode: "establishing",
      targetId: contextId,
    }).catch((error) => {
      console.error("Phoobarium new resume context establish failed", error);
      setHistoryError(true);
    });
  }, [fetchHistory]);

  // Playback identity changed → MRU activation (the only reorder). A brand-new
  // identity not represented in the stack gets an immediate provisional head.
  useEffect(() => {
    if (!playing || !activeResumeContextId || currentTrack.id === EMPTY_TRACK_ID) {
      lastObservedContextRef.current = activeResumeContextId;
      return;
    }
    if (lastObservedContextRef.current === activeResumeContextId) return;

    const pendingTarget = pendingRef.current?.targetId;
    if (phaseRef.current !== "idle" && pendingTarget === activeResumeContextId) {
      lastObservedContextRef.current = activeResumeContextId;
      return;
    }

    if (listHasPlaybackIdentity(rowsRef.current, activeResumeContextId, source)) {
      lastObservedContextRef.current = activeResumeContextId;
      const activated = mruActivate(rowsRef.current, activeResumeContextId);
      if (activated && activated !== rowsRef.current) {
        setRows(activated);
        rowsRef.current = activated;
      }
      return;
    }

    // Stale-store window: playSource without startTrack keeps the outgoing
    // context's track until a snapshot lands. Do not fabricate a provisional
    // from it — defer without consuming the observation; the effect re-runs
    // when currentTrack catches up.
    if (shouldDeferEstablish(source, currentTrack.id)) return;

    lastObservedContextRef.current = activeResumeContextId;
    beginEstablish(
      activeResumeContextId,
      currentTrack,
      source,
      queueTotal || queue.length,
    );
  }, [
    activeResumeContextId,
    beginEstablish,
    currentTrack,
    playing,
    queue.length,
    queueTotal,
    source,
  ]);

  useEffect(() => {
    if (!canSettleSwitch({
      pending,
      phase,
      rows,
      resumeConfirmationRevision,
      activeResumeContextId,
      currentTrackId: currentTrack.id,
      playing,
      queueTrackIds: queue.map((track) => track.id),
    })) return;
    const settledTarget = pending?.targetId;
    const frame = window.requestAnimationFrame(() => {
      setPending((current) => current?.targetId === settledTarget ? null : current);
      setPhase("idle");
      // No forced idle refetch here: the confirming snapshot was already
      // applied, and progress / pause flush keep arriving via history-changed.
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    activeResumeContextId,
    currentTrack.id,
    pending,
    phase,
    playing,
    queue,
    resumeConfirmationRevision,
    rows,
  ]);

  useEffect(() => {
    if ((phase !== "switching" && phase !== "establishing") || !pending || pending.historyCommitted) return;
    const timeout = window.setTimeout(() => {
      void fetchHistory({
        mode: phase,
        targetId: pending.targetId,
        requireTarget: true,
      }).catch((error) => {
        console.error("Phoobarium resume history synchronization failed", error);
        if (phase === "establishing") {
          // The backend never accepted this context (e.g. a single-track crumb
          // the list filters out). Removing the placeholder is an establish
          // rejection, not a snapshot deletion. Non-provisional rows stay.
          const rejectedId = pending.targetId;
          setRows((current) => {
            const next = current.filter((row) => row.contextId !== rejectedId || !row.provisional);
            rowsRef.current = next;
            return next;
          });
          setPending(null);
          setPhase("idle");
        }
        setHistoryError(true);
      });
    }, RESUME_SWITCH_RETRY_MS);
    return () => window.clearTimeout(timeout);
  }, [fetchHistory, pending, phase]);

  const switchIntent = useCallback((
    item: ResumeRow,
    confirmationRevision: number,
    activeId: string | null,
  ) => {
    // User picked a row: MRU activation, everyone else keeps relative order.
    const next = mruActivate(rowsRef.current, item.contextId) ?? rowsRef.current;
    setRows(next);
    rowsRef.current = next;
    lastObservedContextRef.current = item.contextId;
    setPhase("switching");
    setPending({
      targetId: item.contextId,
      trackId: item.viewTrack.id,
      outgoingId: activeId && activeId !== item.contextId ? activeId : null,
      confirmationRevision,
      historyCommitted: false,
    });
  }, []);

  const switchSucceeded = useCallback(async (contextId: string) => {
    await fetchHistory({
      mode: "switching",
      targetId: contextId,
      requireTarget: true,
    });
  }, [fetchHistory]);

  const switchFailed = useCallback(() => {
    setPending(null);
    setPhase("idle");
    void fetchHistory({ mode: "idle" }).catch((error) => {
      console.error("Phoobarium resume history recovery failed", error);
      setHistoryError(true);
    });
  }, [fetchHistory]);

  const clearAll = useCallback(async () => {
    fetchGen.current += 1;
    await backend.playbackClearResume();
    setRows([]);
    setPending(null);
    setPhase("idle");
    rowsRef.current = [];
    lastObservedContextRef.current = null;
    coldStartRef.current = true;
    window.dispatchEvent(new Event("phoobarium:playback-history-changed"));
  }, []);

  const removeOne = useCallback(async (contextId: string) => {
    fetchGen.current += 1;
    await backend.playbackRemoveResume(contextId);
    setRows((current) => {
      const next = current.filter((row) => row.contextId !== contextId);
      rowsRef.current = next;
      return next;
    });
    window.dispatchEvent(new Event("phoobarium:playback-history-changed"));
  }, []);

  return {
    rows,
    phase,
    pending,
    historyError,
    topArtistsRaw,
    switchIntent,
    switchSucceeded,
    switchFailed,
    clearAll,
    removeOne,
  };
}
