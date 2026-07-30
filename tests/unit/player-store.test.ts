import { describe, expect, it } from "vitest";
import {
  albums,
  getTracksForAlbum,
  tracks,
  type Track,
} from "../../src/data/library";
import {
  type PlayerState,
  selectCurrentTrack,
  selectIsPlaying,
  selectQueue,
} from "../../src/store/playerStore";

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
  ...patch,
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
