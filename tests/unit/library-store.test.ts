import { afterEach, describe, expect, it, vi } from "vitest";
import { backend, type BackendTrack, type LibrarySummary, type PlaylistSummary } from "../../src/services/backend";
import { libraryActions, libraryStore, toLibraryTrack } from "../../src/store/libraryStore";
import { FAVORITES_PLAYLIST_ID, favoritesPlaylist } from "../../src/lib/systemPlaylists";

const zeroSummary: LibrarySummary = {
  trackCount: 0,
  albumCount: 0,
  artistCount: 0,
  playlistCount: 0,
  totalDurationMs: 0,
  playlistItemCount: 0,
  playlistDurationMs: 0,
  favoriteCount: 0,
};

describe("library store hydration", () => {
  const original = libraryStore.getState();

  afterEach(() => {
    vi.restoreAllMocks();
    libraryStore.setState(original, true);
  });

  it("keeps a successful summary when sibling hydration requests fail", async () => {
    const summary: LibrarySummary = {
      trackCount: 5_781,
      albumCount: 1_923,
      artistCount: 1_726,
      playlistCount: 0,
      totalDurationMs: 42_000,
      playlistItemCount: 0,
      playlistDurationMs: 0,
      favoriteCount: 7,
    };
    vi.spyOn(backend, "libraryListTracks").mockRejectedValue(new Error("tracks failed"));
    vi.spyOn(backend, "listPlaylists").mockRejectedValue(new Error("playlists failed"));
    vi.spyOn(backend, "libraryGetSummary").mockResolvedValue(summary);

    libraryStore.setState({ ...original, summary: zeroSummary, tracks: [], playlists: [], playlistSummaries: [] }, true);
    await libraryActions.refresh();

    expect(libraryStore.getState().summary).toEqual(summary);
    expect(libraryStore.getState().playlists[0]).toMatchObject({ id: FAVORITES_PLAYLIST_ID, count: 7 });
    expect(libraryStore.getState().error).toContain("tracks failed");
  });

  it("falls back to paged totals when the summary command fails", async () => {
    const playlist: PlaylistSummary = {
      id: "mix",
      name: "Mix",
      description: null,
      trackCount: 12,
      durationMs: 36_000,
      artworkUrls: [],
      updatedAt: "2026-08-02T00:00:00.000Z",
    };
    vi.spyOn(backend, "libraryListTracks").mockResolvedValue({
      view: "recent",
      items: [],
      total: 5_781,
      offset: 0,
      limit: 48,
    });
    vi.spyOn(backend, "listPlaylists").mockResolvedValue([playlist]);
    vi.spyOn(backend, "libraryGetSummary").mockRejectedValue(new Error("summary failed"));
    vi.spyOn(backend, "libraryListAlbums").mockResolvedValue({ items: [], total: 1_923, offset: 0, limit: 1 });
    vi.spyOn(backend, "libraryListArtists").mockResolvedValue({ items: [], total: 1_726, offset: 0, limit: 1 });

    libraryStore.setState({ ...original, summary: zeroSummary, tracks: [], playlists: [], playlistSummaries: [] }, true);
    await libraryActions.refresh();

    expect(libraryStore.getState().summary).toMatchObject({
      trackCount: 5_781,
      albumCount: 1_923,
      artistCount: 1_726,
      playlistCount: 1,
      playlistItemCount: 12,
      playlistDurationMs: 36_000,
    });
    expect(libraryStore.getState().error).toContain("summary failed");
  });

  it("keeps the system favorites playlist in sync with heart updates", async () => {
    vi.spyOn(backend, "librarySetFavorite").mockResolvedValue({ trackId: "fresh-favorite", favorite: true });
    libraryStore.setState({
      ...original,
      favoriteOverrides: {},
      playlists: [favoritesPlaylist(3)],
      summary: { ...zeroSummary, favoriteCount: 3 },
    }, true);

    await libraryActions.setFavorite("fresh-favorite", true, false);

    expect(libraryStore.getState().summary.favoriteCount).toBe(4);
    expect(libraryStore.getState().playlists[0]).toMatchObject({ id: FAVORITES_PLAYLIST_ID, count: 4 });
  });

  it("gives native tracks from the same normalized album a shared artwork identity", () => {
    const makeTrack = (id: string, album: string): BackendTrack => ({
      id,
      title: id,
      artist: "Album artist",
      album,
      durationMs: 1_000,
      artworkUrl: null,
      trackNumber: null,
      discNumber: null,
      year: null,
      genre: null,
      favorite: false,
    });

    const first = toLibraryTrack(makeTrack("first-track", "苍の彼方のフォーリズム VOCAL&SOUND COLLECTION"));
    const sibling = toLibraryTrack(makeTrack("second-track", "  苍の彼方のフォーリズム VOCAL&SOUND COLLECTION  "));

    expect(first.albumId).toBe(sibling.albumId);
  });
});
