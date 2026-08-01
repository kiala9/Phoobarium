import { describe, expect, it } from "vitest";
import { backend, describeBackendError } from "../../src/services/backend";

describe("paged browser backend contract", () => {
  it("returns bounded pages and an accurate library summary", async () => {
    const [summary, page] = await Promise.all([
      backend.libraryGetSummary(),
      backend.libraryListTracks({ offset: 20, limit: 25 }),
    ]);
    expect(page.offset).toBe(20);
    expect(page.limit).toBe(25);
    expect(page.items).toHaveLength(25);
    expect(page.total).toBe(summary.trackCount);
    expect(summary.totalDurationMs).toBeGreaterThan(0);
    expect(summary.albumCount).toBeGreaterThan(0);
    expect(summary.artistCount).toBeGreaterThan(0);
  });

  it("locates a track without hydrating the full library", async () => {
    const page = await backend.libraryListTracks({ offset: 37, limit: 1 });
    const result = await backend.libraryLocateTrack({ trackId: page.items[0].id });
    expect(result).toMatchObject({ found: true, index: 37, trackId: page.items[0].id });
  });

  it("supports playlist create, rename, detail paging, and delete", async () => {
    const created = await backend.playlistCreate({ name: "Unit playlist", description: "Temporary" });
    const renamed = await backend.playlistRename({ playlistId: created.id, name: "Renamed playlist" });
    expect(renamed.name).toBe("Renamed playlist");
    const detail = await backend.playlistGetItems({ playlistId: created.id, offset: 0, limit: 20 });
    expect(detail).toMatchObject({ total: 0, offset: 0, limit: 20 });
    await backend.playlistDelete(created.id);
    expect((await backend.listPlaylists()).some((playlist) => playlist.id === created.id)).toBe(false);
  });

  it("rebuilds the browser heartbeat tail instead of returning a no-op mock", async () => {
    const before = await backend.queueGetPage({ offset: 0, limit: 50 });
    expect(before.items.length).toBeGreaterThan(1);
    const currentTrackId = before.items[0].track.id;
    await backend.queueSetAutoplay(true);

    const first = await backend.queueMaybeExtend(currentTrackId, true);
    const second = await backend.queueMaybeExtend(currentTrackId, true);

    expect(first.changedCount).toBeGreaterThan(0);
    expect(second.changedCount).toBeGreaterThan(0);
    expect(first.revision).toBeGreaterThan(before.revision);
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(first.items[0].track.id).toBe(currentTrackId);
    expect(second.items[0].track.id).toBe(currentTrackId);
    expect(second.items[1].track.id).not.toBe(first.items[1].track.id);
  });

  it("renders structured Tauri command errors instead of Object", () => {
    expect(describeBackendError({ code: "NOT_READY", message: "Bridge 未连接" }))
      .toBe("Bridge 未连接（NOT_READY）");
  });

  it("returns a bounded spectrum frame for browser preview", async () => {
    const spectrum = await backend.audioGetSpectrum(200, 777);
    expect(spectrum.available).toBe(true);
    expect(spectrum.bands).toHaveLength(96);
    expect(spectrum.bands.every((value) => value >= 0 && value <= 1)).toBe(true);
    expect(spectrum.sampleRate).toBe(48_000);
    expect(spectrum.fftSize).toBe(1024);
  });
});
