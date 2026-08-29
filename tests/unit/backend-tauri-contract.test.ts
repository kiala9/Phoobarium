import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import { backend, type PlaybackProgressRecord } from "../../src/services/backend";

const hadWindow = "window" in globalThis;
const originalWindow = globalThis.window;

afterEach(() => {
  clearMocks();
  if (hadWindow) {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
      writable: true,
    });
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
});

describe("Tauri playback persistence contract", () => {
  it("nests progress under the Rust command's record argument", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { crypto: globalThis.crypto },
      writable: true,
    });
    const calls: Array<{ command: string; args: unknown }> = [];
    mockIPC((command, args) => {
      calls.push({ command, args });
      return {
        trackId: "track-1",
        positionMs: 42_000,
        durationMs: 180_000,
        updatedAt: "2026-08-04T00:00:00.000Z",
        completed: false,
      };
    });
    const record: PlaybackProgressRecord = {
      trackId: "track-1",
      positionMs: 42_000,
      durationMs: 180_000,
      listenedMs: 2_000,
    };

    await backend.playbackRecordProgress(record);

    expect(calls).toEqual([
      {
        command: "playback_record_progress",
        args: { record },
      },
    ]);
  });

  it("sends playlist moves to the persistent Rust command", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { crypto: globalThis.crypto },
      writable: true,
    });
    const calls: Array<{ command: string; args: unknown }> = [];
    mockIPC((command, args) => {
      calls.push({ command, args });
      return undefined;
    });

    await backend.playlistMoveItem({
      playlistId: "playlist-1",
      fromPosition: 4,
      toPosition: 1,
      expectedTrackId: "track-5",
    });

    expect(calls).toEqual([
      {
        command: "playlist_move_item",
        args: {
          playlistId: "playlist-1",
          fromPosition: 4,
          toPosition: 1,
          expectedTrackId: "track-5",
        },
      },
    ]);
  });

  it("reports seek intent annotations before the player command", async () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { crypto: globalThis.crypto },
      writable: true,
    });
    const calls: Array<{ command: string; args: unknown }> = [];
    mockIPC((command, args) => {
      calls.push({ command, args });
      return undefined;
    });

    await backend.playerCommand({
      type: "seek",
      position: 12_000,
      intent: "user_scrub",
      surface: "home_hero",
    });

    expect(calls).toEqual([
      {
        command: "ledger_annotate",
        args: {
          annotation: {
            kind: "seek",
            intent: "user_scrub",
            surface: "home_hero",
            positionMs: 12_000,
          },
        },
      },
      {
        command: "player_command",
        args: {
          command: { type: "seek", value: { positionMs: 12_000 } },
        },
      },
    ]);
  });
});
