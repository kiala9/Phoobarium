import { describe, expect, it } from "vitest";
import { parseLrc } from "../../src/lib/lrc";

describe("LRC parsing", () => {
  it("extracts common metadata and applies the documented offset", () => {
    const parsed = parseLrc(`
[ti:在光抵达以前]
[ar:宇多田光]
[al:薄明]
[offset:250]
[00:01.50]第一句
`);

    expect(parsed.metadata).toEqual({
      title: "在光抵达以前",
      artist: "宇多田光",
      album: "薄明",
    });
    expect(parsed.offsetMs).toBe(250);
    expect(parsed.lines).toEqual([{ timeMs: 1_750, text: "第一句" }]);
  });

  it("expands multiple timestamps and accepts centisecond and millisecond precision", () => {
    const parsed = parseLrc(`
[00:03.25][00:07.125]重复副歌
[01:02.345]下一段
`);

    expect(parsed.lines).toEqual([
      { timeMs: 3_250, text: "重复副歌" },
      { timeMs: 7_125, text: "重复副歌" },
      { timeMs: 62_345, text: "下一段" },
    ]);
  });

  it("sorts unsorted timestamps stably and ignores un-timed text", () => {
    const parsed = parseLrc(`
This line is not synchronized.
[00:10.00]later
[00:05.00]first at five
[00:05.00]second at five
`);

    expect(parsed.lines).toEqual([
      { timeMs: 5_000, text: "first at five" },
      { timeMs: 5_000, text: "second at five" },
      { timeMs: 10_000, text: "later" },
    ]);
  });

  it("applies negative offsets and clamps playback time at zero", () => {
    const parsed = parseLrc(`
[offset:-750]
[00:00.50]clamped
[00:01.00]shifted
`);

    expect(parsed.offsetMs).toBe(-750);
    expect(parsed.lines).toEqual([
      { timeMs: 0, text: "clamped" },
      { timeMs: 250, text: "shifted" },
    ]);
  });

  it("returns an empty document for blank input", () => {
    expect(parseLrc("\r\n  \n")).toEqual({
      metadata: {},
      offsetMs: 0,
      lines: [],
    });
  });
});
