import { beforeEach, describe, expect, it } from "vitest";
import {
  clearViewMemory,
  getViewMemory,
  loadNavigationMemory,
  makeViewKey,
  saveNavigationMemory,
  saveViewMemory,
  VIEW_MEMORY_MAX_ENTRIES,
} from "../../src/lib/viewMemory";

const memoryStorage = () => {
  const values = new Map<string, string>();
  return {
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
    values,
  };
};

describe("view memory", () => {
  beforeEach(() => clearViewMemory());

  it("keeps a page snapshot for the lifetime of the renderer session", () => {
    const viewKey = makeViewKey(["albums", "recent:desc"]);
    saveViewMemory({
      viewKey,
      anchorItemId: "album-42",
      anchorOffsetPx: 12,
      scrollOffsetPx: 2048,
      focusedItemId: "album-42",
    }, 1_000);

    expect(getViewMemory(viewKey)?.anchorItemId).toBe("album-42");
  });

  it("keeps sorting and query state isolated in the key", () => {
    const recent = makeViewKey(["artists", "", "name:asc"]);
    const filtered = makeViewKey(["artists", "Lamp", "name:asc"]);

    saveViewMemory({ viewKey: recent, anchorItemId: "artist-a", anchorOffsetPx: 0, scrollOffsetPx: 100, focusedItemId: null }, 0);

    expect(getViewMemory(recent)?.scrollOffsetPx).toBe(100);
    expect(getViewMemory(filtered)).toBeNull();
  });

  it("bounds session memory with least-recently-used eviction", () => {
    for (let index = 0; index <= VIEW_MEMORY_MAX_ENTRIES; index += 1) {
      saveViewMemory({
        viewKey: `view-${index}`,
        anchorItemId: null,
        anchorOffsetPx: 0,
        scrollOffsetPx: index,
        focusedItemId: null,
      }, index);
    }

    expect(getViewMemory("view-0")).toBeNull();
    expect(getViewMemory(`view-${VIEW_MEMORY_MAX_ENTRIES}`)?.scrollOffsetPx).toBe(VIEW_MEMORY_MAX_ENTRIES);
  });

  it("restores navigation without retaining collection track arrays or artwork payloads", () => {
    const { storage, values } = memoryStorage();
    saveNavigationMemory({
      activePage: "albums",
      searchQuery: "ambient",
      activeAlbum: {
        id: "album-42",
        title: "Idle Memory",
        artist: "Phoobarium",
        year: 2026,
        hue: 220,
        trackCount: 1_000,
        description: "session navigation",
        artworkTrackId: "track-42",
        artworkTrackIds: Array.from({ length: 1_000 }, (_, index) => `track-${index}`),
        trackIds: Array.from({ length: 1_000 }, (_, index) => `track-${index}`),
        artworkUrl: `data:image/png;base64,${"x".repeat(8_192)}`,
      },
      activeArtist: null,
      activePlaylistId: null,
      libraryTab: "cache",
    }, storage);

    const restored = loadNavigationMemory(storage);
    const stored = [...values.values()][0];
    expect(stored.length).toBeLessThan(1_024);
    expect(restored).toMatchObject({
      activePage: "albums",
      searchQuery: "ambient",
      activeAlbum: { id: "album-42", artworkTrackId: "track-42", artworkUrl: null },
      libraryTab: "cache",
    });
    expect(restored?.activeAlbum?.trackIds).toBeUndefined();
    expect(restored?.activeAlbum?.artworkTrackIds).toBeUndefined();
  });
});
