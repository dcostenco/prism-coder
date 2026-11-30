/**
 * Session-gate slice exit criteria (20.22.5): E1 memory and receipt paths, E2 cold recovery at the boundaries, E5
 * drift-dispatch generation binding, E8 handoff relay only after a saved handoff.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ receipts: new Map<string, Record<string, unknown>>(), reads: 0 }));
vi.mock("../src/storage/configStorage.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/storage/configStorage.js")>();
  return {
    ...actual,
    saveSessionContextReceipt: vi.fn(async (r: Record<string, unknown>, expiresBefore: number) => {
      for (const [k, row] of store.receipts) if ((row.lastSeen as number) < expiresBefore) store.receipts.delete(k);
      store.receipts.set(`${r.conversationHash}:${r.projectHash}`, { ...r });
    }),
    getSessionContextReceipt: vi.fn(async (c: string, p: string) => {
      store.reads += 1;
      const row = store.receipts.get(`${c}:${p}`);
      return row ? { ...row } : null;
    }),
  };
});

const relay = vi.hoisted(() => ({ push: vi.fn(async () => undefined) }));
vi.mock("../src/sync/handoffSync.js", () => ({ pushHandoffFromArgs: relay.push }));

const handoff = vi.hoisted(() => ({ impl: null as null | (() => Promise<unknown>) }));
vi.mock("../src/tools/ledgerHandlers.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/tools/ledgerHandlers.js")>();
  return {
    ...actual,
    sessionSaveHandoffHandler: vi.fn(async (...a: unknown[]) =>
      handoff.impl ? handoff.impl() : (actual.sessionSaveHandoffHandler as (...x: unknown[]) => unknown)(...a)),
  };
});

import * as session from "../src/session/sessionContext.js";
import { dispatchDriftCheck } from "../src/session/driftDispatch.js";
import { createServer } from "../src/server.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
afterEach(() => { vi.useRealTimers(); store.reads = 0; handoff.impl = null; relay.push.mockClear(); });
const clock = () => { vi.useFakeTimers({ toFake: ["Date", "performance"] }); vi.setSystemTime(Date.parse("2026-11-27T10:00:00Z")); };
const accepted = async (cid: string, project: string, mod = session) =>
  !((await mod.requireContextLoadedForProjectAt(cid, project)).gate?.blocked ?? false);

describe("E1: the active project from memory, others from their receipts", () => {
  it("active-project saves read no receipt", async () => {
    clock();
    await session.registerContextLoaded("e1-a", "alpha", "v1");
    store.reads = 0;
    for (let i = 0; i < 3; i++) expect(await accepted("e1-a", "alpha")).toBe(true);
    expect(store.reads).toBe(0);
  });

  it("a resident session kept alive past 6 h of wall time by activity is still accepted", async () => {
    clock();
    await session.registerContextLoaded("e1-b", "alpha", "v1");
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(2 * HOUR); // monotonic activity every 2 h
      session.noteInferenceForSession("e1-b", { backend: "omlx", usedCloud: false }, session.getDriftGeneration("e1-b"));
    }
    store.receipts.clear(); // no receipt to fall back on
    expect(await accepted("e1-b", "alpha")).toBe(true);
  });

  it("A at 0, B at 1 h, save A at 5 h (receipt path, B's row unchanged); B refused at 7 h + 1 ms", async () => {
    clock();
    const cid = "e1-c";
    await session.registerContextLoaded(cid, "alpha", "v1");
    vi.advanceTimersByTime(HOUR);
    await session.registerContextLoaded(cid, "beta", "v1");
    const betaRow = JSON.stringify([...store.receipts.entries()].find(([, r]) => r.project === "beta")?.[1]);
    vi.advanceTimersByTime(4 * HOUR);
    store.reads = 0;
    expect(await accepted(cid, "alpha")).toBe(true);
    expect(store.reads).toBe(1);
    expect(JSON.stringify([...store.receipts.entries()].find(([, r]) => r.project === "beta")?.[1])).toBe(betaRow);
    vi.advanceTimersByTime(2 * HOUR + 1);
    expect(await accepted(cid, "beta")).toBe(false);
  });

  it("an independent A with no intervening save is refused at 6 h + 1 ms; a peer's refresh of an expired entry's receipt is accepted", async () => {
    clock();
    await session.registerContextLoaded("e1-d", "alpha", "v1");
    vi.advanceTimersByTime(6 * HOUR + 1);
    expect(await accepted("e1-d", "alpha")).toBe(false);
    await session.registerContextLoaded("e1-e", "alpha", "v1");
    vi.advanceTimersByTime(5 * HOUR);
    vi.resetModules();
    const peer = await import("../src/session/sessionContext.js");
    expect(await accepted("e1-e", "alpha", peer)).toBe(true); // the peer's recovery refreshes the row
    vi.advanceTimersByTime(HOUR + MIN); // this process's resident session has idled out
    expect(await accepted("e1-e", "alpha")).toBe(true); // the peer-refreshed receipt authorizes it
  });
});

describe("C2: a refused save is not activity", () => {
  it("a refused save at 5 h 59 does not keep the session alive past 6 h", async () => {
    clock();
    await session.registerContextLoaded("c2-a", "alpha", "v1");
    vi.advanceTimersByTime(5 * HOUR + 59 * MIN);
    expect(await accepted("c2-a", "never-loaded")).toBe(false);
    vi.advanceTimersByTime(2 * MIN); // 6 h 01 after the load, 2 min after the refused save
    store.receipts.clear(); // only the resident session could accept now
    expect(await accepted("c2-a", "alpha")).toBe(false);
  });
});

describe("E2: cold recovery at the 6 h boundary", () => {
  it("accepted at exactly 6 h after the last refresh (which renews), refused at 6 h + 1 ms with the recovery call", async () => {
    clock();
    await session.registerContextLoaded("e2-a", "alpha", "v1");
    await session.registerContextLoaded("e2-b", "alpha", "v1");
    vi.advanceTimersByTime(6 * HOUR);
    vi.resetModules();
    const cold = await import("../src/session/sessionContext.js");
    expect(await accepted("e2-a", "alpha", cold)).toBe(true);
    vi.advanceTimersByTime(1);
    vi.resetModules();
    const cold2 = await import("../src/session/sessionContext.js");
    const refused = (await cold2.requireContextLoadedForProjectAt("e2-b", "alpha")).gate;
    expect(refused && refused.blocked && refused.error).toMatch(/Exact call: session_load_context\(\{"project":"alpha","conversation_id":"e2-b"/);
    await cold2.registerContextLoaded("e2-b", "alpha", "v1"); // the printed recovery call
    expect(await accepted("e2-b", "alpha", cold2)).toBe(true);
    expect(await accepted("e2-a", "alpha", cold2)).toBe(true); // renewed by the exact-boundary acceptance
  });

  it("two successive cold recoveries straddling the original expiry are both accepted", async () => {
    clock();
    await session.registerContextLoaded("e2-c", "alpha", "v1");
    vi.advanceTimersByTime(5 * HOUR + 59 * MIN);
    vi.resetModules();
    expect(await accepted("e2-c", "alpha", await import("../src/session/sessionContext.js"))).toBe(true);
    vi.advanceTimersByTime(2 * MIN);
    vi.resetModules();
    expect(await accepted("e2-c", "alpha", await import("../src/session/sessionContext.js"))).toBe(true);
  });
});

describe("E5: the drift dispatch binds to the session live at entry", () => {
  it("a replacement (same id and project, new generation) installed before the handler's first continuation gets no credit", async () => {
    clock();
    const cid = "e5-a";
    await session.registerContextLoaded(cid, "alpha", "v1");
    const entry = session.getDriftGeneration(cid);
    const drift = await dispatchDriftCheck({ conversation_id: cid, project: "alpha" }, async () => {
      vi.advanceTimersByTime(6 * HOUR + MIN); // the session idles out
      session.markContextLoaded(cid, "alpha", "v1"); // and is replaced
      session.noteDriftSessionStart(cid);
      return { content: [{ type: "text", text: "ok" }], driftCredit: true, driftProject: "alpha" };
    });
    expect(drift.isError ?? false).toBe(false);
    expect(drift.driftCredit).toBeUndefined();
    expect(session.getDriftGeneration(cid)).not.toBe(entry);
    expect(session.getSessionState(cid)?.driftChecks?.has("alpha") ?? false).toBe(false);
  });

  it("positive control: the same session gets the credit, and a plan refusal defers without credit", async () => {
    clock();
    const cid = "e5-b";
    await session.registerContextLoaded(cid, "alpha", "v1");
    await dispatchDriftCheck({ conversation_id: cid }, async () => ({ content: [], driftCredit: true, driftProject: "alpha" }));
    expect(session.getSessionState(cid)?.driftChecks?.has("alpha")).toBe(true);
    await dispatchDriftCheck({ conversation_id: cid }, async () => ({ content: [], isError: true, driftUnavailable: true, driftProject: "beta" }));
    expect(session.getSessionState(cid)?.driftRefusals?.has("beta")).toBe(true);
    expect(session.getSessionState(cid)?.driftChecks?.has("beta") ?? false).toBe(false);
  });
});

describe("E8: the handoff relay runs only after a saved handoff", () => {
  async function callHandoff() {
    const server = createServer();
    const client = new Client({ name: "relay-test", version: "1.0.0" }, { capabilities: {} });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    await client.connect(c);
    try {
      const r = await client.callTool({ name: "session_save_handoff", arguments: { project: "proj", conversation_id: "e8", last_summary: "did the thing" } });
      await new Promise(r2 => setTimeout(r2, 20)); // drain the fire-and-forget dispatch
      return r;
    } finally { await client.close(); }
  }

  it("a context refusal, a version-conflict error and a thrown storage error relay nothing", async () => {
    for (const impl of [
      async () => ({ content: [{ type: "text", text: "context_not_loaded: no context is registered" }], isError: true }),
      async () => ({ content: [{ type: "text", text: "version conflict" }], isError: true }),
      async () => { throw new Error("storage down"); },
    ]) {
      handoff.impl = impl;
      relay.push.mockClear();
      await callHandoff();
      expect(relay.push).not.toHaveBeenCalled();
    }
  });

  it("a successful (or merged) save schedules exactly one push with the sent fields", async () => {
    for (const text of ["✅ Handoff saved", "✅ Handoff merged"]) {
      handoff.impl = async () => ({ content: [{ type: "text", text }], isError: false });
      relay.push.mockClear();
      await callHandoff();
      expect(relay.push).toHaveBeenCalledTimes(1);
      expect(relay.push).toHaveBeenCalledWith(expect.objectContaining({ project: "proj", last_summary: "did the thing" }));
    }
  });
});
