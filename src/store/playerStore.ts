import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { Album, Artist, PageId, Track } from "../data/library";
import { dailyTracks, tracks } from "../data/library";
import { backend, describeBackendError } from "../services/backend";
import type { PlaybackOrder, PlaybackSource, PlayerSnapshot, QueuePage } from "../services/backend";
import { toLibraryTrack } from "./libraryStore";
import { loadNavigationMemory, saveNavigationMemory } from "../lib/viewMemory";

export type PlayerState = {
  activePage: PageId;
  currentTrack: Track;
  playing: boolean;
  shuffle: boolean;
  repeat: "off" | "all" | "one";
  progress: number;
  volume: number;
  queueOpen: boolean;
  lyricsOpen: boolean;
  searchQuery: string;
  queue: Track[];
  queueRevision: number;
  queueTotal: number;
  currentIndex: number | null;
  autoplaySimilar: boolean;
  source: PlaybackSource | null;
  activePlaybackOrder: string | null;
  availablePlaybackOrders: PlaybackOrder[];
  activeAlbum: Album | null;
  activeArtist: Artist | null;
  activePlaylistId: string | null;
  libraryTab: "roots" | "scan" | "migration" | "cache" | "backend";
  commandError: string | null;
  pendingLocateTrackId: string | null;
  pendingResumePositionMs: number | null;
  resumeContextId: string | null;
  resumeConfirmationRevision: number;
};

const e2eState =
  typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("e2e");
const nativeRuntime =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as unknown as object);
const navigationMemory = loadNavigationMemory();

export const EMPTY_TRACK_ID = "phoobarium:empty";
export const emptyTrack: Track = {
  id: EMPTY_TRACK_ID,
  title: "未在播放",
  artist: "添加媒体目录后开始播放",
  album: "Phoobarium",
  duration: "0:00",
  seconds: 0,
  year: 0,
  genre: "",
  hue: 211,
  liked: false,
  artworkUrl: null,
};

const initialState: PlayerState = {
  activePage: navigationMemory?.activePage ?? "home",
  currentTrack: nativeRuntime ? emptyTrack : tracks[0],
  playing: nativeRuntime ? false : true,
  shuffle: false,
  repeat: "all",
  progress: nativeRuntime ? 0 : 0.37,
  volume: 0.72,
  queueOpen: e2eState === "queue",
  lyricsOpen: e2eState === "lyrics",
  searchQuery: navigationMemory?.searchQuery ?? "",
  queue: nativeRuntime ? [] : dailyTracks,
  queueRevision: 0,
  queueTotal: nativeRuntime ? 0 : dailyTracks.length,
  currentIndex: nativeRuntime ? null : 0,
  autoplaySimilar: false,
  source: nativeRuntime ? null : { type: "explicit", trackIds: dailyTracks.map((track) => track.id) },
  activePlaybackOrder: nativeRuntime ? null : "default",
  availablePlaybackOrders: nativeRuntime ? [] : [
    { id: "default", name: "默认" },
    { id: "shuffle", name: "随机" },
    { id: "repeat-all", name: "全部循环" },
    { id: "repeat-one", name: "单曲循环" },
  ],
  activeAlbum: navigationMemory?.activeAlbum ?? null,
  activeArtist: navigationMemory?.activeArtist ?? null,
  activePlaylistId: navigationMemory?.activePlaylistId ?? null,
  libraryTab: navigationMemory?.libraryTab ?? "roots",
  commandError: null,
  pendingLocateTrackId: null,
  pendingResumePositionMs: null,
  resumeContextId: null,
  resumeConfirmationRevision: 0,
};

export const selectCurrentTrack = (snapshot: PlayerState) => snapshot.currentTrack;
export const selectQueue = (snapshot: PlayerState) => snapshot.queue;
export const selectIsPlaying = (snapshot: PlayerState) => snapshot.playing;

export const playerStore = createStore<PlayerState>(() => initialState);

const setState = (patch: Partial<PlayerState>) => {
  playerStore.setState(patch);
};

const persistNavigationState = () => {
  const state = playerStore.getState();
  saveNavigationMemory({
    activePage: state.activePage,
    searchQuery: state.searchQuery,
    activeAlbum: state.activeAlbum,
    activeArtist: state.activeArtist,
    activePlaylistId: state.activePlaylistId,
    libraryTab: state.libraryTab,
  });
};

const setNavigationState = (patch: Partial<PlayerState>) => {
  setState(patch);
  persistNavigationState();
};

const emitPlaybackFlush = () => {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("phoobarium:playback-flush"));
};

let commandErrorTimer: ReturnType<typeof setTimeout> | null = null;
const reportCommandError = (error: unknown) => {
  if (commandErrorTimer !== null) clearTimeout(commandErrorTimer);
  setState({ commandError: describeBackendError(error) });
  commandErrorTimer = setTimeout(() => {
    commandErrorTimer = null;
    setState({ commandError: null });
  }, 3_200);
};

const isStartTrackSourceMismatch = (error: unknown) =>
  /startTrackId is not in the playback source/i.test(describeBackendError(error));

const explicitRecoverySource = (trackId: string): PlaybackSource => {
  const queueIds = playerStore.getState().queue.map((track) => track.id);
  return {
    type: "explicit",
    trackIds: queueIds.includes(trackId) ? queueIds : [trackId],
  };
};

const playbackContextId = (source: PlaybackSource) => JSON.stringify(source);

const playContextWithSourceRecovery = async (
  source: PlaybackSource,
  trackId: string,
  resumeContextId?: string | null,
) => {
  try {
    return await backend.playerPlayContext({ source, startTrackId: trackId, resumeContextId: resumeContextId ?? undefined });
  } catch (error) {
    if (!isStartTrackSourceMismatch(error)) throw error;
    // Persisted contexts from older builds can outlive a queue mutation. Retry
    // exactly once with the managed queue (or the single track if hydration has
    // not completed yet) rather than leaving playback permanently wedged.
    const fallback = explicitRecoverySource(trackId);
    setState({ source: fallback });
    return backend.playerPlayContext({ source: fallback, startTrackId: trackId, resumeContextId: resumeContextId ?? undefined });
  }
};

const seekAfterPlaybackStart = async (positionMs: number) => {
  if (positionMs <= 0) return;
  let firstError: unknown;
  // The Bridge can acknowledge the queue start before foobar exposes a
  // seekable now-playing handle. Use a short, bounded backoff only for this
  // explicit recovery action; normal playback still has no polling timer.
  for (const delayMs of [0, 120, 240, 480]) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      await backend.playerCommand({
        type: "seek",
        position: positionMs,
        intent: "resume_restore",
        surface: "resume",
      });
      return;
    } catch (error) {
      firstError ??= error;
    }
  }
  throw firstError;
};

/** Pull the rebuilt queue into the renderer before resume UI is allowed to settle. */
const hydrateQueueAfterContextSwitch = async (snapshot?: PlayerSnapshot | void): Promise<QueuePage | null> => {
  try {
    const page = await backend.queueGetPage({ offset: 0, limit: 200 });
    const ordered = [...page.items].sort((left, right) => left.position - right.position);
    const queue = ordered.map((item) => toLibraryTrack(item.track));
    setState({
      queue,
      queueRevision: page.revision,
      queueTotal: page.total,
      currentIndex: page.currentIndex,
      autoplaySimilar: page.autoplaySimilar,
      ...(snapshot?.source == null ? {} : { source: snapshot.source }),
      ...(snapshot?.autoplaySimilar === undefined ? {} : { autoplaySimilar: snapshot.autoplaySimilar }),
    });
    return page;
  } catch (error) {
    // Metadata-only fallback keeps confirmation honest when the page fetch
    // fails: consumers still learn totals/revision, but must not pretend the
    // local track list already matches the new context.
    if (snapshot) {
      setState({
        ...(snapshot.queueRevision === undefined ? {} : { queueRevision: snapshot.queueRevision }),
        ...(snapshot.queueTotal === undefined ? {} : { queueTotal: snapshot.queueTotal }),
        ...(snapshot.currentIndex === undefined ? {} : { currentIndex: snapshot.currentIndex }),
        ...(snapshot.source == null ? {} : { source: snapshot.source }),
        ...(snapshot.autoplaySimilar === undefined ? {} : { autoplaySimilar: snapshot.autoplaySimilar }),
      });
    }
    console.error("Phoobarium queue hydrate after context switch failed", error);
    return null;
  }
};

const dispatch = (request: ReturnType<typeof backend.playerCommand>) => {
  void request.catch((error) => {
    console.error("Phoobarium player command failed", error);
    reportCommandError(error);
  });
};

let queuedVolume: number | null = null;
let volumeCommandInFlight = false;
let volumeFlushTimer: ReturnType<typeof setTimeout> | null = null;
let playbackOrderRequestGeneration = 0;
let playbackOrderRequestChain: Promise<void> = Promise.resolve();
let autoplayRequestGeneration = 0;
let seekRequestGeneration = 0;
let confirmedVolume = initialState.volume;
type ConfirmedPlaybackOrder = Pick<PlayerState, "activePlaybackOrder" | "availablePlaybackOrders" | "shuffle" | "repeat">;
let confirmedPlaybackOrder: ConfirmedPlaybackOrder = {
  activePlaybackOrder: initialState.activePlaybackOrder,
  availablePlaybackOrders: initialState.availablePlaybackOrders,
  shuffle: initialState.shuffle,
  repeat: initialState.repeat,
};

const volumeWriteActive = () =>
  queuedVolume !== null || volumeCommandInFlight || volumeFlushTimer !== null;

const flushVolumeCommand = async () => {
  if (volumeCommandInFlight || queuedVolume === null) return;
  if (volumeFlushTimer !== null) {
    clearTimeout(volumeFlushTimer);
    volumeFlushTimer = null;
  }
  const volume = queuedVolume;
  queuedVolume = null;
  volumeCommandInFlight = true;
  try {
    await backend.playerCommand({ type: "volume", value: volume });
  } catch (error) {
    console.error("Phoobarium volume command failed", error);
    if (queuedVolume === null && playerStore.getState().volume === volume) {
      setState({ volume: confirmedVolume });
    }
    reportCommandError(error);
  } finally {
    volumeCommandInFlight = false;
    if (queuedVolume !== null && volumeFlushTimer === null) {
      volumeFlushTimer = setTimeout(() => {
        volumeFlushTimer = null;
        void flushVolumeCommand();
      }, 48);
    }
  }
};

const scheduleVolumeCommand = () => {
  if (volumeCommandInFlight || volumeFlushTimer !== null) return;
  volumeFlushTimer = setTimeout(() => {
    volumeFlushTimer = null;
    void flushVolumeCommand();
  }, 48);
};

export const playerActions = {
  navigate(activePage: PageId) {
    setNavigationState({
      activePage,
      queueOpen: false,
      lyricsOpen: false,
      activeAlbum: activePage === "albums" ? null : playerStore.getState().activeAlbum,
      activeArtist: activePage === "artists" ? null : playerStore.getState().activeArtist,
      activePlaylistId: activePage === "playlists" ? null : playerStore.getState().activePlaylistId,
    });
  },
  requestLocateTrack(trackId: string) {
    setNavigationState({ activePage: "songs", queueOpen: false, lyricsOpen: false, pendingLocateTrackId: trackId });
  },
  consumeLocateTrack(trackId: string) {
    if (playerStore.getState().pendingLocateTrackId === trackId) setState({ pendingLocateTrackId: null });
  },
  openLibraryTab(libraryTab: PlayerState["libraryTab"]) {
    setNavigationState({ activePage: "library", libraryTab, queueOpen: false });
  },
  openPlaylist(activePlaylistId: string) {
    setNavigationState({ activePage: "playlists", activePlaylistId, queueOpen: false, lyricsOpen: false });
  },
  handlePlaylistDeleted(playlistId: string) {
    const state = playerStore.getState();
    const deletedWasOpen = state.activePlaylistId === playlistId;
    const deletedWasSource = state.source?.type === "playlist" && state.source.playlistId === playlistId;
    setNavigationState({
      activePage: deletedWasOpen ? "playlists" : state.activePage,
      activePlaylistId: deletedWasOpen ? null : state.activePlaylistId,
      source: deletedWasSource ? null : state.source,
    });
  },
  openAlbum(activeAlbum: Album | null) {
    setNavigationState({ activePage: "albums", activeAlbum, queueOpen: false, lyricsOpen: false });
  },
  openArtist(activeArtist: Artist | null) {
    setNavigationState({ activePage: "artists", activeArtist, queueOpen: false, lyricsOpen: false });
  },
  playTrack(currentTrack: Track, queue = playerStore.getState().queue, source?: PlaybackSource) {
    if (currentTrack.id === EMPTY_TRACK_ID) return;
    const context = source ?? { type: "explicit", trackIds: queue.map((track) => track.id) } as PlaybackSource;
    const previous = playerStore.getState();
    emitPlaybackFlush();
    const resumeContextId = playbackContextId(context);
    setState({ currentTrack, queue, queueTotal: queue.length, source: context, playing: true, progress: 0, pendingResumePositionMs: null, resumeContextId });
    void backend.playerPlayContext({ source: context, startTrackId: currentTrack.id, resumeContextId }).catch((error) => {
      const current = playerStore.getState();
      if (current.currentTrack.id === currentTrack.id && current.source === context) {
        setState({
          currentTrack: previous.currentTrack,
          queue: previous.queue,
          queueTotal: previous.queueTotal,
          source: previous.source,
          resumeContextId: previous.resumeContextId,
          playing: previous.playing,
          progress: previous.progress,
        });
      }
      console.error("Phoobarium playback context failed", error);
      reportCommandError(error);
    });
  },
  playSource(source: PlaybackSource, startTrack?: Track, startTrackId?: string) {
    const previous = playerStore.getState();
    emitPlaybackFlush();
    const resumeContextId = playbackContextId(source);
    if (startTrack) setState({ currentTrack: startTrack, playing: true, progress: 0, source, pendingResumePositionMs: null, resumeContextId });
    else setState({ playing: true, source, pendingResumePositionMs: null, resumeContextId });
    void backend.playerPlayContext({ source, startTrackId: startTrack?.id ?? startTrackId, resumeContextId }).catch((error) => {
      const current = playerStore.getState();
      if (current.source === source) {
        setState({
          currentTrack: previous.currentTrack,
          playing: previous.playing,
          progress: previous.progress,
          source: previous.source,
          resumeContextId: previous.resumeContextId,
        });
      }
      console.error("Phoobarium playback context failed", error);
      reportCommandError(error);
    });
  },
  replaceQueue(queue: Track[], metadata?: Partial<Pick<PlayerState, "queueRevision" | "queueTotal" | "currentIndex" | "autoplaySimilar">>) {
    const current = playerStore.getState();
    const nextIndex = metadata?.currentIndex ?? current.currentIndex;
    const canRecoverTrackFromQueue =
      current.currentTrack.id === EMPTY_TRACK_ID &&
      nextIndex !== null &&
      nextIndex !== undefined &&
      (current.playing || current.progress > 0 || current.source !== null);
    setState({
      queue,
      queueTotal: queue.length,
      ...(canRecoverTrackFromQueue && queue[nextIndex]
        ? { currentTrack: queue[nextIndex] }
        : {}),
      ...metadata,
    });
  },
  applySnapshot(snapshot: {
    track?: Track | null;
    playing: boolean;
    progress: number;
    volume: number;
    shuffle: boolean;
    repeat: "off" | "all" | "one";
    queueRevision?: number;
    queueTotal?: number;
    currentIndex?: number | null;
    source?: PlaybackSource | null;
    activePlaybackOrder?: string | null;
    availablePlaybackOrders?: PlaybackOrder[];
    autoplaySimilar?: boolean;
  }) {
    const current = playerStore.getState();
    const inferredQueueTrack = snapshot.track === undefined && snapshot.currentIndex !== undefined && snapshot.currentIndex !== null
      ? current.queue[snapshot.currentIndex]
      : undefined;
    const inferredTrackChanged = Boolean(inferredQueueTrack && inferredQueueTrack.id !== current.currentTrack.id);
    const queueCursorChanged = snapshot.currentIndex !== undefined && snapshot.currentIndex !== current.currentIndex;
    const retainCurrentTrack = snapshot.track === undefined && !inferredQueueTrack && current.currentTrack.id !== EMPTY_TRACK_ID;
    const nextTrack = snapshot.track === undefined
      ? inferredQueueTrack ?? current.currentTrack
      : snapshot.track ?? emptyTrack;
    const nextProgress = inferredTrackChanged || (retainCurrentTrack && queueCursorChanged)
      ? 0
      : retainCurrentTrack
        ? current.progress
        : snapshot.progress;
    const nextActivePlaybackOrder = snapshot.activePlaybackOrder === undefined ? current.activePlaybackOrder : snapshot.activePlaybackOrder;
    const nextAvailablePlaybackOrders = snapshot.availablePlaybackOrders?.length ? snapshot.availablePlaybackOrders : current.availablePlaybackOrders;
    confirmedVolume = snapshot.volume;
    if (snapshot.activePlaybackOrder !== undefined) {
      confirmedPlaybackOrder = {
        activePlaybackOrder: nextActivePlaybackOrder,
        availablePlaybackOrders: nextAvailablePlaybackOrders,
        shuffle: snapshot.shuffle,
        repeat: snapshot.repeat,
      };
    }
    setState({
      currentTrack: nextTrack,
      playing: snapshot.playing,
      progress: nextProgress,
      volume: volumeWriteActive() ? current.volume : snapshot.volume,
      shuffle: snapshot.shuffle,
      repeat: snapshot.repeat,
      queueRevision: snapshot.queueRevision ?? current.queueRevision,
      queueTotal: snapshot.queueTotal ?? current.queueTotal,
      currentIndex: snapshot.currentIndex === undefined ? current.currentIndex : snapshot.currentIndex,
      source: snapshot.source === undefined ? current.source : snapshot.source,
      activePlaybackOrder: nextActivePlaybackOrder,
      availablePlaybackOrders: nextAvailablePlaybackOrders,
      autoplaySimilar: snapshot.autoplaySimilar ?? current.autoplaySimilar,
      // A same-track Bridge snapshot can arrive before the post-start seek is
      // accepted. Keep the pending position in that case so a later explicit
      // resume can still recover it; a real track switch clears it.
      pendingResumePositionMs: snapshot.track && snapshot.track.id !== current.currentTrack.id
        ? null
        : current.pendingResumePositionMs,
    });
  },
  restoreLastSession(
    track: Track,
    positionMs: number,
    durationMs: number,
    playbackSource?: PlaybackSource | null,
    resumeContextId?: string | null,
  ) {
    const safeDurationMs = Math.max(0, durationMs || Math.round(track.seconds * 1_000));
    const safePositionMs = safeDurationMs > 0 ? Math.min(Math.max(0, positionMs), safeDurationMs) : 0;
    const current = playerStore.getState();
    const source = playbackSource ?? { type: "explicit", trackIds: [track.id] } as PlaybackSource;
    const queuedIndex = current.queue.findIndex((item) => item.id === track.id);
    setState({
      currentTrack: track,
      ...(playbackSource
        ? { currentIndex: queuedIndex >= 0 ? queuedIndex : null }
        : { queue: [track], queueTotal: 1, currentIndex: 0 }),
      source,
      playing: false,
      progress: safeDurationMs > 0 ? safePositionMs / safeDurationMs : 0,
      pendingResumePositionMs: safePositionMs,
      resumeContextId: resumeContextId ?? null,
    });
  },
  resumePlayback(
    track: Track,
    positionMs: number,
    durationMs: number,
    playbackSource?: PlaybackSource | null,
    resumeContextId?: string | null,
  ): Promise<boolean> {
    if (track.id === EMPTY_TRACK_ID) return Promise.resolve(false);
    const previous = playerStore.getState();
    const safeDurationMs = Math.max(0, durationMs || Math.round(track.seconds * 1_000));
    const safePositionMs = safeDurationMs > 0 ? Math.min(Math.max(0, positionMs), safeDurationMs) : 0;
    const source = playbackSource ?? { type: "explicit", trackIds: [track.id] } as PlaybackSource;
    emitPlaybackFlush();
    setState({
      currentTrack: track,
      source,
      playing: true,
      progress: safeDurationMs > 0 ? safePositionMs / safeDurationMs : 0,
      pendingResumePositionMs: null,
      resumeContextId: resumeContextId ?? null,
      ...(playbackSource ? {} : { queue: [track], queueTotal: 1, currentIndex: 0 }),
    });
    return (async () => {
      let confirmedSnapshot: PlayerSnapshot | void;
      try {
        confirmedSnapshot = await playContextWithSourceRecovery(source, track.id, resumeContextId);
      } catch (error) {
        if (playerStore.getState().currentTrack.id === track.id) {
          setState({
            currentTrack: previous.currentTrack,
            queue: previous.queue,
            queueTotal: previous.queueTotal,
            currentIndex: previous.currentIndex,
            source: previous.source,
            resumeContextId: previous.resumeContextId,
            playing: previous.playing,
            progress: previous.progress,
          });
        }
        reportCommandError(error);
        return false;
      }
      try {
        await seekAfterPlaybackStart(safePositionMs);
      } catch (error) {
        // Playback itself is already live. Keep the optimistic/canonical track
        // instead of rolling the UI back to "未在播放" merely because the
        // initial seek raced foobar's now-playing handle.
        if (playerStore.getState().currentTrack.id === track.id) {
          setState({ pendingResumePositionMs: safePositionMs });
        }
        reportCommandError(error);
      }
      const current = playerStore.getState();
      const confirmed = current.currentTrack.id === track.id
        && current.resumeContextId === (resumeContextId ?? null);
      if (!confirmed) return false;
      // playerPlayContext rebuilds the backend queue, but the renderer still
      // holds the outgoing track list until something replaces it. Transition
      // UI must not settle on confirmation-revision alone — wait until the
      // local queue mirrors the rebuilt page (or metadata fallback lands).
      const hydrated = await hydrateQueueAfterContextSwitch(confirmedSnapshot);
      if (playerStore.getState().currentTrack.id !== track.id
        || playerStore.getState().resumeContextId !== (resumeContextId ?? null)) {
        return false;
      }
      if (!hydrated && (confirmedSnapshot?.queueTotal ?? 0) > 0) {
        // Page hydrate failed while the backend reported a non-empty queue.
        // Keep pending transition alive rather than claiming the switch is done.
        return false;
      }
      setState({
        resumeConfirmationRevision: playerStore.getState().resumeConfirmationRevision + 1,
      });
      return true;
    })();
  },
  togglePlaying() {
    if (playerStore.getState().currentTrack.id === EMPTY_TRACK_ID) return;
    const previous = playerStore.getState();
    const playing = !previous.playing;
    if (!playing) emitPlaybackFlush();
    if (playing && previous.pendingResumePositionMs !== null && previous.source) {
      const resumePositionMs = previous.pendingResumePositionMs;
      const source = previous.source;
      const resumeContextId = previous.resumeContextId;
      setState({ playing: true, pendingResumePositionMs: null });
      void (async () => {
        try {
          await playContextWithSourceRecovery(source, previous.currentTrack.id, resumeContextId);
        } catch (error) {
          if (playerStore.getState().currentTrack.id === previous.currentTrack.id) {
            setState({ playing: false, pendingResumePositionMs: resumePositionMs });
          }
          reportCommandError(error);
          return;
        }
        try {
          await seekAfterPlaybackStart(resumePositionMs);
        } catch (error) {
          if (playerStore.getState().currentTrack.id === previous.currentTrack.id) {
            setState({ pendingResumePositionMs: resumePositionMs });
          }
          reportCommandError(error);
        }
      })();
      return;
    }
    setState({ playing });
    void backend.playerCommand({ type: playing ? "play" : "pause" }).catch((error) => {
      if (playerStore.getState().playing === playing) setState({ playing: previous.playing });
      reportCommandError(error);
    });
  },
  previous() {
    if (playerStore.getState().currentTrack.id === EMPTY_TRACK_ID) return;
    dispatch(backend.playerCommand({ type: "previous" }));
  },
  next() {
    if (playerStore.getState().currentTrack.id === EMPTY_TRACK_ID) return;
    dispatch(backend.playerCommand({ type: "next" }));
  },
  toggleShuffle() {
    const state = playerStore.getState();
    const shuffleOrder = state.availablePlaybackOrders.find((order) => /shuffle.*tracks|随机.*曲目/i.test(`${order.name} ${order.id}`))
      ?? state.availablePlaybackOrders.find((order) => /random|shuffle|随机/i.test(`${order.name} ${order.id}`));
    if (shuffleOrder && !state.shuffle) playerActions.setPlaybackOrder(shuffleOrder.id);
    else {
      const defaultOrder = state.availablePlaybackOrders.find((order) => /default|默认/i.test(`${order.id} ${order.name}`));
      if (defaultOrder) playerActions.setPlaybackOrder(defaultOrder.id);
      setState({ shuffle: !state.shuffle });
    }
  },
  cycleRepeat() {
    const state = playerStore.getState();
    const repeat = state.repeat === "off" ? "all" : state.repeat === "all" ? "one" : "off";
    const matcher = repeat === "all" ? /repeat.*(playlist|all)|列表循环|全部循环/i : repeat === "one" ? /repeat.*(track|one)|单曲循环/i : /default|默认/i;
    const order = state.availablePlaybackOrders.find((item) => matcher.test(`${item.id} ${item.name}`));
    if (order) playerActions.setPlaybackOrder(order.id);
    setState({ repeat });
  },
  setPlaybackOrder(activePlaybackOrder: string) {
    const generation = ++playbackOrderRequestGeneration;
    setState({ activePlaybackOrder });
    const request = playbackOrderRequestChain.then(async () => {
      const snapshot = await backend.playerSetPlaybackOrder(activePlaybackOrder);
      if (!snapshot) return;
      confirmedPlaybackOrder = {
        activePlaybackOrder: snapshot.activePlaybackOrder?.id ?? confirmedPlaybackOrder.activePlaybackOrder,
        availablePlaybackOrders: snapshot.availablePlaybackOrders?.length
          ? snapshot.availablePlaybackOrders
          : confirmedPlaybackOrder.availablePlaybackOrders,
        shuffle: snapshot.shuffle,
        repeat: snapshot.repeatMode,
      };
      if (generation === playbackOrderRequestGeneration) setState(confirmedPlaybackOrder);
    });
    playbackOrderRequestChain = request.catch(() => undefined);
    void request.catch((error) => {
      if (generation === playbackOrderRequestGeneration) setState(confirmedPlaybackOrder);
      console.error("Phoobarium playback order failed", error);
      reportCommandError(error);
    });
  },
  setProgress(progress: number, surface = "player") {
    if (playerStore.getState().currentTrack.id === EMPTY_TRACK_ID) return;
    const previous = playerStore.getState().progress;
    const generation = ++seekRequestGeneration;
    setState({ progress });
    const position = Math.round(playerStore.getState().currentTrack.seconds * progress * 1_000);
    void backend.playerCommand({
      type: "seek",
      position,
      intent: "user_scrub",
      surface,
    }).catch((error) => {
      if (generation === seekRequestGeneration) setState({ progress: previous });
      reportCommandError(error);
    });
  },
  interpolateProgress(progress: number) {
    setState({ progress: Math.min(1, Math.max(0, progress)) });
  },
  setVolume(volume: number) {
    const normalized = Math.min(1, Math.max(0, volume));
    setState({ volume: normalized });
    queuedVolume = normalized;
    scheduleVolumeCommand();
  },
  adjustVolume(delta: number) {
    const currentVolume = playerStore.getState().volume;
    const normalized = Math.min(1, Math.max(0, currentVolume + delta));
    setState({ volume: normalized });
    queuedVolume = normalized;
    scheduleVolumeCommand();
  },
  commitVolume() {
    if (volumeFlushTimer !== null) {
      clearTimeout(volumeFlushTimer);
      volumeFlushTimer = null;
    }
    void flushVolumeCommand();
  },
  toggleQueue() {
    setState({ queueOpen: !playerStore.getState().queueOpen, lyricsOpen: false });
  },
  toggleLyrics() {
    setState({ lyricsOpen: !playerStore.getState().lyricsOpen, queueOpen: false });
  },
  closeQueue() {
    if (playerStore.getState().queueOpen) setState({ queueOpen: false });
  },
  closeLyrics() {
    if (playerStore.getState().lyricsOpen) setState({ lyricsOpen: false });
  },
  closeDrawers() {
    const state = playerStore.getState();
    if (state.queueOpen || state.lyricsOpen) setState({ queueOpen: false, lyricsOpen: false });
  },
  setSearchQuery(searchQuery: string) {
    setNavigationState({ searchQuery, activePage: "search" });
  },
  updateTrackFavorite(trackId: string, favorite: boolean) {
    const state = playerStore.getState();
    setState({
      currentTrack: state.currentTrack.id === trackId ? { ...state.currentTrack, liked: favorite } : state.currentTrack,
      queue: state.queue.map((track) => track.id === trackId ? { ...track, liked: favorite } : track),
    });
  },
  async clearQueue() {
    await backend.queueClear();
    setState({ queue: [], queueTotal: 0, currentIndex: null, queueRevision: playerStore.getState().queueRevision + 1 });
  },
  async removeQueueItem(position: number, expectedTrackId?: string) {
    const state = playerStore.getState();
    if (state.currentIndex === position) throw new Error("正在播放的队列项不能移除");
    await backend.queueRemove(position, state.queueRevision, expectedTrackId);
    const queue = playerStore.getState().queue.filter((_, index) => index !== position);
    setState({ queue, queueTotal: Math.max(0, playerStore.getState().queueTotal - 1), queueRevision: playerStore.getState().queueRevision + 1 });
  },
  async setAutoplaySimilar(autoplaySimilar: boolean) {
    const generation = ++autoplayRequestGeneration;
    const previous = playerStore.getState().autoplaySimilar;
    setState({ autoplaySimilar });
    try {
      await backend.queueSetAutoplay(autoplaySimilar);
      if (autoplaySimilar) {
        const currentTrackId = playerStore.getState().currentTrack.id;
        if (currentTrackId !== EMPTY_TRACK_ID) {
          const page = await backend.queueMaybeExtend(currentTrackId, true);
          setState({
            queueRevision: page.revision,
            queueTotal: page.total,
            currentIndex: page.currentIndex,
            autoplaySimilar: page.autoplaySimilar,
            queueOpen: true,
            lyricsOpen: false,
          });
          window.dispatchEvent(new Event("phoobarium:queue-changed"));
          return page.changedCount ?? 0;
        }
      }
      return 0;
    } catch (error) {
      if (generation === autoplayRequestGeneration) {
        try {
          await backend.queueSetAutoplay(previous);
          setState({ autoplaySimilar: previous });
        } catch (rollbackError) {
          console.error("Phoobarium heartbeat setting rollback failed", rollbackError);
          reportCommandError(rollbackError);
        }
      }
      throw error;
    }
  },
  async refreshAutoplaySimilar() {
    const state = playerStore.getState();
    if (state.currentTrack.id === EMPTY_TRACK_ID) throw new Error("当前没有正在播放的歌曲");
    if (!state.autoplaySimilar) {
      return playerActions.setAutoplaySimilar(true);
    }
    const page = await backend.queueMaybeExtend(state.currentTrack.id, true);
    setState({
      queueRevision: page.revision,
      queueTotal: page.total,
      currentIndex: page.currentIndex,
      autoplaySimilar: page.autoplaySimilar,
      queueOpen: true,
      lyricsOpen: false,
    });
    window.dispatchEvent(new Event("phoobarium:queue-changed"));
    return page.changedCount ?? 0;
  },
  async playQueueItem(position: number, currentTrack: Track) {
    const previous = playerStore.getState();
    emitPlaybackFlush();
    setState({ currentTrack, currentIndex: position, playing: true, progress: 0, pendingResumePositionMs: null });
    try {
      await backend.queuePlayIndex(position, previous.queueRevision, currentTrack.id);
    } catch (error) {
      setState({
        currentTrack: previous.currentTrack,
        currentIndex: previous.currentIndex,
        playing: previous.playing,
        progress: previous.progress,
      });
      throw error;
    }
  },
};

export function usePlayerStore<T>(selector: (snapshot: PlayerState) => T): T {
  return useStore(playerStore, selector);
}
