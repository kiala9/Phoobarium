import { describe, expect, it } from "vitest";
import { pinResumeContext } from "../../src/lib/resumeListModel";

describe("pinResumeContext (compat export path)", () => {
  it("moves the preferred context to the head without dropping others", () => {
    const rows = [
      { contextId: "older", trackCount: 61 },
      { contextId: "active", trackCount: 61 },
      { contextId: "third", trackCount: 12 },
    ];
    expect(pinResumeContext(rows, "active")).toEqual([
      { contextId: "active", trackCount: 61 },
      { contextId: "older", trackCount: 61 },
      { contextId: "third", trackCount: 12 },
    ]);
  });
});
