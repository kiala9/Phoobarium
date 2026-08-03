import { describe, expect, it } from "vitest";
import { albumArtistLabel, parseArtistCredit } from "../../src/lib/artistCredit";

describe("artist credit parser", () => {
  it("splits the seven-contributor slash fixture without changing the raw credit", () => {
    const raw = "*菜乃/ろん/こばと/F9/nayuta/のぞむ/nameless";
    const credit = parseArtistCredit(raw);

    expect(credit.raw).toBe(raw);
    expect(credit.confidence).toBe("high");
    expect(credit.matchedRule).toBe("slash-separated-contributors");
    expect(credit.contributors.map((item) => item.displayName)).toEqual([
      "*菜乃",
      "ろん",
      "こばと",
      "F9",
      "nayuta",
      "のぞむ",
      "nameless",
    ]);
  });

  it("keeps protected slash names as a single identity", () => {
    const protectedCredit = parseArtistCredit("AC/DC");

    expect(protectedCredit.contributors).toHaveLength(1);
    expect(protectedCredit.confidence).toBe("high");
    expect(protectedCredit.matchedRule).toBe("protected-name");
  });

  it.each([
    { raw: "40mP/GUMI", expected: ["40mP", "GUMI"] },
    { raw: "Gəyxe/HJLL", expected: ["Gəyxe", "HJLL"] },
    { raw: "3R2/KIVΛ", expected: ["3R2", "KIVΛ"] },
  ])("splits two-token slash credits without requiring unrelated standalone tracks: $raw", ({ raw, expected }) => {
    const credit = parseArtistCredit(raw);

    expect(credit.raw).toBe(raw);
    expect(credit.contributors.map((item) => item.displayName)).toEqual(expected);
    expect(credit.confidence).toBe("high");
    expect(credit.matchedRule).toBe("slash-separated-contributors");
  });

  it("keeps non-slash collaboration delimiters reviewable until they have their own policy", () => {
    const credit = parseArtistCredit("A & B");

    expect(credit.contributors).toHaveLength(1);
    expect(credit.confidence).toBe("review");
    expect(credit.reviewReason).toBe("ambiguous-collaboration-delimiter");
  });

  it("labels albums with multiple contributor identities honestly", () => {
    expect(albumArtistLabel([parseArtistCredit("A"), parseArtistCredit("B")])).toBe("多位艺人");
    expect(albumArtistLabel([parseArtistCredit("A"), parseArtistCredit("A")])).toBe("A");
  });
});
