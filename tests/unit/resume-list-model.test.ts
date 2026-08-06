import { describe, expect, it } from "vitest";
import {
  canSettleSwitch,
  capResumeRows,
  executableQueueKey,
  listHasPlaybackIdentity,
  mruActivate,
  mruColdFill,
  mruInsert,
  patchResumeRowsFromSnapshot,
  pinResumeContext,
  sameExecutableQueue,
  shouldDeferEstablish,
} from "../../src/lib/resumeListModel";

const explicit = (ids: string[]) => ({ type: "explicit" as const, trackIds: ids });

const row = (contextId: string, extra: Record<string, unknown> = {}) => ({
  contextId,
  ...extra,
});

describe("pinResumeContext", () => {
  it("returns null when the preferred context is missing", () => {
    expect(pinResumeContext([row("a"), row("b")], "missing")).toBeNull();
  });

  it("keeps the list when the preferred context is already first", () => {
    const rows = [row("active"), row("older")];
    expect(pinResumeContext(rows, "active")).toBe(rows);
  });

  it("moves the preferred context to the head without dropping others", () => {
    const rows = [row("older", { n: 61 }), row("active", { n: 61 }), row("third", { n: 12 })];
    expect(pinResumeContext(rows, "active")).toEqual([
      row("active", { n: 61 }),
      row("older", { n: 61 }),
      row("third", { n: 12 }),
    ]);
  });
});

describe("executableQueueKey / sameExecutableQueue", () => {
  it("fingerprints multi-track explicit sources", () => {
    const key = executableQueueKey(row("a", { source: explicit(["t1", "t2", "t3"]) }));
    expect(key).toBe("t1\u001ft2\u001ft3");
  });

  it("treats two context ids with the same track list as the same queue", () => {
    const left = row("id-a", { source: explicit(["t1", "t2"]) });
    const right = row("id-b", { source: explicit(["t1", "t2"]) });
    expect(sameExecutableQueue(left, right)).toBe(true);
  });

  it("does not merge distinct track sequences", () => {
    const left = row("id-a", { source: explicit(["t1", "t2"]) });
    const right = row("id-b", { source: explicit(["t1", "t3"]) });
    expect(sameExecutableQueue(left, right)).toBe(false);
  });
});

describe("mruActivate", () => {
  it("moves the target to the front and keeps every other relative order", () => {
    const rows = ["a", "b", "c", "d", "e"].map((id) => row(id));
    expect(mruActivate(rows, "c")!.map((item) => item.contextId)).toEqual([
      "c", "a", "b", "d", "e",
    ]);
  });

  it("is a no-op when the target is already the head", () => {
    const rows = [row("a"), row("b")];
    expect(mruActivate(rows, "a")).toBe(rows);
  });

  it("returns null for an unknown id instead of fabricating a row", () => {
    expect(mruActivate([row("a")], "missing")).toBeNull();
  });

  it("keeps relative order of non-activated rows across rapid switching", () => {
    // 乱切 10 次：仅 MRU 置顶变化，其余相对序稳定。
    let rows = ["a", "b", "c", "d", "e"].map((id) => row(id));
    const sequence = ["c", "e", "b", "a", "d", "c", "e", "b", "d", "a"];
    for (const id of sequence) {
      const before = rows.map((item) => item.contextId);
      rows = mruActivate(rows, id)!;
      const ids = rows.map((item) => item.contextId);
      expect(ids[0]).toBe(id);
      expect(ids).toHaveLength(5);
      expect(ids.slice(1)).toEqual(before.filter((entry) => entry !== id));
    }
    expect(rows.map((item) => item.contextId)).toEqual(["a", "d", "b", "e", "c"]);
  });

  it("switching from B to A leaves B as the second row, never the bottom", () => {
    // 从 B 切到 A：B 固定为第 2，不垫底。
    let rows = ["b", "c", "d", "a", "e"].map((id) => row(id));
    rows = mruActivate(rows, "a")!;
    expect(rows.map((item) => item.contextId).slice(0, 2)).toEqual(["a", "b"]);
  });
});

describe("mruInsert", () => {
  it("inserts the new row as the head", () => {
    const rows = [row("a"), row("b")];
    expect(mruInsert(rows, row("n")).map((item) => item.contextId)).toEqual(["n", "a", "b"]);
  });

  it("hard-caps at five by evicting the oldest tail row", () => {
    // 永远 ≤5；第 6 个挤出最旧。
    const rows = ["a", "b", "c", "d", "e"].map((id) => row(id));
    const next = mruInsert(rows, row("f"));
    expect(next.map((item) => item.contextId)).toEqual(["f", "a", "b", "c", "d"]);
    expect(next).toHaveLength(5);
  });

  it("replaces an existing same-id entry instead of duplicating it", () => {
    const rows = [row("a", { n: 1 }), row("b")];
    expect(mruInsert(rows, row("a", { n: 2 })).map((item) => item.contextId)).toEqual(["a", "b"]);
  });
});

describe("patchResumeRowsFromSnapshot", () => {
  it("never reorders, even when the backend returns reverse updated_at order", () => {
    // progress / history-changed 只原地更新，禁止重排。
    const local = [
      row("a", { source: explicit(["a1", "a2"]) }),
      row("b", { source: explicit(["b1", "b2"]) }),
      row("c", { source: explicit(["c1", "c2"]) }),
    ];
    const backend = [
      row("c", { source: explicit(["c1", "c2"]), updatedAt: "2026-08-06T03:00:00Z" }),
      row("b", { source: explicit(["b1", "b2"]), updatedAt: "2026-08-06T02:00:00Z" }),
      row("a", { source: explicit(["a1", "a2"]), updatedAt: "2026-08-06T01:00:00Z" }),
    ];
    expect(patchResumeRowsFromSnapshot(local, backend).map((item) => item.contextId)).toEqual([
      "a", "b", "c",
    ]);
  });

  it("never deletes rows missing from a partial snapshot", () => {
    // 播 A 时 B 不无故消失；不靠暂停恢复。
    const local = [
      row("achillea", { source: explicit(["a1", "a2"]) }),
      row("origin", { source: explicit(["o1", "o2"]) }),
      row("love", { source: explicit(["l1", "l2"]) }),
    ];
    const backend = [
      row("achillea", { source: explicit(["a1", "a2"]) }),
      row("origin", { source: explicit(["o1", "o2"]) }),
      // love omitted from this tick
    ];
    expect(patchResumeRowsFromSnapshot(local, backend).map((item) => item.contextId)).toEqual([
      "achillea", "origin", "love",
    ]);
  });

  it("never appends unknown backend ids as new rows", () => {
    const local = [row("a", { source: explicit(["a1", "a2"]) })];
    const backend = [
      row("a", { source: explicit(["a1", "a2"]) }),
      row("stranger", { source: explicit(["s1", "s2"]) }),
    ];
    expect(patchResumeRowsFromSnapshot(local, backend).map((item) => item.contextId)).toEqual(["a"]);
  });

  it("patches fields in place and clears provisional via the backend row", () => {
    const local = [
      row("a", { title: "old", provisional: true, source: explicit(["a1", "a2"]) }),
      row("b", { title: "stay" }),
    ];
    const backend = [row("a", { title: "new", source: explicit(["a1", "a2"]) })];
    const next = patchResumeRowsFromSnapshot(local, backend);
    expect(next[0]).toMatchObject({ contextId: "a", title: "new" });
    expect(next[0]).not.toHaveProperty("provisional");
    expect(next[1]).toMatchObject({ contextId: "b", title: "stay" });
  });

  it("swaps a twin backend id into the same slot instead of appending", () => {
    // 无双胞胎「同 without you · 61」：新 id 原地替换旧 id。
    const tracks = Array.from({ length: 61 }, (_, index) => `t${index}`);
    const local = [
      row("ghost-old-id", { title: "上次播放队列", source: explicit(tracks) }),
      row("kirara", { source: explicit(["k1", "k2"]) }),
    ];
    const backend = [
      row("live-new-id", { title: "上次播放队列", source: explicit(tracks) }),
      row("kirara", { source: explicit(["k1", "k2"]) }),
    ];
    const next = patchResumeRowsFromSnapshot(local, backend);
    expect(next.map((item) => item.contextId)).toEqual(["live-new-id", "kirara"]);
    expect(next).toHaveLength(2);
  });
});

describe("mruColdFill", () => {
  it("fills an empty stack from backend order, capped at five", () => {
    const backend = ["a", "b", "c", "d", "e", "f"].map((id) =>
      row(id, { source: explicit([`x${id}`, `y${id}`]) }));
    expect(mruColdFill([], backend).map((item) => item.contextId)).toEqual([
      "a", "b", "c", "d", "e",
    ]);
  });

  it("keeps a provisional head and appends unseen backend ids below it", () => {
    // 冷启动竞争：开播的 provisional 行先占位，首个 snapshot 不得把它顶掉。
    const local = [row("new", { provisional: true, source: explicit(["n1", "n2"]) })];
    const backend = ["a", "b", "c", "d", "e"].map((id) =>
      row(id, { source: explicit([`x${id}`, `y${id}`]) }));
    const next = mruColdFill(local, backend);
    expect(next.map((item) => item.contextId)).toEqual(["new", "a", "b", "c", "d"]);
    expect(next[0]).toMatchObject({ provisional: true });
  });

  it("confirms the provisional head when the backend snapshot contains its id", () => {
    const local = [row("new", { provisional: true, title: "local", source: explicit(["n1", "n2"]) })];
    const backend = [
      row("new", { title: "backend", source: explicit(["n1", "n2"]) }),
      row("a", { source: explicit(["a1", "a2"]) }),
    ];
    const next = mruColdFill(local, backend);
    expect(next.map((item) => item.contextId)).toEqual(["new", "a"]);
    expect(next[0]).toMatchObject({ title: "backend" });
    expect(next[0]).not.toHaveProperty("provisional");
  });
});

describe("capResumeRows", () => {
  it("drops the tail beyond the limit", () => {
    expect(capResumeRows([
      row("1"), row("2"), row("3"), row("4"), row("5"), row("6"),
    ], 5).map((item) => item.contextId)).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("never drops a protected id when capping", () => {
    expect(capResumeRows([
      row("1"), row("2"), row("3"), row("4"), row("5"), row("active"),
    ], 5, "active").map((item) => item.contextId)).toEqual([
      "active", "1", "2", "3", "4",
    ]);
  });
});

describe("canSettleSwitch", () => {
  const base = {
    phase: "switching" as const,
    pending: {
      targetId: "t",
      trackId: "song",
      outgoingId: "o",
      confirmationRevision: 1,
      historyCommitted: true,
    },
    rows: [row("t"), row("o")],
    resumeConfirmationRevision: 2,
    activeResumeContextId: "t",
    currentTrackId: "song",
    playing: true,
    queueTrackIds: ["song", "next"],
  };

  it("settles only when history, player, and queue all match the target", () => {
    expect(canSettleSwitch(base)).toBe(true);
  });

  it("blocks settle when the local queue still lacks the target track", () => {
    expect(canSettleSwitch({ ...base, queueTrackIds: ["other"] })).toBe(false);
  });

  it("blocks settle before history is committed", () => {
    expect(canSettleSwitch({
      ...base,
      pending: { ...base.pending, historyCommitted: false },
    })).toBe(false);
  });

  it("settles establishing only after backend-backed non-provisional head", () => {
    expect(canSettleSwitch({
      ...base,
      phase: "establishing",
      resumeConfirmationRevision: 1,
      rows: [{ contextId: "t", provisional: true }],
      pending: {
        ...base.pending,
        confirmationRevision: 1,
        historyCommitted: true,
        provisional: true,
      },
    })).toBe(false);

    expect(canSettleSwitch({
      ...base,
      phase: "establishing",
      resumeConfirmationRevision: 1,
      rows: [{ contextId: "t", provisional: false }],
      pending: {
        ...base.pending,
        confirmationRevision: 1,
        historyCommitted: true,
        provisional: false,
      },
    })).toBe(true);
  });

  it("does not settle establishing when history was never backend-committed", () => {
    expect(canSettleSwitch({
      ...base,
      phase: "establishing",
      rows: [{ contextId: "t", provisional: false }],
      pending: {
        ...base.pending,
        historyCommitted: false,
      },
    })).toBe(false);
  });
});

describe("listHasPlaybackIdentity", () => {
  it("detects an existing context id", () => {
    expect(listHasPlaybackIdentity([row("a"), row("b")], "b")).toBe(true);
    expect(listHasPlaybackIdentity([row("a")], "missing")).toBe(false);
  });

  it("detects the same multi-track executable queue under another id", () => {
    const tracks = ["t1", "t2", "t3"];
    const rows = [row("old", { source: explicit(tracks) })];
    expect(listHasPlaybackIdentity(rows, "new", explicit(tracks))).toBe(true);
  });
});

describe("shouldDeferEstablish", () => {
  it("defers when an explicit source cannot contain the stale current track", () => {
    // playSource without startTrack keeps the outgoing track until the next
    // snapshot; a provisional built then would borrow the wrong queue's data.
    expect(shouldDeferEstablish(explicit(["n1", "n2"]), "old-track")).toBe(true);
  });

  it("proceeds when the track belongs to the new explicit source", () => {
    expect(shouldDeferEstablish(explicit(["n1", "n2"]), "n1")).toBe(false);
  });

  it("never defers non-explicit sources (membership not verifiable client-side)", () => {
    expect(shouldDeferEstablish({ type: "playlist", playlistId: "p1" } as never, "anything")).toBe(false);
    expect(shouldDeferEstablish(null, "anything")).toBe(false);
  });
});
