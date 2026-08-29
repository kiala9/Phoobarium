import { describe, expect, it, vi } from "vitest";
import {
  albums,
  getTracksForAlbum,
  tracks,
  type Track,
} from "../../src/data/library";
import {
  playerActions,
  playerStore,
  type PlayerState,
  selectCurrentTrack,
  selectIsPlaying,
  selectQueue,
} from "../../src/store/playerStore";
import { backend, type PlayerSnapshot } from "../../src/services/backend";

const sampleTrack: Track = {
  id: "test-track",
  title: "Test title",
  artist: "Test artist",
  album: "Test album",
  duration: "3:00",
  seconds: 180,
  year: 2026,
  genre: "Test genre",
  hue: 240,
  liked: false,
};

const makeSnapshot = (patch: Partial<PlayerState> = {}): PlayerState => ({
  activePage: "home",
  currentTrack: sampleTrack,
  playing: false,
  shuffle: false,
  repeat: "off",
  progress: 0,
  volume: 0.5,
  queueOpen: false,
  lyricsOpen: false,
  searchQuery: "",
  queue: [sampleTrack],
  queueRevision: 1,
  queueTotal: 1,
  currentIndex: 0,
  autoplaySimilar: false,
  source: { type: "explicit", trackIds: [sampleTrack.id] },
  activePlaybackOrder: "default",
  availablePlaybackOrders: [{ id: "default", name: "Default" }],
  activePlaylistId: null,
  libraryTab: "roots",
  activeAlbum: null,
  activeArtist: null,
  commandError: null,
  pendingLocateTrackId: null,
  pendingResumePositionMs: null,
  resumeContextId: null,
  resumeConfirmationRevision: 0,
  ...patch,
});

const playbackSnapshot = (orderId: string): PlayerSnapshot => ({
  status: "playing",
  track: null,
  positionMs: 0,
  durationMs: 0,
  volume: 0.5,
  muted: false,
  shuffle: orderId === "shuffle",
  repeatMode: "off",
  mock: false,
  queueRevision: 2,
  queueTotal: 1,
  currentIndex: 0,
  activePlaybackOrder: { id: orderId, name: orderId },
  availablePlaybackOrders: [
    { id: "default", name: "Default" },
    { id: "shuffle", name: "Shuffle" },
    { id: "custom", name: "Custom" },
  ],
});

const mockQueuePage = (track: Track = sampleTrack) => ({
  items: [{
    position: 0,
    track: {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: Math.round(track.seconds * 1_000),
      year: track.year,
      genre: track.genre,
      favorite: track.liked,
      artworkUrl: track.artworkUrl ?? null,
    },
  }],
  total: 1,
  offset: 0,
  limit: 200,
  revision: 2,
  currentIndex: 0,
  autoplaySimilar: false,
});

describe("player store selectors", () => {
  it("selects the current track without cloning it", () => {
    const snapshot = makeSnapshot();

    expect(selectCurrentTrack(snapshot)).toBe(snapshot.currentTrack);
  });

  it("selects the queue without cloning it", () => {
    const snapshot = makeSnapshot();

    expect(selectQueue(snapshot)).toBe(snapshot.queue);
  });

  it("selects the playing flag", () => {
    expect(selectIsPlaying(makeSnapshot({ playing: true }))).toBe(true);
    expect(selectIsPlaying(makeSnapshot({ playing: false }))).toBe(false);
  });

  it("tracks a newly built queue by its serialized playback context", async () => {
    const original = playerStore.getState();
    const source = { type: "playlist", playlistId: "context-selection" } as const;
    const playContext = vi.spyOn(backend, "playerPlayContext").mockResolvedValue(playbackSnapshot("default"));
    try {
      playerStore.setState(makeSnapshot({ resumeContextId: null }), true);
      playerActions.playSource(source, sampleTrack);

      expect(playerStore.getState().resumeContextId).toBe(JSON.stringify(source));
      expect(playContext).toHaveBeenCalledWith({
        source,
        startTrackId: sampleTrack.id,
        resumeContextId: JSON.stringify(source),
      });
      await Promise.resolve();
    } finally {
      playContext.mockRestore();
      playerStore.setState(original, true);
    }
  });

  it("distinguishes an omitted track correction from an explicit stopped snapshot", () => {
    const original = playerStore.getState();
    try {
      playerStore.setState(makeSnapshot({ progress: 0.42 }), true);

      playerActions.applySnapshot({
        playing: true,
        progress: 0,
        volume: 0.5,
        shuffle: false,
        repeat: "off",
      });

      expect(playerStore.getState().currentTrack).toBe(sampleTrack);
      expect(playerStore.getState().progress).toBe(0.42);

      playerActions.applySnapshot({
        track: null,
        playing: false,
        progress: 0,
        volume: 0.5,
        shuffle: false,
        repeat: "off",
        currentIndex: null,
        source: null,
      });
      expect(playerStore.getState().currentTrack.id).toBe("phoobarium:empty");
      expect(playerStore.getState().currentIndex).toBeNull();
      expect(playerStore.getState().source).toBeNull();
    } finally {
      playerStore.setState(original, true);
    }
  });

  it("accepts optional queue and playback context metadata", () => {
    const original = playerStore.getState();
    try {
      playerStore.setState(makeSnapshot(), true);
      playerActions.applySnapshot({
        track: sampleTrack,
        playing: true,
        progress: 0.25,
        volume: 0.8,
        shuffle: true,
        repeat: "all",
        queueRevision: 7,
        queueTotal: 32,
        currentIndex: 9,
        source: { type: "playlist", playlistId: "night" },
        activePlaybackOrder: "shuffle",
        availablePlaybackOrders: [{ id: "shuffle", name: "Shuffle" }],
        autoplaySimilar: true,
      });
      expect(playerStore.getState()).toMatchObject({
        queueRevision: 7,
        queueTotal: 32,
        currentIndex: 9,
        source: { type: "playlist", playlistId: "night" },
        activePlaybackOrder: "shuffle",
        autoplaySimilar: true,
      });
    } finally {
      playerStore.setState(original, true);
    }
  });

  it("keeps the database last-session fallback through a trackless Bridge startup snapshot", () => {
    const original = playerStore.getState();
    const source = { type: "explicit", trackIds: [sampleTrack.id] } as const;
    try {
      playerStore.setState(makeSnapshot({
        currentTrack: { ...sampleTrack, id: "phoobarium:empty" },
        source: null,
      }), true);
      playerActions.restoreLastSession(sampleTrack, 42_000, 180_000, source);

      playerActions.applySnapshot({
        playing: false,
        progress: 0,
        volume: 0.5,
        shuffle: false,
        repeat: "off",
      });

      expect(playerStore.getState()).toMatchObject({
        currentTrack: sampleTrack,
        source,
        playing: false,
        progress: 42_000 / 180_000,
        pendingResumePositionMs: 42_000,
      });
    } finally {
      playerStore.setState(original, true);
    }
  });

  it("recovers an incomplete reload snapshot once the persisted queue arrives", () => {
    const original = playerStore.getState();
    const queuedTrack: Track = { ...sampleTrack, id: "reloaded-track" };
    try {
      playerStore.setState(makeSnapshot({
        currentTrack: { ...sampleTrack, id: "phoobarium:empty" },
        playing: false,
        progress: 0.4,
        queue: [],
        queueTotal: 31,
        currentIndex: 7,
        source: { type: "explicit", trackIds: [queuedTrack.id] },
      }), true);

      playerActions.replaceQueue(
        Array.from({ length: 8 }, (_, index) => index === 7
          ? queuedTrack
          : { ...sampleTrack, id: `queue-track-${index}` }),
        { queueTotal: 31, currentIndex: 7 },
      );

      expect(playerStore.getState().currentTrack.id).toBe("reloaded-track");
      expect(playerStore.getState().progress).toBe(0.4);
    } finally {
      playerStore.setState(original, true);
    }
  });

  it("resets stale end progress when a trackless snapshot advances the queue cursor", () => {
    const original = playerStore.getState();
    const nextTrack: Track = {
      ...sampleTrack,
      id: "next-track",
      title: "Next title",
    };
    try {
      playerStore.setState(makeSnapshot({
        currentTrack: sampleTrack,
        queue: [sampleTrack, nextTrack],
        queueTotal: 2,
        currentIndex: 0,
        progress: 1,
      }), true);

      playerActions.applySnapshot({
        playing: false,
        progress: 1,
        volume: 0.5,
        shuffle: false,
        repeat: "off",
        currentIndex: 1,
      });

      expect(playerStore.getState().currentTrack.id).toBe("next-track");
      expect(playerStore.getState().progress).toBe(0);
      expect(playerStore.getState().playing).toBe(false);
    } finally {
      playerStore.setState(original, true);
    }
  });

  it("rebuilds the saved playlist context when continuing a track", async () => {
    const original = playerStore.getState();
    const nextTrack: Track = { ...sampleTrack, id: "playlist-next-track" };
    const source = { type: "playlist", playlistId: "saved-playlist" } as const;
    const playContext = vi.spyOn(backend, "playerPlayContext").mockResolvedValue(playbackSnapshot("default"));
    const command = vi.spyOn(backend, "playerCommand").mockResolvedValue(playbackSnapshot("default"));
    const queuePage = vi.spyOn(backend, "queueGetPage").mockResolvedValue(mockQueuePage(sampleTrack));
    try {
      playerStore.setState(makeSnapshot({
        currentTrack: nextTrack,
        queue: [nextTrack],
        queueTotal: 1,
        currentIndex: 0,
      }), true);

      const contextId = JSON.stringify(source);
      const resumed = await playerActions.resumePlayback(
        sampleTrack,
        42_000,
        180_000,
        source,
        contextId,
      );

      expect(resumed).toBe(true);
      expect(playContext).toHaveBeenCalledWith({
        source,
        startTrackId: sampleTrack.id,
        resumeContextId: contextId,
      });
      expect(command).toHaveBeenCalledWith({
        type: "seek",
        position: 42_000,
        intent: "resume_restore",
        surface: "resume",
      });
      expect(queuePage).toHaveBeenCalled();
      // Resume confirmation waits until the rebuilt queue is hydrated locally.
      expect(playerStore.getState().queue.map((track) => track.id)).toEqual([sampleTrack.id]);
      expect(playerStore.getState()).toMatchObject({
        currentTrack: sampleTrack,
        playing: true,
        progress: 42_000 / 180_000,
        resumeContextId: contextId,
        resumeConfirmationRevision: 1,
        queueTotal: 1,
        queueRevision: 2,
      });
    } finally {
      playContext.mockRestore();
      command.mockRestore();
      queuePage.mockRestore();
      playerStore.setState(original, true);
    }
  });

  it("retries a stale resume source once with the managed queue", async () => {
    const original = playerStore.getState();
    const nextTrack: Track = { ...sampleTrack, id: "resume-next-track" };
    const staleSource = { type: "explicit", trackIds: [nextTrack.id] } as const;
    const fallbackSource = {
      type: "explicit",
      trackIds: [sampleTrack.id, nextTrack.id],
    } as const;
    const playContext = vi.spyOn(backend, "playerPlayContext")
      .mockRejectedValueOnce({ code: "invalid_request", message: "startTrackId is not in the playback source" })
      .mockResolvedValueOnce(playbackSnapshot("default"));
    const command = vi.spyOn(backend, "playerCommand").mockResolvedValue(playbackSnapshot("default"));
    const queuePage = vi.spyOn(backend, "queueGetPage").mockResolvedValue(mockQueuePage(sampleTrack));
    try {
      playerStore.setState(makeSnapshot({
        queue: [sampleTrack, nextTrack],
        queueTotal: 2,
        currentIndex: 0,
      }), true);

      playerActions.resumePlayback(sampleTrack, 42_000, 180_000, staleSource);
      await vi.waitFor(() => expect(command).toHaveBeenCalled());
      await vi.waitFor(() => expect(queuePage).toHaveBeenCalled());

      expect(playContext).toHaveBeenNthCalledWith(1, {
        source: staleSource,
        startTrackId: sampleTrack.id,
        resumeContextId: undefined,
      });
      expect(playContext).toHaveBeenNthCalledWith(2, {
        source: fallbackSource,
        startTrackId: sampleTrack.id,
        resumeContextId: undefined,
      });
      expect(command).toHaveBeenCalledWith({
        type: "seek",
        position: 42_000,
        intent: "resume_restore",
        surface: "resume",
      });
    } finally {
      playContext.mockRestore();
      command.mockRestore();
      queuePage.mockRestore();
      playerStore.setState(original, true);
    }
  });

  it("keeps the resumed track playing when the initial seek is temporarily unavailable", async () => {
    const original = playerStore.getState();
    const source = { type: "playlist", playlistId: "saved-playlist" } as const;
    const playContext = vi.spyOn(backend, "playerPlayContext").mockResolvedValue(playbackSnapshot("default"));
    const command = vi.spyOn(backend, "playerCommand").mockRejectedValue(new Error("now-playing is not seekable yet"));
    const queuePage = vi.spyOn(backend, "queueGetPage").mockResolvedValue(mockQueuePage(sampleTrack));
    vi.useFakeTimers();
    try {
      playerStore.setState(makeSnapshot({ playing: false }), true);

      const resume = playerActions.resumePlayback(sampleTrack, 42_000, 180_000, source);
      await vi.runAllTimersAsync();
      await expect(resume).resolves.toBe(true);

      expect(playContext).toHaveBeenCalledWith({
        source,
        startTrackId: sampleTrack.id,
        resumeContextId: undefined,
      });
      expect(command).toHaveBeenCalledTimes(4);
      expect(queuePage).toHaveBeenCalled();
      expect(playerStore.getState()).toMatchObject({
        currentTrack: sampleTrack,
        source,
        playing: true,
        pendingResumePositionMs: 42_000,
        resumeConfirmationRevision: 1,
      });
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      playContext.mockRestore();
      command.mockRestore();
      queuePage.mockRestore();
      playerStore.setState(original, true);
    }
  });

  it("seeks once foobar exposes the resumed track after a bounded delay", async () => {
    const original = playerStore.getState();
    const source = { type: "playlist", playlistId: "saved-playlist" } as const;
    const playContext = vi.spyOn(backend, "playerPlayContext").mockResolvedValue(playbackSnapshot("default"));
    const command = vi.spyOn(backend, "playerCommand")
      .mockRejectedValueOnce(new Error("now-playing is not seekable yet"))
      .mockRejectedValueOnce(new Error("now-playing is not seekable yet"))
      .mockResolvedValueOnce(playbackSnapshot("default"));
    const queuePage = vi.spyOn(backend, "queueGetPage").mockResolvedValue(mockQueuePage(sampleTrack));
    vi.useFakeTimers();
    try {
      playerStore.setState(makeSnapshot({ playing: false }), true);

      const resume = playerActions.resumePlayback(sampleTrack, 42_000, 180_000, source);
      await Promise.resolve();
      expect(playerStore.getState().resumeConfirmationRevision).toBe(0);
      await vi.runAllTimersAsync();
      await expect(resume).resolves.toBe(true);

      expect(command).toHaveBeenCalledTimes(3);
      expect(queuePage).toHaveBeenCalled();
      expect(playerStore.getState()).toMatchObject({
        currentTrack: sampleTrack,
        playing: true,
        pendingResumePositionMs: null,
        resumeConfirmationRevision: 1,
      });
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      playContext.mockRestore();
      command.mockRestore();
      queuePage.mockRestore();
      playerStore.setState(original, true);
    }
  });

  it("does not confirm resume until the local queue is hydrated", async () => {
    const original = playerStore.getState();
    const source = { type: "playlist", playlistId: "saved-playlist" } as const;
    const playContext = vi.spyOn(backend, "playerPlayContext").mockResolvedValue(playbackSnapshot("default"));
    const command = vi.spyOn(backend, "playerCommand").mockResolvedValue(playbackSnapshot("default"));
    const queuePage = vi.spyOn(backend, "queueGetPage").mockRejectedValue(new Error("queue unavailable"));
    try {
      playerStore.setState(makeSnapshot({
        currentTrack: { ...sampleTrack, id: "other" },
        queue: [{ ...sampleTrack, id: "other" }],
        queueTotal: 1,
      }), true);

      const resumed = await playerActions.resumePlayback(sampleTrack, 0, 180_000, source);
      expect(resumed).toBe(false);
      expect(playerStore.getState().resumeConfirmationRevision).toBe(0);
      expect(playerStore.getState().queue.map((track) => track.id)).toEqual(["other"]);
    } finally {
      playContext.mockRestore();
      command.mockRestore();
      queuePage.mockRestore();
      playerStore.setState(original, true);
    }
  });

  it("adjusts volume from the latest value and clamps the result", async () => {
    const original = playerStore.getState();
    const write = vi.spyOn(backend, "playerCommand").mockResolvedValue(playbackSnapshot("default"));
    vi.useFakeTimers();
    try {
      playerStore.setState(makeSnapshot({ volume: 0.5 }), true);

      playerActions.adjustVolume(0.02);
      playerActions.adjustVolume(0.02);
      expect(playerStore.getState().volume).toBeCloseTo(0.54);

      playerActions.adjustVolume(2);
      expect(playerStore.getState().volume).toBe(1);

      await vi.runAllTimersAsync();
      expect(write).toHaveBeenLastCalledWith({ type: "volume", value: 1 });
    } finally {
      playerActions.commitVolume();
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      write.mockRestore();
      playerStore.setState(original, true);
    }
  });

  it("serializes playback-order writes and rolls the latest failure back to the last confirmed order", async () => {
    const original = playerStore.getState();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let resolveFirst!: (snapshot: PlayerSnapshot) => void;
    let rejectSecond!: (error: Error) => void;
    const first = new Promise<PlayerSnapshot>((resolve) => { resolveFirst = resolve; });
    const second = new Promise<PlayerSnapshot>((_resolve, reject) => { rejectSecond = reject; });
    const write = vi.spyOn(backend, "playerSetPlaybackOrder")
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);
    try {
      playerStore.setState(makeSnapshot(), true);
      playerActions.applySnapshot({
        playing: false,
        progress: 0,
        volume: 0.5,
        shuffle: false,
        repeat: "off",
        activePlaybackOrder: "default",
        availablePlaybackOrders: playbackSnapshot("default").availablePlaybackOrders,
      });

      playerActions.setPlaybackOrder("shuffle");
      playerActions.setPlaybackOrder("custom");
      await Promise.resolve();
      expect(write).toHaveBeenCalledTimes(1);

      resolveFirst(playbackSnapshot("shuffle"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(write).toHaveBeenCalledTimes(2);

      rejectSecond(new Error("write failed"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(playerStore.getState().activePlaybackOrder).toBe("shuffle");
    } finally {
      consoleError.mockRestore();
      write.mockRestore();
      playerStore.setState(original, true);
    }
  });
});

describe("library helpers", () => {
  it("limits an album result to matching tracks and its declared track count", () => {
    const album = albums.find((candidate) => candidate.title === tracks[0].album);
    expect(album).toBeDefined();
    if (!album) throw new Error("fixture must include the first track's album");
    const result = getTracksForAlbum(album);

    expect(result.length).toBeGreaterThan(0);
    expect(result.length).toBeLessThanOrEqual(album.trackCount);
    expect(result.every((track) => track.album === album.title)).toBe(true);
  });
});
