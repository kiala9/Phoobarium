/** @vitest-environment jsdom */

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoverArt, getArtworkRequestCacheSizes, trimArtworkRequests } from "../../src/components/ui/CoverArt";
import { backend } from "../../src/services/backend";

class DecodableImage {
  complete = false;
  naturalWidth = 1;
  onerror: OnErrorEventHandler | null = null;
  onload: ((this: GlobalEventHandlers, ev: Event) => unknown) | null = null;

  set src(_value: string) {
    this.complete = true;
    queueMicrotask(() => this.onload?.call(this as unknown as GlobalEventHandlers, new Event("load")));
  }
}

describe("shared album artwork", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses the first available sibling cover for every visible track in the album", async () => {
    vi.stubGlobal("Image", DecodableImage);
    const artwork = vi.spyOn(backend, "getArtwork").mockImplementation(async (trackId, size) =>
      trackId === "track-with-cover" ? `http://artwork.local/${trackId}/${size}` : null,
    );
    const { container } = render(
      <>
        <CoverArt albumId="shared-album" hue={10} size="small" title="No embedded art" trackId="track-without-cover" />
        <CoverArt albumId="shared-album" hue={20} size="small" title="Has embedded art" trackId="track-with-cover" />
      </>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cover-art__image")).toHaveLength(2));
    const urls = [...container.querySelectorAll<HTMLImageElement>(".cover-art__image")]
      .map((image) => image.src);

    expect(new Set(urls)).toEqual(new Set(["http://artwork.local/track-with-cover/128"]));
    expect(artwork).toHaveBeenCalledWith("track-without-cover", 128);
    expect(artwork).toHaveBeenCalledWith("track-with-cover", 128);
  });

  it("trims cached artwork requests so memory pressure relief forces a refetch", async () => {
    vi.stubGlobal("Image", DecodableImage);
    trimArtworkRequests(0);
    const artwork = vi.spyOn(backend, "getArtwork").mockResolvedValue("http://artwork.local/trim-target/128");

    const first = render(<CoverArt hue={10} size="small" title="Trim target" trackId="trim-target" />);
    await waitFor(() => expect(first.container.querySelector(".cover-art__image")).not.toBeNull());
    expect(artwork).toHaveBeenCalledTimes(1);
    expect(getArtworkRequestCacheSizes().track).toBe(1);
    first.unmount();

    trimArtworkRequests(0);
    expect(getArtworkRequestCacheSizes().track).toBe(0);

    render(<CoverArt hue={10} size="small" title="Trim target" trackId="trim-target" />);
    await waitFor(() => expect(artwork).toHaveBeenCalledTimes(2));
  });

  it("keeps a lightweight album URL hint across idle trims and reuses it at hero size", async () => {
    const artwork = vi.spyOn(backend, "getArtwork").mockResolvedValue(null);
    const known = render(
      <CoverArt
        albumId="idle-album"
        artworkUrl="http://artwork.local/sibling-cover/128"
        hue={10}
        size="small"
        title="Known sibling"
        trackId="sibling-cover"
      />,
    );
    expect(known.container.querySelector<HTMLImageElement>(".cover-art__image")?.src)
      .toBe("http://artwork.local/sibling-cover/128");

    trimArtworkRequests(0);
    known.unmount();
    const restored = render(
      <CoverArt
        albumId="idle-album"
        hue={20}
        size="hero"
        title="Missing current track"
        trackId="track-without-cover"
      />,
    );

    await waitFor(() => expect(restored.container.querySelector<HTMLImageElement>(".cover-art__image")?.src)
      .toBe("http://artwork.local/sibling-cover/512"));
    expect(artwork).not.toHaveBeenCalled();
  });

  it("upgrades persisted artwork URLs from the legacy protocol host", () => {
    const { container } = render(
      <CoverArt
        artworkUrl="http://foobaka-art.localhost/legacy-track/256"
        hue={10}
        size="small"
        title="Legacy artwork"
        trackId="legacy-track"
      />,
    );

    expect(container.querySelector<HTMLImageElement>(".cover-art__image")?.src)
      .toBe("http://phoobarium-art.localhost/legacy-track/128");
  });
});
