import { beforeEach, describe, expect, it } from "vitest";
import {
  clearViewMemory,
  getViewMemory,
  makeViewKey,
  saveViewMemory,
  VIEW_MEMORY_MAX_ENTRIES,
} from "../../src/lib/viewMemory";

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
});
