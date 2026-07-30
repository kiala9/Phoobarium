import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { PageId, Track } from "../data/library";
import { dailyTracks, tracks } from "../data/library";
import { backend } from "../services/backend";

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
};

const e2eState =
  typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("e2e");

const initialState: PlayerState = {
  activePage: "home",
  currentTrack: tracks[0],
  playing: true,
  shuffle: false,
  repeat: "all",
  progress: 0.37,
  volume: 0.72,
  queueOpen: e2eState === "queue",
  lyricsOpen: e2eState === "lyrics",
  searchQuery: "",
  queue: dailyTracks,
};

export const selectCurrentTrack = (snapshot: PlayerState) => snapshot.currentTrack;
export const selectQueue = (snapshot: PlayerState) => snapshot.queue;
export const selectIsPlaying = (snapshot: PlayerState) => snapshot.playing;

export const playerStore = createStore<PlayerState>(() => initialState);

const setState = (patch: Partial<PlayerState>) => {
  playerStore.setState(patch);
};

const dispatch = (request: ReturnType<typeof backend.playerCommand>) => {
  void request.catch((error) => {
    console.error("Foobaka player command failed", error);
  });
};

export const playerActions = {
  navigate(activePage: PageId) {
    setState({ activePage, queueOpen: false });
  },
  playTrack(currentTrack: Track, queue = playerStore.getState().queue) {
    setState({ currentTrack, queue, playing: true, progress: 0 });
    dispatch(backend.playerCommand({ type: "playTrack", trackId: currentTrack.id }));
  },
  replaceQueue(queue: Track[]) {
    if (queue.length > 0) setState({ queue });
  },
  applySnapshot(snapshot: {
    track?: Track;
    playing: boolean;
    progress: number;
    volume: number;
    shuffle: boolean;
    repeat: "off" | "all" | "one";
  }) {
    setState({
      ...(snapshot.track ? { currentTrack: snapshot.track } : {}),
      playing: snapshot.playing,
      progress: snapshot.progress,
      volume: snapshot.volume,
      shuffle: snapshot.shuffle,
      repeat: snapshot.repeat,
    });
  },
  togglePlaying() {
    const playing = !playerStore.getState().playing;
    setState({ playing });
    dispatch(backend.playerCommand({ type: playing ? "play" : "pause" }));
  },
  previous() {
    dispatch(backend.playerCommand({ type: "previous" }));
  },
  next() {
    dispatch(backend.playerCommand({ type: "next" }));
  },
  toggleShuffle() {
    setState({ shuffle: !playerStore.getState().shuffle });
  },
  cycleRepeat() {
    const repeat = playerStore.getState().repeat;
    setState({
      repeat: repeat === "off" ? "all" : repeat === "all" ? "one" : "off",
    });
  },
  setProgress(progress: number) {
    setState({ progress });
    const position = Math.round(playerStore.getState().currentTrack.seconds * progress * 1_000);
    dispatch(backend.playerCommand({ type: "seek", position }));
  },
  interpolateProgress(progress: number) {
    setState({ progress: Math.min(1, Math.max(0, progress)) });
  },
  setVolume(volume: number) {
    setState({ volume });
    dispatch(backend.playerCommand({ type: "volume", value: volume }));
  },
  toggleQueue() {
    setState({ queueOpen: !playerStore.getState().queueOpen, lyricsOpen: false });
  },
  toggleLyrics() {
    setState({ lyricsOpen: !playerStore.getState().lyricsOpen, queueOpen: false });
  },
  setSearchQuery(searchQuery: string) {
    setState({ searchQuery, activePage: "search" });
  },
};

export function usePlayerStore<T>(selector: (snapshot: PlayerState) => T): T {
  return useStore(playerStore, selector);
}
