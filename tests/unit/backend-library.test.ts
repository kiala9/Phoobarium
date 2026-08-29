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

  it("persists playlist item moves in browser mode", async () => {
    const sourceTracks = (await backend.libraryListTracks({ offset: 0, limit: 3 })).items;
    const created = await backend.playlistCreate({ name: "Reorder playlist" });
    await backend.playlistAddTracks({ playlistId: created.id, trackIds: sourceTracks.map((track) => track.id) });

    await backend.playlistMoveItem({
      playlistId: created.id,
      fromPosition: 0,
      toPosition: 2,
      expectedTrackId: sourceTracks[0].id,
    });

    const detail = await backend.playlistGetItems({ playlistId: created.id, offset: 0, limit: 10 });
    expect(detail.items.map((item) => item.track.id)).toEqual([
      sourceTracks[1].id,
      sourceTracks[2].id,
      sourceTracks[0].id,
    ]);
    await backend.playlistDelete(created.id);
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

  it("indexes multi-artist credits by contributor while preserving raw track search", async () => {
    const raw = "*菜乃/ろん/こばと/F9/nayuta/のぞむ/nameless";
    const rawSearch = await backend.libraryListTracks({ query: raw, offset: 0, limit: 10 });
    const contributorSearch = await backend.libraryListTracks({ query: "ろん", offset: 0, limit: 10 });
    const artists = await backend.libraryListArtists({ query: "ろん", offset: 0, limit: 10 });

    expect(rawSearch.items.some((track) => track.artist === raw)).toBe(true);
    expect(contributorSearch.items.some((track) => track.artist === raw)).toBe(true);
    expect(artists.items.some((artist) => artist.name === "ろん")).toBe(true);
    expect(artists.items.some((artist) => artist.name === raw)).toBe(false);

    const artist = artists.items.find((item) => item.name === "ろん");
    expect(artist).toBeDefined();
    const detail = await backend.libraryListCollectionTracks({ source: { type: "artist", artistId: artist!.id }, offset: 0, limit: 20 });
    expect(detail.items.some((track) => track.artist === raw)).toBe(true);
  });

  it("does not create artist cards for leading-artist slash credits", async () => {
    const artists = await backend.libraryListArtists({ offset: 0, limit: 50 });

    expect(artists.items.some((artist) => artist.name === "40mP")).toBe(true);
    expect(artists.items.some((artist) => artist.name === "GUMI")).toBe(true);
    expect(artists.items.some((artist) => artist.name === "40mP/GUMI")).toBe(false);

    const gumi = artists.items.find((artist) => artist.name === "GUMI");
    expect(gumi).toBeDefined();
    const detail = await backend.libraryListCollectionTracks({ source: { type: "artist", artistId: gumi!.id }, offset: 0, limit: 20 });
    expect(detail.items.some((track) => track.artist === "40mP/GUMI")).toBe(true);
  });

  it("checkpoints a playback context while progress follows the active track", async () => {
    const [first, second] = (await backend.libraryListTracks({ offset: 3, limit: 2 })).items;
    const source = { type: "explicit", trackIds: [first.id, second.id] } as const;
    await backend.playbackClearResume();
    await backend.playerPlayContext({ source, startTrackId: first.id });
    await backend.playbackRecordProgress({
      trackId: first.id,
      positionMs: 20_000,
      durationMs: Math.max(first.durationMs, 80_000),
      listenedMs: 35_000,
      playedAt: "2026-08-02T10:00:00.000Z",
      source,
    });
    await backend.playbackRecordProgress({
      trackId: second.id,
      positionMs: 1_000,
      durationMs: Math.max(second.durationMs, 80_000),
      playedAt: "2026-08-02T10:01:00.000Z",
      source,
    });

    const resume = await backend.playbackListResume(5);
    expect(resume).toHaveLength(1);
    expect(resume[0]).toMatchObject({ trackId: second.id, positionMs: 1_000, source });
    expect(await backend.playbackGetLastSession()).toMatchObject({ trackId: second.id, source });

    await backend.playbackClearResume();
    await backend.playbackRecordProgress({
      trackId: second.id,
      positionMs: 12_000,
      durationMs: Math.max(second.durationMs, 80_000),
      source,
    });
    expect(await backend.playbackListResume(5)).toHaveLength(0);
    const topArtists = await backend.playbackListTopArtists(4);
    expect(topArtists.some((artist) => artist.listenedMs > 0)).toBe(true);
  });

  it("keeps the five most recent queue contexts and updates a reused source", async () => {
    const items = (await backend.libraryListTracks({ offset: 10, limit: 12 })).items;
    expect(items.length).toBeGreaterThanOrEqual(7);
    await backend.playbackClearResume();
    const sources = Array.from({ length: 6 }, (_, index) => ({
      type: "explicit" as const,
      trackIds: [items[index].id, items[index + 1].id],
    }));
    for (const source of sources) {
      await backend.playerPlayContext({ source, startTrackId: source.trackIds[0] });
    }
    const recent = await backend.playbackListResume(10);
    expect(recent).toHaveLength(5);
    expect(recent.some((item) => item.contextId === JSON.stringify(sources[0]))).toBe(false);

    await backend.playerPlayContext({ source: sources[3], startTrackId: sources[3].trackIds[1] });
    const updated = await backend.playbackListResume(10);
    expect(updated).toHaveLength(5);
    expect(updated.filter((item) => item.contextId === JSON.stringify(sources[3]))).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      contextId: JSON.stringify(sources[3]),
      trackId: sources[3].trackIds[1],
    });
  });

  it("freezes an autoplay-extended queue before switching playback contexts", async () => {
    const [first, second, third, fourth] = (await backend.libraryListTracks({ offset: 20, limit: 4 })).items;
    const outgoingSource = { type: "explicit", trackIds: [first.id, second.id] } as const;
    const nextSource = { type: "explicit", trackIds: [third.id, fourth.id] } as const;
    await backend.playbackClearResume();
    await backend.playerPlayContext({ source: outgoingSource, startTrackId: first.id });
    await backend.queueSetAutoplay(true);
    const extended = await backend.queueMaybeExtend(first.id, true);
    await backend.playbackRecordProgress({
      trackId: first.id,
      positionMs: 20_000,
      durationMs: Math.max(first.durationMs, 80_000),
      source: outgoingSource,
    });

    await backend.playerPlayContext({ source: nextSource, startTrackId: third.id });

    const outgoing = (await backend.playbackListResume(5))
      .find((item) => item.contextId === JSON.stringify(outgoingSource));
    expect(outgoing?.trackCount).toBe(extended.total);
    expect(outgoing?.source).toMatchObject({ type: "explicit" });
    expect(outgoing?.source?.type === "explicit" ? outgoing.source.trackIds : []).toHaveLength(extended.total);
  });

  it("follows queue drift only up to the live track inside one context", async () => {
    const [first, second] = (await backend.libraryListTracks({ offset: 40, limit: 2 })).items;
    const source = { type: "explicit", trackIds: [first.id, second.id] } as const;
    await backend.playbackClearResume();
    await backend.playerPlayContext({ source, startTrackId: first.id });
    await backend.queueSetAutoplay(true);
    const extended = await backend.queueMaybeExtend(second.id, true);
    expect(extended.total).toBeGreaterThan(2);

    // Live track inside the shared prefix: the row still follows it.
    await backend.playbackRecordProgress({
      trackId: second.id,
      positionMs: 20_000,
      durationMs: Math.max(second.durationMs, 80_000),
      source,
    });
    let row = (await backend.playbackListResume(5))
      .find((item) => item.contextId === JSON.stringify(source));
    expect(row?.trackId).toBe(second.id);

    // Live track inside the replaced heartbeat tail: the stored snapshot no
    // longer explains the session, so the row keeps its own anchor.
    const tailTrack = (await backend.queueGetPage({ offset: 2, limit: 1 })).items[0];
    await backend.playbackRecordProgress({
      trackId: tailTrack.track.id,
      positionMs: 20_000,
      durationMs: Math.max(tailTrack.track.durationMs, 80_000),
      source,
    });
    row = (await backend.playbackListResume(5))
      .find((item) => item.contextId === JSON.stringify(source));
    expect(row?.trackId).toBe(first.id);
  });

  it("heals a stale active-context marker from the progress source", async () => {
    const [first, second, third, fourth] = (await backend.libraryListTracks({ offset: 50, limit: 4 })).items;
    const outgoing = { type: "explicit", trackIds: [first.id, second.id] } as const;
    const live = { type: "explicit", trackIds: [third.id, fourth.id] } as const;
    await backend.playbackClearResume();
    await backend.playerPlayContext({ source: outgoing, startTrackId: first.id });
    // Clearing keeps the old marker while playback (adopted elsewhere) has
    // already moved on; the next sourced progress write must converge it.
    await backend.playbackClearResume();
    await backend.playbackRecordProgress({
      trackId: third.id,
      positionMs: 20_000,
      durationMs: Math.max(third.durationMs, 80_000),
      source: live,
    });
    expect(await backend.playbackGetLastSession()).toMatchObject({
      contextId: JSON.stringify(live),
    });
  });

  it("saves the current queue as a playlist without removing duplicates", async () => {
    const [first, second] = (await backend.libraryListTracks({ offset: 30, limit: 2 })).items;
    const source = { type: "explicit" as const, trackIds: [first.id, second.id, first.id] };
    await backend.playerPlayContext({ source, startTrackId: first.id });
    const playlist = await backend.playlistCreateFromQueue({ name: "Saved duplicate queue" });
    const detail = await backend.playlistGetItems({ playlistId: playlist.id, offset: 0, limit: 10 });
    expect(detail.items.map((item) => item.track.id)).toEqual(source.trackIds);
    await backend.playlistDelete(playlist.id);
  });
});
