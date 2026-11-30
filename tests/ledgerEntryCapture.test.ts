/**
 * session_save_ledger binds its ledger checkpoint to the session live at entry (captured synchronously, before any
 * await): a replacement installed before the handler's first continuation gets no checkpoint; a cold save checkpoints
 * the session its own gate created. Real session module, stubbed storage.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ receipts: new Map<string, Record<string, unknown>>() }));
vi.mock("../src/storage/configStorage.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/storage/configStorage.js")>();
  return {
    ...actual,
    saveSessionContextReceipt: vi.fn(async (r: Record<string, unknown>) => { store.receipts.set(`${r.conversationHash}:${r.projectHash}`, { ...r }); }),
    getSessionContextReceipt: vi.fn(async (c: string, p: string) => store.receipts.get(`${c}:${p}`) ?? null),
  };
});
vi.mock("../src/storage/index.js", async () => {
  const { vi: v } = await import("vitest");
  const storage = {
    saveLedger: v.fn(async () => [{ id: "entry-1" }]),
    patchLedger: v.fn(async () => undefined),
    getHealthStats: v.fn(async () => ({})),
    decayImportance: v.fn(async () => undefined),
    supportsLedgerCompaction: false,
  };
  return { getStorage: v.fn(async () => storage) };
});

import { sessionSaveLedgerHandler } from "../src/tools/ledgerHandlers.js";
import * as session from "../src/session/sessionContext.js";

afterEach(() => { vi.useRealTimers(); });
const save = (cid: string, project: string) =>
  sessionSaveLedgerHandler({ project, conversation_id: cid, summary: `Worked on ${project} entry-capture tests` });

describe("session_save_ledger entry capture", () => {
  it("a replacement installed before the first continuation gets no checkpoint; the original session would have", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(Date.parse("2026-11-27T10:00:00Z"));
    const cid = "ledger-entry-01";
    await session.registerContextLoaded(cid, "alpha", "v1");
    const first = session.getDriftGeneration(cid);
    const pending = save(cid, "alpha");
    vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 60_000); // synchronously: the session ends
    await session.registerContextLoaded(cid, "alpha", "v1"); // and is replaced (a fresh receipt too)
    expect(session.getDriftGeneration(cid)).not.toBe(first);
    const result = await pending;
    expect(result.isError).toBe(false);
    expect(session.getSessionState(cid)?.ledgerLastCheckpoint).toBeUndefined();
  });

  it("a save within its session checkpoints it; a cold save checkpoints the session its gate created", async () => {
    const cid = "ledger-entry-02";
    await session.registerContextLoaded(cid, "alpha", "v1");
    expect((await save(cid, "alpha")).isError).toBe(false);
    expect(session.getSessionState(cid)?.ledgerLastCheckpoint).toBeDefined();
    vi.resetModules();
    const { sessionSaveLedgerHandler: coldSave } = await import("../src/tools/ledgerHandlers.js");
    const cold = await import("../src/session/sessionContext.js");
    expect((await coldSave({ project: "alpha", conversation_id: cid, summary: "Worked on alpha entry-capture tests" })).isError).toBe(false);
    expect(cold.getSessionState(cid)?.ledgerLastCheckpoint).toBeDefined();
  });
});
