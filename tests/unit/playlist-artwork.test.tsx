/** @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaylistArtwork } from "../../src/components/ui/MediaCards";
import { favoritesPlaylist } from "../../src/lib/systemPlaylists";

const { coverArtProps } = vi.hoisted(() => ({
  coverArtProps: vi.fn(),
}));

vi.mock("../../src/components/ui/CoverArt", () => ({
  CoverArt: (props: Record<string, unknown>) => {
    coverArtProps(props);
    return <span data-testid="cover-art" />;
  },
}));

describe("shared playlist artwork", () => {
  afterEach(() => {
    cleanup();
    coverArtProps.mockReset();
  });

  it("keeps the dynamic favorite cover identity in compact shelves", () => {
    const artworkUrl = "http://phoobarium-art.localhost/favorite-track/128";
    const playlist = favoritesPlaylist(3, artworkUrl, "favorite-track", 12);

    const { container } = render(
      <PlaylistArtwork playlist={playlist} showPlayCount={false} size="small" />,
    );

    expect(coverArtProps).toHaveBeenCalledWith(expect.objectContaining({
      artworkUrl,
      trackId: "favorite-track",
      title: "我最喜欢的歌曲",
      size: "small",
    }));
    expect(container.querySelector(".playlist-card__favorite-overlay")).not.toBeNull();
    expect(container.querySelector(".playlist-card__play-count")).toBeNull();
  });
});
