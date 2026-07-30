import { describe, expect, it } from "vitest";
import {
  BINARY,
  ERROR,
  EVENT,
  FrameDecoder,
  HELLO,
  PING,
  PONG,
  REQUEST,
  RESPONSE,
  WELCOME,
  encodeFrame,
} from "../../src/lib/protocol";

const textDecoder = new TextDecoder();

describe("bridge protocol v1 framing", () => {
  it("encodes payload length as u32 LE, followed by kind and UTF-8 JSON", () => {
    const frame = encodeFrame({ title: "薄明", playing: true });
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const payloadLength = view.getUint32(0, true);

    expect(frame[4]).toBe(1);
    expect(payloadLength).toBe(frame.byteLength - 5);
    expect(JSON.parse(textDecoder.decode(frame.subarray(5)))).toEqual({
      title: "薄明",
      playing: true,
    });
  });

  it.each([
    ["hello", HELLO, 0x01],
    ["welcome", WELCOME, 0x02],
    ["request", REQUEST, 0x10],
    ["response", RESPONSE, 0x11],
    ["event", EVENT, 0x12],
    ["ping", PING, 0x20],
    ["pong", PONG, 0x21],
    ["binary", BINARY, 0x30],
    ["error", ERROR, 0xff],
  ])("preserves the locked %s kind", (_label, kind, expected) => {
    const frame = encodeFrame({ command: "play" }, kind);

    expect(kind).toBe(expected);
    expect(frame[4]).toBe(expected);
  });

  it("waits for a split frame and decodes it exactly once", () => {
    const decoder = new FrameDecoder();
    const frame = encodeFrame({ type: "player.state", sequence: 42 }, 2);

    expect(decoder.push(frame.subarray(0, 3))).toEqual([]);
    expect(decoder.push(frame.subarray(3, 9))).toEqual([]);
    expect(decoder.push(frame.subarray(9))).toEqual([
      {
        kind: 2,
        payload: { type: "player.state", sequence: 42 },
      },
    ]);
  });

  it("decodes sticky frames without dropping their boundaries", () => {
    const decoder = new FrameDecoder();
    const first = encodeFrame({ type: "hello", protocol: 1 });
    const second = encodeFrame({ type: "welcome", protocol: 1 }, WELCOME);
    const combined = new Uint8Array(first.byteLength + second.byteLength);
    combined.set(first);
    combined.set(second, first.byteLength);

    expect(decoder.push(combined)).toEqual([
      { kind: 1, payload: { type: "hello", protocol: 1 } },
      { kind: WELCOME, payload: { type: "welcome", protocol: 1 } },
    ]);
  });

  it("rejects payload declarations above the 8 MiB safety limit", () => {
    const decoder = new FrameDecoder();
    const oversizedHeader = new Uint8Array(5);
    new DataView(oversizedHeader.buffer).setUint32(0, 8 * 1024 * 1024 + 1, true);
    oversizedHeader[4] = 1;

    expect(() => decoder.push(oversizedHeader)).toThrow(
      /8\s*MiB|8_?388_?608|too large|limit|exceeds/i,
    );
  });
});
