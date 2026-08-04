/** @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAVORITES_PLAYLIST_ID, favoritesPlaylist } from "../../src/lib/systemPlaylists";
import { PlaylistsPage } from "../../src/pages/PlaylistsPage";
import { backend } from "../../src/services/backend";
import { libraryStore } from "../../src/store/libraryStore";
import { playerStore } from "../../src/store/playerStore";

const { coverArtProps } = vi.hoisted(() => ({
  coverArtProps: vi.fn(),
}));

vi.mock("../../src/components/ui/CoverArt", () => ({
  CoverArt: (props: Record<string, unknown>) => {
    coverArtProps(props);
    return null;
  },
}));

vi.mock("../../src/hooks/useMotionIn", () => ({
  useMotionIn: () => undefined,
}));

vi.mock("../../src/hooks/useScrollViewMemory", () => ({
  useScrollViewMemory: () => undefined,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: () => ({
    getTotalSize: () => 0,
    getVirtualItems: () => [],
  }),
}));

describe("playlist detail artwork", () => {
  const initialLibraryState = libraryStore.getState();
  const initialPlayerState = playerStore.getState();

  afterEach(() => {
    cleanup();
    coverArtProps.mockReset();
    libraryStore.setState(initialLibraryState, true);
    playerStore.setState(initialPlayerState, true);
    vi.restoreAllMocks();
  });

  it("uses the same dynamic artwork identity as the playlist overview", () => {
    const artworkUrl = "http://phoobarium-art.localhost/favorite-track/128";
    libraryStore.setState({
      ...initialLibraryState,
      playlists: [favoritesPlaylist(1, artworkUrl, "favorite-track", 12)],
    });
    playerStore.setState({
      ...initialPlayerState,
      activePlaylistId: FAVORITES_PLAYLIST_ID,
    });
    vi.spyOn(backend, "libraryListTracks").mockResolvedValue({
      view: "favorites",
      items: [],
      total: 1,
      offset: 0,
      limit: 160,
    });

    render(<PlaylistsPage />);

    expect(coverArtProps).toHaveBeenCalledWith(expect.objectContaining({
      artworkUrl,
      trackId: "favorite-track",
      title: "我最喜欢的歌曲",
    }));
  });
});
