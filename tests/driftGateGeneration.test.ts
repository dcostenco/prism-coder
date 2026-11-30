/**
 * The ledger/handoff gate and receipt recovery under concurrency (20.22.5 session-gate slice). The receipt store is a
 * fake whose read is frozen at call time and can be held, so a load can happen while a gate reads, and whose write
 * can be held. Bookkeeping binds to the session live at a caller's entry (captured synchronously) or to the session
 * the gate itself created; the gate returns only the latter.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const store = vi.hoisted(() => ({
  hold: null as null | Promise<void>,
  holdRead: null as null | Promise<void>,
  failRead: false,
  receipts: new Map<string, Record<string, unknown>>(),
  reads: 0,
}));
vi.mock("../src/storage/configStorage.js", () => ({
  getSetting: vi.fn(() => Promise.resolve("")),
  getSettingSync: vi.fn(() => ""),
  saveSessionContextReceipt: vi.fn(async (r: Record<string, unknown>) => {
    if (store.hold) await store.hold;
    store.receipts.set(`${r.conversationHash}:${r.projectHash}`, { ...r });
  }),
  getSessionContextReceipt: vi.fn(async (c: string, p: string) => {
    store.reads += 1;
    // The row (or miss) is frozen when the read starts, before any hold is released.
    const row = store.receipts.get(`${c}:${p}`);
    const frozen = row ? { ...row } : null;
    if (store.holdRead) await store.holdRead;
    if (store.failRead) throw new Error("config store unreadable");
    return frozen;
  }),
}));

import { createHash } from "node:crypto";
import { BOUNDARIES_VERSION } from "../src/boundaries/boundaries.js";
import * as session from "../src/session/sessionContext.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
afterEach(() => { vi.useRealTimers(); store.hold = null; store.holdRead = null; store.failRead = false; store.reads = 0; });
const clock = () => { vi.useFakeTimers({ toFake: ["Date", "performance"] }); vi.setSystemTime(Date.parse("2026-11-27T10:00:00Z")); };
const rowFor = (cid: string, project: string): Row | undefined => {
  const h = (k: string, v: string) => createHash("sha256").update(`prism-session-${k}\0${v}`).digest("hex");
  return store.receipts.get(`${h("conversation", cid)}:${h("project", project)}`);
};
const holdRead = () => { let release!: () => void; store.holdRead = new Promise<void>(r => { release = r; }); return () => { store.holdRead = null; release(); }; };
const snapshot = (cid: string) => {
  const s = session.getSessionState(cid);
  return s && { project: s.project, generation: s.generation, lastActive: s.lastActive, lastSeen: s.lastSeen, driftStart: s.driftStart, boundariesVersion: s.boundariesVersion };
};

describe("bookkeeping binds to the session live at entry, or the one the gate created", () => {
  it("a memory-path acceptance creates nothing; an entry generation captured before the session idled out never reaches its replacement", async () => {
    clock();
    const cid = "conv-gate-gen-01";
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.advanceTimersByTime(61 * MIN);
    const entry = session.getDriftGeneration(cid); // what a save captures synchronously at entry
    let release!: () => void;
    store.hold = new Promise<void>(r => { release = r; });
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    vi.advanceTimersByTime(6 * HOUR + 2 * MIN); // the session idles out while the gate is writing
    session.markContextLoaded(cid, "alpha", "v1"); // a replacement session
    session.noteDriftSessionStart(cid);
    release();
    const { gate, createdGeneration } = await pending;
    expect(gate?.blocked ?? false).toBe(false);
    expect(createdGeneration).toBeUndefined();
    const replacement = session.getDriftGeneration(cid);
    expect(replacement).not.toBe(entry);
    session.noteLedgerCheckpoint(cid, "alpha", entry);
    expect(session.getSessionState(cid)?.ledgerLastCheckpoint).toBeUndefined();
    session.noteLedgerCheckpoint(cid, "alpha", replacement); // positive control
    expect(session.getSessionState(cid)?.ledgerLastCheckpoint).toBeDefined();
  });

  it("inference telemetry for a session that ended goes nowhere, not to the replacement", async () => {
    clock();
    const cid = "conv-infer-gen-01";
    await session.registerContextLoaded(cid, "beta", "v1");
    const started = session.getDriftGeneration(cid); // when the inference starts
    vi.advanceTimersByTime(6 * HOUR + MIN);
    session.markContextLoaded(cid, "beta", "v1"); // replaced before the inference finishes
    session.noteInferenceForSession(cid, { backend: "omlx", usedCloud: false }, started);
    expect(session.getSessionState(cid)?.inferenceCalls).toBe(0);
    session.noteInferenceForSession(cid, { backend: "omlx", usedCloud: false }, session.getDriftGeneration(cid));
    expect(session.getSessionState(cid)?.inferenceCalls).toBe(1);
  });

  it("reading the entry generation does not end an idle session: the gate still reports the expiry", async () => {
    clock();
    const cid = "conv-expiry-reason-01";
    await session.registerContextLoaded(cid, "omega", "v1");
    store.receipts.clear(); // the row was pruned
    vi.advanceTimersByTime(6 * HOUR + MIN);
    expect(session.getDriftGeneration(cid)).toBeUndefined();
    expect(session.getSessionState(cid)).not.toBeNull(); // not consumed
    const { gate } = await session.requireContextLoadedForProjectAt(cid, "omega");
    expect(gate && gate.blocked && gate.error).toMatch(/^context_not_loaded: session expired \(6 h TTL\)/);
  });
});

describe("receipt acceptance and the active project", () => {
  it("accepts an omitted conversation id for legacy callers and refuses an empty id before storage access", async () => {
    const count = store.receipts.size;
    expect((await session.requireContextLoadedForProjectAt(undefined, "alpha")).gate).toBeNull();
    expect((await session.requireContextLoadedForProjectAt("", "alpha")).gate?.blocked).toBe(true);
    expect(store.reads).toBe(0);
    expect(store.receipts.size).toBe(count);
  });

  it("nothing changed during the read: the save's project becomes active, carrying the receipt's version and start; the hour is not moved", async () => {
    clock();
    const cid = "conv-switch-01";
    await session.registerContextLoaded(cid, "alpha", "v-alpha");
    const alphaStart = rowFor(cid, "alpha")?.loadedAt;
    vi.advanceTimersByTime(10 * MIN);
    await session.registerContextLoaded(cid, "beta", "v-beta"); // beta active
    const hour = session.getSessionState(cid)?.driftStart;
    vi.advanceTimersByTime(5 * MIN);
    const { gate } = await session.requireContextLoadedForProjectAt(cid, "alpha");
    expect(gate?.blocked ?? false).toBe(false);
    const s = session.getSessionState(cid)!;
    expect(s.project).toBe("alpha");
    expect(s.boundariesVersion).toBe("v-alpha");
    expect(s.driftStart).toBe(hour);
    vi.advanceTimersByTime(MIN);
    await session.requireContextLoadedForProjectAt(cid, "alpha"); // now a memory-path save
    expect(rowFor(cid, "alpha")?.loadedAt).toBe(alphaStart); // beta's start never written into alpha's row
    expect(rowFor(cid, "alpha")?.boundariesVersion).toBe("v-alpha");
  });

  it("switches to the saved project after a same-project reload during the receipt read", async () => {
    clock();
    const cid = "conv-same-project-reload";
    await session.registerContextLoaded(cid, "alpha", "v-alpha");
    await session.registerContextLoaded(cid, "beta", "v-beta");
    const generation = session.getSessionState(cid)?.generation;
    const hour = session.getSessionState(cid)?.driftStart;
    const release = holdRead();
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    try {
      await session.registerContextLoaded(cid, "beta", "v-beta-reloaded");
    } finally {
      release();
    }
    expect((await pending).gate?.blocked ?? false).toBe(false);
    expect(session.getSessionState(cid)).toMatchObject({ project: "alpha", generation, driftStart: hour });
  });

  it("a receipt-path acceptance advises from the receipt's boundaries version", async () => {
    clock();
    const cid = "conv-advisory-01";
    await session.registerContextLoaded(cid, "alpha", "v-old");
    await session.registerContextLoaded(cid, "beta", BOUNDARIES_VERSION); // the session's version is current
    const { gate } = await session.requireContextLoadedForProjectAt(cid, "alpha");
    expect(gate && !gate.blocked && gate.warning).toContain("session loaded vv-old");
  });

  it("E3: B active, A only on disk, C loaded during the read → the save is accepted and C is untouched", async () => {
    clock();
    const cid = "conv-race-e3";
    await session.registerContextLoaded(cid, "alpha", "v1"); // writes alpha's row
    await session.registerContextLoaded(cid, "beta", "v1"); // beta active
    const release = holdRead();
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    await session.registerContextLoaded(cid, "gamma", "v1"); // during the read
    vi.advanceTimersByTime(3 * MIN);
    const c = snapshot(cid);
    const entry = session.getDriftGeneration(cid); // the session predates the save
    release();
    const { gate } = await pending;
    expect(gate?.blocked ?? false).toBe(false);
    expect(snapshot(cid)).toEqual(c);
    expect(c?.project).toBe("gamma");
    session.noteLedgerCheckpoint(cid, "alpha", entry); // alpha is not the active project: no checkpoint, no touch
    expect(session.getSessionState(cid)?.ledgerLastCheckpoint).toBeUndefined();
    expect(snapshot(cid)).toEqual(c);
  });

  it("a race-path acceptance advises from the receipt's version, not the session's", async () => {
    clock();
    const cid = "conv-race-advisory";
    await session.registerContextLoaded(cid, "alpha", "v-old");
    await session.registerContextLoaded(cid, "beta", BOUNDARIES_VERSION);
    const release = holdRead();
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    await session.registerContextLoaded(cid, "gamma", BOUNDARIES_VERSION); // the session's version stays current
    release();
    const { gate } = await pending;
    expect(gate && !gate.blocked && gate.warning).toContain("session loaded vv-old");
  });

  it("E3: a frozen miss with C active is refused", async () => {
    clock();
    const cid = "conv-race-e3-miss";
    await session.registerContextLoaded(cid, "beta", "v1");
    const release = holdRead();
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    await session.registerContextLoaded(cid, "gamma", "v1");
    release();
    const { gate } = await pending;
    expect(gate?.blocked).toBe(true);
  });

  it("C10: A became active during the read → accepted from memory with that context's version", async () => {
    clock();
    const cid = "conv-race-c10";
    await session.registerContextLoaded(cid, "alpha", "v-row"); // the row the read freezes
    await session.registerContextLoaded(cid, "beta", "v1");
    const release = holdRead();
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    store.holdRead = null;
    await session.registerContextLoaded(cid, "alpha", "v-fresh"); // explicit load of A during the read
    release();
    const { gate } = await pending;
    expect(gate?.blocked ?? false).toBe(false);
    expect(rowFor(cid, "alpha")?.boundariesVersion).toBe("v-fresh"); // removing the recheck would write v-row
  });

  it("C10 does not apply when A was loaded and then C during the read", async () => {
    clock();
    const cid = "conv-race-c10-then-c";
    await session.registerContextLoaded(cid, "alpha", "v-row");
    await session.registerContextLoaded(cid, "beta", "v1");
    const release = holdRead();
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    await session.registerContextLoaded(cid, "alpha", "v-fresh");
    await session.registerContextLoaded(cid, "gamma", "v1");
    release();
    const { gate } = await pending;
    expect(gate?.blocked ?? false).toBe(false); // receipt rules: the frozen row is valid
    expect(session.getSessionState(cid)?.project).toBe("gamma");
  });

  it("a failed read refuses even though A is now active", async () => {
    clock();
    const cid = "conv-race-readfail";
    await session.registerContextLoaded(cid, "alpha", "v1");
    await session.registerContextLoaded(cid, "beta", "v1");
    const release = holdRead();
    store.failRead = true;
    const pending = session.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    await session.registerContextLoaded(cid, "alpha", "v1");
    release();
    const { gate } = await pending;
    expect(gate?.blocked).toBe(true);
  });

  it("E4: no session at entry, C loaded during the read → accepted for A; C stays active and unchanged; no checkpoint on C", async () => {
    clock();
    const cid = "conv-race-e4";
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.resetModules();
    const fresh = await import("../src/session/sessionContext.js"); // a process with no session for it yet
    const entry = fresh.getDriftGeneration(cid);
    expect(entry).toBeUndefined();
    const release = holdRead();
    const pending = fresh.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    store.holdRead = null;
    await fresh.registerContextLoaded(cid, "gamma", "v1");
    vi.advanceTimersByTime(2 * MIN);
    const s = fresh.getSessionState(cid)!;
    const c = { project: s.project, generation: s.generation, lastActive: s.lastActive, driftStart: s.driftStart };
    release();
    const { gate, createdGeneration } = await pending;
    expect(gate?.blocked ?? false).toBe(false);
    expect(createdGeneration).toBeUndefined();
    const after = fresh.getSessionState(cid)!;
    expect({ project: after.project, generation: after.generation, lastActive: after.lastActive, driftStart: after.driftStart }).toEqual(c);
    fresh.noteLedgerCheckpoint(cid, "alpha", entry ?? createdGeneration);
    expect(fresh.getSessionState(cid)?.ledgerLastCheckpoint).toBeUndefined();
  });

  it("E4: a cold save while another call loads A during the read → accepted; the other call's session gets no checkpoint from it", async () => {
    clock();
    const cid = "conv-race-e4-a";
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.resetModules();
    const fresh = await import("../src/session/sessionContext.js");
    const entry = fresh.getDriftGeneration(cid);
    const release = holdRead();
    const pending = fresh.requireContextLoadedForProjectAt(cid, "alpha");
    await Promise.resolve();
    store.holdRead = null;
    await fresh.registerContextLoaded(cid, "alpha", "v1"); // the other call
    release();
    const { gate, createdGeneration } = await pending;
    expect(gate?.blocked ?? false).toBe(false);
    fresh.noteLedgerCheckpoint(cid, "alpha", entry ?? createdGeneration);
    expect(fresh.getSessionState(cid)?.ledgerLastCheckpoint).toBeUndefined();
  });

  it("a cold recovery creates the session, which then takes the ledger checkpoint", async () => {
    clock();
    const cid = "conv-cold-checkpoint";
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.resetModules();
    const fresh = await import("../src/session/sessionContext.js");
    const entry = fresh.getDriftGeneration(cid);
    const { gate, createdGeneration } = await fresh.requireContextLoadedForProjectAt(cid, "alpha");
    expect(gate?.blocked ?? false).toBe(false);
    expect(createdGeneration).toBeDefined();
    fresh.noteLedgerCheckpoint(cid, "alpha", entry ?? createdGeneration);
    expect(fresh.getSessionState(cid)?.ledgerLastCheckpoint).toBeDefined();
  });

  it("an idle-expired session at entry with a wall-fresh receipt: the gate's new session takes the checkpoint", async () => {
    clock();
    const cid = "conv-idle-fresh-receipt";
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.advanceTimersByTime(6 * HOUR + MIN);
    vi.setSystemTime(Date.now() - 2 * HOUR); // the wall clock stepped back: the receipt is wall-fresh
    const entry = session.getDriftGeneration(cid);
    expect(entry).toBeUndefined();
    const { gate, createdGeneration } = await session.requireContextLoadedForProjectAt(cid, "alpha");
    expect(gate?.blocked ?? false).toBe(false);
    session.noteLedgerCheckpoint(cid, "alpha", entry ?? createdGeneration);
    expect(session.getSessionState(cid)?.ledgerLastCheckpoint).toBeDefined();
  });
});

describe("concurrent saves", () => {
  it("a memory-path save whose write overlaps a receipt switch leaves the switched project's start and version alone", async () => {
    clock();
    const cid = "conv-overlap-01";
    await session.registerContextLoaded(cid, "alpha", "v-alpha");
    const alphaStart = rowFor(cid, "alpha")?.loadedAt;
    vi.advanceTimersByTime(120 * MIN);
    await session.registerContextLoaded(cid, "beta", BOUNDARIES_VERSION); // beta active
    let release!: () => void;
    store.hold = new Promise<void>(r => { release = r; });
    const saveBeta = session.requireContextLoadedForProjectAt(cid, "beta"); // memory path, its write held
    await Promise.resolve();
    const saveAlpha = session.requireContextLoadedForProjectAt(cid, "alpha"); // receipt path: switches to alpha
    await vi.waitFor(() => expect(session.getSessionState(cid)?.project).toBe("alpha"));
    store.hold = null;
    release();
    const [b, a] = await Promise.all([saveBeta, saveAlpha]);
    expect(b.gate?.blocked ?? false).toBe(false);
    expect(b.gate).toBeNull(); // beta's advisory is beta's (current version), decided before the write
    expect(a.gate && !a.gate.blocked && a.gate.warning).toContain("vv-alpha");
    expect(session.getSessionState(cid)?.boundariesVersion).toBe("v-alpha");
    await session.requireContextLoadedForProjectAt(cid, "alpha"); // a memory-path save of alpha now
    expect(rowFor(cid, "alpha")?.loadedAt).toBe(alphaStart);
  });
});

describe("receipt times", () => {
  it("recovery clamps a future-dated start once and later saves keep it", async () => {
    clock();
    const cid = "conv-clamp-01";
    const T = Date.now();
    vi.setSystemTime(T + 30_000);
    await session.registerContextLoaded(cid, "alpha", "v1"); // a peer wrote (T+30 s, T+30 s)
    vi.resetModules();
    const fresh = await import("../src/session/sessionContext.js");
    vi.setSystemTime(T);
    expect((await fresh.requireContextLoadedForProjectAt(cid, "alpha")).gate?.blocked ?? false).toBe(false);
    expect(rowFor(cid, "alpha")).toMatchObject({ loadedAt: T, lastSeen: T });
    vi.setSystemTime(T + 31_000);
    await fresh.requireContextLoadedForProjectAt(cid, "alpha");
    expect(rowFor(cid, "alpha")?.loadedAt).toBe(T);
  });

  it("receipt validity: 60 s ahead accepted, 60.001 s refused; loadedAt <= 0 or > lastSeen refused", async () => {
    clock();
    const T = Date.now();
    const put = (cid: string, loadedAt: number, lastSeen: number) => {
      const h = (k: string, v: string) => createHash("sha256").update(`prism-session-${k}\0${v}`).digest("hex");
      store.receipts.set(`${h("conversation", cid)}:${h("project", "alpha")}`, {
        conversationHash: h("conversation", cid), projectHash: h("project", "alpha"), project: "alpha",
        boundariesVersion: "v1", loadedAt, lastSeen,
      });
    };
    put("v-60", T + 60_000, T + 60_000);
    put("v-60001", T + 60_001, T + 60_001);
    put("v-zero", 0, T);
    put("v-inverted", T, T - 1);
    vi.resetModules();
    const cold = await import("../src/session/sessionContext.js");
    const ok = async (cid: string) => !((await cold.requireContextLoadedForProjectAt(cid, "alpha")).gate?.blocked ?? false);
    expect(await ok("v-60")).toBe(true);
    expect(await ok("v-60001")).toBe(false);
    expect(await ok("v-zero")).toBe(false);
    expect(await ok("v-inverted")).toBe(false);
  });

  it("keeps the resident origin and saved receipt equal when the wall clock steps during an active save", async () => {
    clock();
    const cid = "conv-clamp-during-save";
    const start = Date.now();
    await session.registerContextLoaded(cid, "alpha", "v1");

    // The old path samples activity, the resident origin, and the receipt separately.
    const now = vi.spyOn(Date, "now")
      .mockReturnValueOnce(start)
      .mockReturnValueOnce(start)
      .mockReturnValue(start - 2 * MIN);
    try {
      const { gate } = await session.requireContextLoadedForProjectAt(cid, "alpha");
      expect(gate?.blocked ?? false).toBe(false);
    } finally {
      now.mockRestore();
    }

    expect(rowFor(cid, "alpha")?.loadedAt).toBe(session.getSessionState(cid)?.originWall);
  });

  it("a memory-path save after a backward clock step clamps the start and keeps it until an explicit load", async () => {
    clock();
    const cid = "conv-clamp-02";
    const T = Date.now();
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.setSystemTime(T - 120_000);
    await session.requireContextLoadedForProjectAt(cid, "alpha");
    expect(rowFor(cid, "alpha")).toMatchObject({ loadedAt: T - 120_000, lastSeen: T - 120_000 });
    vi.resetModules();
    const cold = await import("../src/session/sessionContext.js");
    expect((await cold.requireContextLoadedForProjectAt(cid, "alpha")).gate?.blocked ?? false).toBe(false);
    vi.setSystemTime(T + 60_000);
    await session.requireContextLoadedForProjectAt(cid, "alpha"); // the original resident's next save
    expect(rowFor(cid, "alpha")?.loadedAt).toBe(T - 120_000);
  });

  it("cold recovery persists the time used to validate the receipt even if the clock steps before the write", async () => {
    clock();
    const cid = "conv-clamp-during-recovery";
    const start = Date.now();
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.resetModules();
    const cold = await import("../src/session/sessionContext.js");

    const recoveryTime = start + MIN;
    const now = vi.spyOn(Date, "now")
      .mockReturnValueOnce(recoveryTime)
      .mockReturnValue(start - 2 * MIN);
    try {
      const { gate } = await cold.requireContextLoadedForProjectAt(cid, "alpha");
      expect(gate?.blocked ?? false).toBe(false);
    } finally {
      now.mockRestore();
    }

    expect(cold.getSessionState(cid)?.originWall).toBe(start);
    expect(rowFor(cid, "alpha")).toMatchObject({ loadedAt: start, lastSeen: recoveryTime });
  });

  it("records the explicit load's origin and writes that same timestamp if wall time steps before persistence", async () => {
    clock();
    const cid = "conv-clamp-during-load";
    const start = Date.now();
    const now = vi.spyOn(Date, "now")
      .mockReturnValueOnce(start)
      .mockReturnValueOnce(start)
      .mockReturnValue(start - 2 * MIN);
    try {
      await session.registerContextLoaded(cid, "alpha", "v1");
    } finally {
      now.mockRestore();
    }

    expect(session.getSessionState(cid)?.originWall).toBe(start);
    expect(rowFor(cid, "alpha")).toMatchObject({ loadedAt: start, lastSeen: start });
  });
});
