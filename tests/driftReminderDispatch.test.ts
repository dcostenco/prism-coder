/**
 * The GATE 5 drift reminder through the real server dispatch (20.22.5): per Prism process, in memory, on monotonic
 * time. Two "processes" (fresh module instances) share one real SQLite config DB, which holds only the durable
 * context receipts that gate ledger and handoff writes. The reminder appears on the next eligible successful tool
 * response once the session has been loaded in this process for an hour and no check (or plan refusal) of the loaded
 * project happened in the last hour.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  detectDrift: undefined as unknown as ReturnType<typeof import("vitest")["vi"]["fn"]>,
}));
vi.mock("../src/storage/index.js", async () => {
  const { vi: v } = await import("vitest");
  store.detectDrift ??= v.fn();
  const storage = {
    detectDrift: (...a: unknown[]) => store.detectDrift(...a),
    saveLedger: v.fn(async () => [{ id: "entry-1" }]),
    patchLedger: v.fn(async () => undefined),
    getHealthStats: v.fn(async () => ({})),
    decayImportance: v.fn(async () => undefined),
    supportsLedgerCompaction: false,
  };
  return { getStorage: v.fn(async () => storage) };
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-11-27T10:00:00Z");
const OVERDUE = "DRIFT CHECK OVERDUE";
const PLAN_REFUSAL = "[SynaluxStorage] /api/v1/prism/memory failed: Cloud Memory Sync requires Standard plan or higher.";
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "prism-drift-dispatch-"));
  process.env.PRISM_CONFIG_PATH = join(dir, "config.db");
});
afterAll(() => {
  delete process.env.PRISM_CONFIG_PATH;
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => { vi.useRealTimers(); });

const answer = (project: string, scoped: boolean, over: Record<string, unknown> = {}) => ({
  status: "success", action: "detect_drift", project, conversation_scoped: scoped,
  alignment_status: scoped ? "evaluated" : "unscoped", drifted: false, reason: null, warning: null,
  drift_score: 0, goal_alignment: 0.8, sample_count: 4, recommendation: "Session is healthy — no drift detected.", ...over,
});

type Proc = Awaited<ReturnType<typeof startProcess>>;
/** A fresh Prism process: new module instances (own in-memory sessions) over the same SQLite file. */
async function startProcess() {
  vi.resetModules();
  const { createServer } = await import("../src/server.js");
  const session = await import("../src/session/sessionContext.js");
  const server = createServer();
  const client = new Client({ name: "drift-dispatch-test", version: "1.0.0" }, { capabilities: {} });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as Array<{ text?: string }>).map(p => p.text ?? "").join("\n");
    return { isError: r.isError === true, text, overdue: text.includes(OVERDUE) };
  };
  return {
    session,
    call,
    load: (cid: string, project: string) => session.registerContextLoaded(cid, project, "v1"),
    save: (cid: string, project: string) => call("session_save_ledger", { project, conversation_id: cid, summary: `Worked on ${project} drift reminder tests` }),
    drift: (cid: string | undefined, project: string) => call("session_detect_drift", { project, goal: "g", ...(cid === undefined ? {} : { conversation_id: cid }) }),
    close: () => client.close(),
  };
}
const clock = () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.setSystemTime(T0);
};
const advance = (ms: number) => vi.advanceTimersByTime(ms);

describe("the drift reminder through the dispatcher", () => {
  it("is due at 60 minutes after the load, not just before; the first one says since context load", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-hour-01", "alpha");
      advance(HOUR - 1_000);
      expect((await p.save("conv-hour-01", "alpha")).overdue).toBe(false);
      advance(1_000);
      const due = await p.save("conv-hour-01", "alpha");
      expect(due.isError).toBe(false);
      expect(due.text).toMatch(/OVERDUE for project "[^"]*" \(60 min since context load\)/);
    } finally { await p.close(); }
  });

  it("a wall-clock jump neither fires nor postpones it (elapsed time is monotonic)", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-jump-01", "beta");
      advance(10 * MIN);
      vi.setSystemTime(Date.now() + 3 * HOUR); // forward wall step, 10 min elapsed
      expect((await p.save("conv-jump-01", "beta")).overdue).toBe(false);
      vi.setSystemTime(Date.now() - 5 * HOUR); // backward wall step
      advance(50 * MIN); // 60 min elapsed
      expect((await p.save("conv-jump-01", "beta")).overdue).toBe(true);
    } finally { await p.close(); }
  });

  it("the 6 h idle limit runs on elapsed time too: a wall-clock step neither ends nor revives a session", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-idle-wall-01", "beta");
      advance(60 * MIN);
      vi.setSystemTime(Date.now() + 6 * HOUR); // the wall clock jumps; 60 min elapsed, no idle
      expect(p.session.getDriftReminder("conv-idle-wall-01")).toContain(OVERDUE); // still live, and due
      await p.load("conv-idle-wall-02", "beta");
      advance(6 * HOUR + 1); // really idle past the limit
      vi.setSystemTime(Date.now() - 2 * HOUR); // the wall clock steps back
      expect(p.session.getDriftReminder("conv-idle-wall-02")).toBe(""); // ended all the same
    } finally { await p.close(); }
  });

  it("receipt expiry is wall-clock: after a backward step, a session this process ended by idling recovers from its wall-fresh receipt", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-reopen-01", "lambda");
      advance(6 * HOUR + MIN); // idle past the limit on monotonic time: the resident session has ended
      vi.setSystemTime(Date.now() - 2 * HOUR); // the receipt now looks 4 h old on the wall clock
      const recovered = await p.save("conv-reopen-01", "lambda");
      expect(recovered.isError).toBe(false); // the stated rule: receipts expire by wall-clock time
      advance(6 * HOUR + MIN); // and past the receipt's wall-clock limit as well
      const refused = await p.save("conv-reopen-01", "lambda");
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^context_not_loaded: session expired/);
    } finally { await p.close(); }
  });

  it("a clock rollback before expiry: the resident session ends by idle time, its wall-fresh receipt still authorizes the save", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-rollback-01", "mu");
      vi.setSystemTime(Date.now() - 50 * MIN);
      store.detectDrift.mockResolvedValueOnce(answer("mu", true));
      expect((await p.drift("conv-rollback-01", "mu")).isError).toBe(false);
      advance(6 * HOUR + MIN); // monotonic idle past the limit; the receipt is 5 h 11 min old by the wall clock
      expect(p.session.getDriftGeneration("conv-rollback-01")).toBeUndefined();
      expect((await p.save("conv-rollback-01", "mu")).isError).toBe(false);
    } finally { await p.close(); }
  });

  it("after this process ended a session, a newer receipt another process wrote reopens it here", async () => {
    clock();
    const first = await startProcess();
    // The first process's own module, called directly: once a second module instance exists, the server's dynamic
    // imports would resolve to it.
    const firstGate = first.session.requireContextLoadedForProjectAt;
    await first.load("conv-other-writer-01", "nu");
    advance(6 * HOUR + MIN);
    expect((await firstGate("conv-other-writer-01", "nu")).gate?.blocked).toBe(true); // ended here, receipt expired
    const second = await startProcess();
    try {
      await second.load("conv-other-writer-01", "nu"); // another process loads it: a fresh receipt
      advance(MIN);
      const reopened = await firstGate("conv-other-writer-01", "nu");
      expect(reopened.gate?.blocked ?? false).toBe(false);
      expect(reopened.createdGeneration).toBeDefined(); // recovery created the session here
    } finally { await second.close(); await first.close(); }
  });

  it("a conversation evicted from the session cache keeps its hour", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-evicted-01", "xi");
      advance(59 * MIN);
      for (let i = 0; i < 10_001; i++) p.session.markContextLoaded(`conv-filler-${i}`, "filler", "v1"); // evicts it
      expect(p.session.getSessionState("conv-evicted-01")).toBeNull();
      advance(MIN);
      const due = await p.save("conv-evicted-01", "xi"); // recovered from its receipt, 60 min after the first load
      expect(due.isError).toBe(false);
      expect(due.text).toMatch(/OVERDUE for project "[^"]*" \(60 min since context load\)/);
    } finally { await p.close(); }
  });

  it("a ledger checkpoint that completes after its session ended does not revive it", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-late-save-01", "kappa");
      advance(61 * MIN);
      const generation = p.session.getDriftGeneration("conv-late-save-01"); // what the save's gate captured
      advance(6 * HOUR + MIN); // the write takes past the idle limit
      p.session.noteLedgerCheckpoint("conv-late-save-01", "kappa", generation);
      expect(p.session.getDriftReminder("conv-late-save-01")).toBe("");
      expect(p.session.getSessionState("conv-late-save-01")).toBeNull();
    } finally { await p.close(); }
  });

  it("both sides of the 6 h idle limit: still due at 5 h 59, ended at 6 h 01 (no reminder, and a new load starts a new hour)", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-idle-01", "gamma");
      advance(6 * HOUR - MIN);
      expect((await p.save("conv-idle-01", "gamma")).overdue).toBe(true);
      advance(6 * HOUR + MIN); // idle since that save
      expect(p.session.getDriftReminder("conv-idle-01")).toBe(""); // read first: an ended session never reminds
      store.detectDrift.mockResolvedValueOnce(answer("gamma", true));
      expect((await p.drift("conv-idle-01", "gamma")).overdue).toBe(false); // the session ended: nothing due
      expect(p.session.getDriftReminder("conv-idle-01")).toBe("");
      await p.load("conv-idle-01", "gamma");
      advance(59 * MIN);
      expect((await p.save("conv-idle-01", "gamma")).overdue).toBe(false);
      advance(MIN);
      expect((await p.save("conv-idle-01", "gamma")).text).toMatch(/OVERDUE for project "[^"]*" \(60 min since context load\)/);
    } finally { await p.close(); }
  });

  it("A to B to A in one conversation: each project's check counts for that project only", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-switch-01", "alpha");
      advance(61 * MIN);
      store.detectDrift.mockResolvedValueOnce(answer("alpha", true));
      expect((await p.drift("conv-switch-01", "alpha")).overdue).toBe(false);
      await p.load("conv-switch-01", "beta"); // never checked
      expect((await p.save("conv-switch-01", "beta")).overdue).toBe(true);
      store.detectDrift.mockResolvedValueOnce(answer("beta", true));
      expect((await p.drift("conv-switch-01", "beta")).overdue).toBe(false);
      advance(MIN);
      await p.load("conv-switch-01", "alpha");
      expect((await p.save("conv-switch-01", "alpha")).overdue).toBe(false); // alpha checked a minute ago
      advance(60 * MIN);
      expect((await p.save("conv-switch-01", "alpha")).overdue).toBe(true);
    } finally { await p.close(); }
  });

  it("receipt-only recovery in another process continues the hour from the receipt's start", async () => {
    clock();
    const first = await startProcess();
    await first.load("conv-recover-01", "delta");
    const firstSession = first.session;
    advance(30 * MIN);
    const second = await startProcess();
    try {
      const recovered = await second.save("conv-recover-01", "delta"); // gate recovers from the stored receipt
      expect(recovered.isError).toBe(false);
      expect(recovered.overdue).toBe(false);
      advance(29 * MIN); // 59 min after the first load
      expect((await second.save("conv-recover-01", "delta")).overdue).toBe(false);
      advance(MIN); // 60 min after the first load
      expect(firstSession.getDriftReminder("conv-recover-01")).toContain(OVERDUE);
      expect((await second.save("conv-recover-01", "delta")).overdue).toBe(true);
    } finally { await second.close(); await first.close(); }
  });

  it("a 420-minute-old start with a fresh last_seen recovers with a 420-minute hour age", async () => {
    clock();
    const first = await startProcess();
    await first.load("conv-old-start-01", "sigma");
    for (let i = 0; i < 7; i++) { advance(60 * MIN); expect((await first.save("conv-old-start-01", "sigma")).isError).toBe(false); }
    const second = await startProcess();
    try {
      const r = await second.save("conv-old-start-01", "sigma");
      expect(r.isError).toBe(false);
      expect(r.text).toMatch(/OVERDUE for project "sigma" \(420 min since context load\)/);
    } finally { await second.close(); await first.close(); }
  });

  it("a check that returns after its session ended and was loaded again does not credit the new session", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-late-01", "eta");
      advance(61 * MIN);
      let release!: (v: unknown) => void;
      store.detectDrift.mockReset();
      store.detectDrift.mockReturnValueOnce(new Promise(r => { release = r; }));
      const pending = p.drift("conv-late-01", "eta");
      // The call is in flight (it reached storage) before the session ends and is loaded again.
      await vi.waitFor(() => expect(store.detectDrift).toHaveBeenCalledTimes(1));
      advance(6 * HOUR + 2 * MIN); // the session idles out while the check is in flight
      await p.load("conv-late-01", "eta"); // a new session, a new hour
      advance(48 * MIN);
      release(answer("eta", true)); // the old call's answer arrives 48 min into the new session
      expect((await pending).isError).toBe(false);
      advance(13 * MIN); // 61 min into the new session, 13 after the late answer
      expect((await p.save("conv-late-01", "eta")).overdue).toBe(true);
    } finally { await p.close(); }
  });

  it("the next eligible response: a ledger save, an unscoped answer and an ordinary failure leave it due; a plan refusal defers it an hour without credit; a scoped not_evaluated credits it", async () => {
    clock();
    const p = await startProcess();
    try {
      const cid = "conv-next-01";
      await p.load(cid, "theta");
      advance(61 * MIN);
      expect((await p.save(cid, "theta")).overdue).toBe(true); // the save itself is a checkpoint, not a check
      store.detectDrift.mockResolvedValueOnce(answer("theta", false));
      expect((await p.drift(undefined, "theta")).isError).toBe(false); // unscoped: shown, no credit
      expect((await p.save(cid, "theta")).overdue).toBe(true);
      store.detectDrift.mockRejectedValueOnce(new Error("portal unavailable"));
      expect((await p.drift(cid, "theta")).isError).toBe(true);
      expect((await p.save(cid, "theta")).overdue).toBe(true);
      store.detectDrift.mockRejectedValueOnce(new Error(PLAN_REFUSAL));
      const refused = await p.drift(cid, "theta");
      expect(refused.isError).toBe(true);
      expect((await p.save(cid, "theta")).overdue).toBe(false); // deferred
      expect(p.session.getSessionState(cid)?.driftChecks?.has("theta") ?? false).toBe(false); // a refusal is not a check
      advance(60 * MIN);
      expect((await p.save(cid, "theta")).text).toMatch(/OVERDUE for project "[^"]*" \(60 min since the last check or plan refusal/);
      store.detectDrift.mockResolvedValueOnce(answer("theta", true, {
        alignment_status: "not_evaluated", alignment_reason: "fewer_than_4_entries", drifted: null, drift_score: null,
        goal_alignment: null, sample_count: 2, recommendation: "Only 2 entries for this conversation in the requested window.",
      }));
      expect((await p.drift(cid, "theta")).overdue).toBe(false);
      expect((await p.save(cid, "theta")).overdue).toBe(false);
    } finally { await p.close(); }
  });
});

describe("durable context receipts (the ledger and handoff gate)", () => {
  it("a receipt accepted within the clock-skew allowance is rewritten valid: two consecutive cold recoveries both succeed", async () => {
    clock();
    const storage = await import("../src/storage/configStorage.js");
    const { createHash } = await import("node:crypto");
    const hash = (kind: string, v: string) => createHash("sha256").update(`prism-session-${kind}\0${v}`).digest("hex");
    const cid = "conv-skew-01";
    // Written by a process whose clock ran 30 s ahead.
    await storage.saveSessionContextReceipt({
      conversationHash: hash("conversation", cid), projectHash: hash("project", "iota"), project: "iota",
      boundariesVersion: "v1", loadedAt: T0 + 30_000, lastSeen: T0 + 30_000,
    }, 0);
    for (const attempt of [1, 2]) {
      const p = await startProcess();
      try {
        const gate = await p.session.requireContextLoadedForProject(cid, "iota");
        expect(gate?.blocked ?? false, `cold recovery ${attempt}`).toBe(false);
      } finally { await p.close(); }
      advance(MIN);
    }
  });

  it("E11: a receipt-backed save for A while B is active and overdue makes A active; the reminder names A, and A's check clears it", async () => {
    clock();
    const p = await startProcess();
    try {
      const cid = "conv-reminder-project-01";
      await p.load(cid, "alpha");
      await p.load(cid, "beta"); // beta active, as after an Auto-Load bootstrap
      advance(61 * MIN);
      expect(p.session.getDriftReminder(cid)).toContain('for project "beta"');
      const saved = await p.save(cid, "alpha"); // accepted from alpha's receipt
      expect(saved.isError).toBe(false);
      expect(saved.text).toContain('OVERDUE for project "alpha"');
      store.detectDrift.mockResolvedValueOnce(answer("beta", true));
      expect((await p.drift(cid, "beta")).isError).toBe(false); // checking beta does not clear alpha's
      expect(p.session.getDriftReminder(cid)).toContain('for project "alpha"');
      store.detectDrift.mockResolvedValueOnce(answer("alpha", true));
      const checked = await p.drift(cid, "alpha");
      expect(checked.isError).toBe(false);
      expect(checked.overdue).toBe(false); // the check's own response carries no overdue block
      expect(p.session.getDriftReminder(cid)).toBe("");
      await p.load(cid, "beta"); // an explicit load makes beta active again; beta was checked above (credit is per project)
      expect(p.session.getDriftReminder(cid)).toBe("");
      advance(60 * MIN);
      expect(p.session.getDriftReminder(cid)).toContain('for project "beta"');
    } finally { await p.close(); }
  });

  it("a receipt switch does not move the hour: B due at 100 min stays due after saving A and then B", async () => {
    clock();
    const p = await startProcess();
    try {
      const cid = "conv-switch-hour-01";
      await p.load(cid, "alpha");
      advance(100 * MIN);
      await p.load(cid, "beta");
      expect(p.session.getDriftReminder(cid)).toContain('for project "beta"');
      expect((await p.save(cid, "alpha")).overdue).toBe(true);
      expect((await p.save(cid, "beta")).text).toContain('OVERDUE for project "beta"');
    } finally { await p.close(); }
  });

  it("E9: a scoped check answered while the conversation is evicted earns no credit; recovery shows the reminder due", async () => {
    clock();
    const p = await startProcess();
    try {
      await p.load("conv-evicted-02", "pi");
      advance(59 * MIN);
      for (let i = 0; i < 10_001; i++) p.session.markContextLoaded(`conv-filler2-${i}`, "filler", "v1");
      expect(p.session.getSessionState("conv-evicted-02")).toBeNull();
      store.detectDrift.mockResolvedValueOnce(answer("pi", true));
      expect((await p.drift("conv-evicted-02", "pi")).isError).toBe(false); // answered, no live session to credit
      advance(MIN);
      const due = await p.save("conv-evicted-02", "pi");
      expect(due.isError).toBe(false);
      expect(due.text).toMatch(/OVERDUE for project "pi" \(60 min since context load\)/);
    } finally { await p.close(); }
  });
});
