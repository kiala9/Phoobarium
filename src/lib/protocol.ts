export const HELLO = 0x01;
export const WELCOME = 0x02;
export const REQUEST = 0x10;
export const RESPONSE = 0x11;
export const EVENT = 0x12;
export const PING = 0x20;
export const PONG = 0x21;
export const BINARY = 0x30;
export const ERROR = 0xff;

export const MAX_FRAME_PAYLOAD = 8 * 1024 * 1024;

export type DecodedFrame = {
  kind: number;
  payload: unknown;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeFrame(value: unknown, kind = HELLO): Uint8Array {
  if (!Number.isInteger(kind) || kind < 0 || kind > 0xff) {
    throw new RangeError("Frame kind must be an unsigned byte");
  }
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("Frame payload must be JSON serializable");
  const payload = encoder.encode(json);
  if (payload.byteLength > MAX_FRAME_PAYLOAD) {
    throw new RangeError(`Frame payload exceeds ${MAX_FRAME_PAYLOAD} bytes`);
  }
  const frame = new Uint8Array(5 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, true);
  frame[4] = kind;
  frame.set(payload, 5);
  return frame;
}

export class FrameDecoder {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): DecodedFrame[] {
    if (!(chunk instanceof Uint8Array)) throw new TypeError("Frame chunk must be Uint8Array");
    if (chunk.byteLength > 0) {
      const next = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
      next.set(this.buffer);
      next.set(chunk, this.buffer.byteLength);
      this.buffer = next;
    }

    const frames: DecodedFrame[] = [];
    let offset = 0;
    while (this.buffer.byteLength - offset >= 5) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        this.buffer.byteLength - offset,
      );
      const length = view.getUint32(0, true);
      if (length > MAX_FRAME_PAYLOAD) {
        this.buffer = new Uint8Array(0);
        throw new RangeError(`Frame payload exceeds ${MAX_FRAME_PAYLOAD} bytes`);
      }
      const frameLength = 5 + length;
      if (this.buffer.byteLength - offset < frameLength) break;
      const kind = this.buffer[offset + 4];
      const bytes = this.buffer.subarray(offset + 5, offset + frameLength);
      const text = decoder.decode(bytes);
      frames.push({ kind, payload: JSON.parse(text) as unknown });
      offset += frameLength;
    }

    if (offset > 0) this.buffer = this.buffer.slice(offset);
    return frames;
  }
}
