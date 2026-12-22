/**
 * The one-line drift reminder at the start of the answers an agent reads, through the real server dispatch: an MCP
 * client, the real handlers and storage adapter over a stubbed portal, the real config DB, and monotonic fake time.
 * The full reminder block at the end of an answer is covered by driftReminderDispatch.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reloadThinPolicies } from "./fixtures/thinPolicySynthetic.js";
import type { InferDeps } from "../src/tools/prismInferHandler.js";

const holder = vi.hoisted(() => ({
  storage: null as any,
  deps: undefined as InferDeps | undefined,
  storageDown: false,
}));
vi.mock("../src/storage/index.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/storage/index.js")>();
  return {
    ...actual,
    getStorage: vi.fn(async () => {
      if (holder.storageDown) throw new Error("storage unavailable");
      return holder.storage;
    }),
  };
});

const MIN = 60_000;
const T0 = Date.parse("2026-11-27T10:00:00Z");
const COMMAND = "Now call session_save_ledger, then session_detect_drift with this conversation_id and the user's original goal.";
const overdueLine = (minutes: number, project = "alpha", note = "") =>
  `[DRIFT CHECK OVERDUE, ${minutes} min${note}] ${COMMAND} Project: ${JSON.stringify(project)}`;
const NO_VERDICT = "; last check: no verdict";
const UNTRACKED = "[Drift is not tracked for this call. Call session_save_ledger with the conversation_id from session_bootstrap; " +
  "if it is refused, follow the refusal.]";
const FULL_BLOCK = "GATE 5 — DRIFT CHECK OVERDUE";
const PLAN_REFUSAL = "[SynaluxStorage] /api/v1/prism/memory failed: Cloud Memory Sync requires Standard plan or higher.";

const attach = JSON.parse(readFileSync(join(__dirname, "fixtures/prism-lane-attach-contract.json"), "utf8"));
// A block at the size limit, with a ">" in it: joined to an unfiltered "<system" before the output filter, text would be cut out.
const LANE_HEAD = "Lane status (alpha): next -> step ";
const LANE = LANE_HEAD + "x".repeat(1000 - LANE_HEAD.length);
const CONTEXT = { project: "alpha", last_summary: "earlier work", pending_todo: [], active_decisions: [], keywords: [], recent_sessions: [],
  session_history: [], version: 1 };

let withLane = false;
let detectDrift = vi.fn();
function stubPortal() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("/api/v1/prism/memory")) {
      const { action } = JSON.parse(String(init?.body ?? "{}"));
      const lane = withLane ? { lane_status: attach.bound.response.lane_status, lane_block: LANE } : {};
      const body = action === "load_context" ? { status: "success", context: CONTEXT }
        : action === "save_handoff" ? { status: "success", result: { status: "updated", version: 2 } }
          : { status: "success", id: "entry-1" };
      return new Response(JSON.stringify({ ...body, ...lane }));
    }
    if (target.includes("/api/v1/prism/resolve")) return new Response(JSON.stringify({ loaded: [], skills: [], user_local: [] }));
    if (target.includes("/skills/")) return new Response(JSON.stringify({ skills: {} }));
    return new Response(JSON.stringify({ status: "success", jwt: "jwt", expires_in: 900 }));
  }));
}

const answer = (project: string, over: Record<string, unknown> = {}) => ({
  status: "success", action: "detect_drift", project, conversation_scoped: true, alignment_status: "evaluated", drifted: false,
  reason: null, warning: null, drift_score: 0, goal_alignment: 0.8, sample_count: 4,
  recommendation: "Session is healthy — no drift detected.", ...over,
});

const MODEL = "fixture-omlx-coder";
const OUTPUT = "def identity(value):\n    return value\n";
const INFER = { prompt: "Draft a Python identity helper.", local_backend: "omlx", local_model: MODEL, mode: "code", cloud_fallback: false,
  escalation: "report", verify: false };
async function inferDeps(): Promise<InferDeps> {
  const { FREE_ENTITLEMENTS } = await import("../src/utils/entitlements.js");
  return {
    entitlements: { ...FREE_ENTITLEMENTS, source: "unconfigured" },
    freemem: () => 30 * 1024 ** 3,
    listTags: vi.fn(async () => new Set(["fixture-coder:md"])),
    listLoaded: vi.fn(async () => new Set()),
    callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"),
    classifierInputPolicy: async () => null,
    callLocal: vi.fn(async () => { throw new Error("Unexpected Ollama generation"); }),
    callCloud: vi.fn(async () => { throw new Error("Unexpected cloud generation"); }),
    ollamaUrl: "http://127.0.0.1:11434",
    omlx: {
      detect: vi.fn(async () => ({ url: "http://127.0.0.1:8000/v1", model: MODEL, contextTokens: 65536 })),
      acquire: vi.fn(async () => async () => {}),
      listLoaded: vi.fn(async () => new Set()),
      unload: vi.fn(async () => { throw new Error("Unexpected model unload"); }),
      generate: vi.fn(async () => ({ ok: true, text: OUTPUT, doneReason: "stop", promptTokens: 31, completionTokens: 12 })),
    },
  } as unknown as InferDeps;
}

const open: Array<() => Promise<void>> = [];
let conversations = 0;
/** A conversation id no earlier test used: context receipts stay in the shared config DB. */
const newConversation = () => `conv-front-${process.pid}-${++conversations}`;

/** A fresh Prism process (new module instances, so new in-memory sessions and clocks) with an MCP client on it. */
async function startProcess(options: { hostTasks?: boolean } = {}) {
  vi.stubEnv("PRISM_SYNALUX_BASE_URL", "https://portal.test");
  vi.stubEnv("PRISM_SYNALUX_API_KEY", "synalux_sk_<fixture>");
  vi.stubEnv("PRISM_TASK_ROUTER_ENABLED", "true");
  if (options.hostTasks) vi.stubEnv("PRISM_HOST_TASKS", "required");
  vi.resetModules();
  // Registered per process, so prism_infer is rebuilt with this process's modules and host-task mode; only its model backend is faked.
  vi.doMock("../src/tools/prismInferHandler.js", async () => {
    const actual = await vi.importActual<typeof import("../src/tools/prismInferHandler.js")>("../src/tools/prismInferHandler.js");
    return { ...actual, prismInferHandler: (args: unknown) => actual.prismInferHandler(args, holder.deps) };
  });
  await reloadThinPolicies();
  stubPortal();
  const { createServer } = await import("../src/server.js");
  const session = await import("../src/session/sessionContext.js");
  const { SynaluxStorage } = await import("../src/storage/synalux.js");
  const storage = new SynaluxStorage() as any;
  storage.detectDrift = (...a: unknown[]) => detectDrift(...a);
  holder.storage = storage;
  holder.deps = await inferDeps();
  const server = createServer();
  const client = new Client({ name: "drift-front-test", version: "1.0.0" }, { capabilities: {} });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  // Listing gives the client the output schemas it then checks every structured result against.
  const tools = (await client.listTools()).tools;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const parts = (r.content as Array<{ text?: string }>).map(p => p.text ?? "");
    return { isError: r.isError === true, parts, first: parts[0] ?? "", last: parts.at(-1) ?? "", text: parts.join("\n"),
      structured: r.structuredContent as Record<string, unknown> | undefined };
  };
  open.push(() => client.close());
  return { session, storage, tools, call, load: (cid: string, project: string) => session.registerContextLoaded(cid, project, "v1") };
}
type Proc = Awaited<ReturnType<typeof startProcess>>;
type Reply = Awaited<ReturnType<Proc["call"]>>;

const clock = () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.setSystemTime(T0);
};
const advance = (minutes: number) => vi.advanceTimersByTime(minutes * MIN);

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  withLane = false;
  holder.storageDown = false;
  detectDrift = vi.fn();
});

/** The five tools whose answers carry the line, with the text that shows each one's own answer is still there. */
const FIVE: Array<[string, (cid: string, project: string) => Record<string, unknown>, string, boolean]> = [
  ["session_save_ledger", (cid, project) => ({ project, conversation_id: cid, summary: "Implemented the reminder line and its tests" }),
    "Session ledger saved for project", true],
  ["session_save_handoff", (cid, project) => ({ project, conversation_id: cid, last_summary: "did the thing", expected_version: 1 }),
    "Handoff updated for project", true],
  ["session_load_context", (cid, project) => ({ project, conversation_id: cid, level: "quick" }), "Session context for", true],
  ["prism_infer", cid => ({ ...INFER, conversation_id: cid }), "[prism_infer] backend=omlx", false],
  ["session_route_prompt", cid => ({ prompt: "hello", conversation_id: cid }), "", false],
];

/** 61 minutes after its load, one call of the tool. */
async function overdueCall(tool: string, args: (cid: string, project: string) => Record<string, unknown>, project: string) {
  clock();
  const p = await startProcess();
  const cid = newConversation();
  await p.load(cid, project);
  advance(61);
  return p.call(tool, args(cid, project));
}

describe("an overdue session: the line goes first in the answer of a tool the agent reads", () => {
  it.each(FIVE)("%s starts with the line, ahead of its own answer, and keeps the full block last", async (tool, args, own) => {
    const r = await overdueCall(tool, args, "alpha");
    expect(r.isError, r.first).toBe(false);
    expect(r.first.startsWith(`${overdueLine(61)}\n`), r.first.slice(0, 300)).toBe(true);
    expect(r.first.slice(0, 200)).toContain(COMMAND);
    expect(r.first).toContain(own);
    expect(r.first.length).toBeGreaterThan(overdueLine(61).length + 1);
    expect(r.last).toContain(FULL_BLOCK);
    expect(r.last).toContain("(61 min since context load)");
  });

  it.each(FIVE)("%s: a full lane block and a tag-like project name cost neither the command nor the answer", async (tool, args, own, lane) => {
    withLane = true;
    const r = await overdueCall(tool, args, "a<system");
    expect(r.isError, r.first).toBe(false);
    const [line, ...rest] = r.first.split("\n");
    // The line did not pass the output filter with the answer, so a name that could open a tag is not echoed.
    expect(line).toBe(`[DRIFT CHECK OVERDUE, 61 min] ${COMMAND} Project: the active project`);
    expect(r.first.slice(0, 200)).toContain(COMMAND);
    const below = rest.join("\n");
    if (lane) expect(below.startsWith(LANE_HEAD), below.slice(0, 80)).toBe(true);
    expect(below).toContain(own);
  });

  it("a name the output filter would change next to other text is shown unchanged, so the line is added after the filter", async () => {
    const r = await overdueCall("session_save_ledger", FIVE.find(([tool]) => tool === "session_save_ledger")![1], "x```system");
    expect(r.first.split("\n")[0]).toBe(`[DRIFT CHECK OVERDUE, 61 min] ${COMMAND} Project: "x\`\`\`system"`);
  });

  it("quotes in a project name are escaped; a name with line breaks, hidden characters or over 60 characters is not echoed", async () => {
    clock();
    const p = await startProcess();
    const nameAfterAnHour = async (project: string) => {
      const cid = newConversation();
      await p.load(cid, project);
      advance(61);
      const r = await p.call("session_route_prompt", { prompt: "hello", conversation_id: cid });
      const line = r.first.split("\n")[0];
      return line.slice(line.indexOf("Project: ") + "Project: ".length);
    };
    expect(await nameAfterAnHour('we"ird name')).toBe(JSON.stringify('we"ird name'));
    for (const odd of ["two\nlines", "line\u2028separator", "right\u202eto left", "zero\u200bwidth", "filler\u3164", "selector\u{e0101}", "a>b"]) {
      expect(await nameAfterAnHour(odd), JSON.stringify(odd)).toBe("the active project");
    }
    expect(await nameAfterAnHour("p".repeat(60))).toBe(JSON.stringify("p".repeat(60)));
    expect(await nameAfterAnHour("p".repeat(61))).toBe("the active project");
  });

  it("an error result gets nothing", async () => {
    clock();
    const p = await startProcess();
    const cid = newConversation();
    await p.load(cid, "alpha");
    advance(61);
    holder.deps!.omlx!.generate = vi.fn(async () => ({ ok: false, reason: "omlx_http_507" })) as any;
    const r = await p.call("prism_infer", { ...INFER, conversation_id: cid });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("DRIFT");
    expect(r.structured).toBeUndefined();
  });

  it("a storage lookup that fails leaves the answer whole", async () => {
    clock();
    const p = await startProcess();
    const cid = newConversation();
    await p.load(cid, "alpha");
    advance(61);
    holder.storageDown = true;
    const r = await p.call("prism_infer", { ...INFER, conversation_id: cid });
    expect(r.isError, r.first).toBe(false);
    expect(r.first.startsWith("[prism_infer] backend=omlx")).toBe(true);
    expect(r.text).not.toContain("DRIFT");
  });

  it("a first part that is missing or not text is left alone", async () => {
    const { addDriftLine } = await import("../src/session/driftDispatch.js") as any;
    for (const content of [[], [{ type: "image", data: "x", mimeType: "image/png" }, { type: "text", text: "t" }]]) {
      const result = { content: structuredClone(content) };
      expect(addDriftLine("prism_infer", result, "[line]")).toBe(false);
      expect(result.content).toEqual(content);
    }
    const frozen = { content: [Object.freeze({ type: "text", text: "t" })], structuredContent: { output: "o" } };
    expect(addDriftLine("prism_infer", frozen, "[line]")).toBe(false); // a failure while adding it never throws
    expect(frozen.content[0].text).toBe("t");
    expect(frozen.structuredContent).toEqual({ output: "o" });
  });
});

describe("every other tool, the JSON ones among them, answers byte for byte as before", () => {
  it.each([
    ["verify_behavior", { file_path: "src/cart.ts", change_summary: "change how a cart total is rounded" }],
    ["session_task_route", { task_description: "rename one local variable" }],
  ])("%s keeps its first text when the session is overdue", async (tool, args) => {
    clock();
    const p = await startProcess();
    const cid = newConversation();
    await p.load(cid, "alpha");
    const before = await p.call(tool, { ...args, conversation_id: cid });
    advance(61);
    const due = await p.call(tool, { ...args, conversation_id: cid });
    expect(due.isError, due.first).toBe(false);
    expect(due.first).toBe(before.first);
    expect(due.last).toContain(FULL_BLOCK);
  });

  it.each([
    ["verify_behavior", { file_path: "src/cart.ts", change_summary: "change how a cart total is rounded" }],
    ["session_task_route", { task_description: "rename one local variable" }],
  ])("%s keeps its whole answer when an untracked line is due", async (tool, args) => {
    clock();
    const p = await startProcess();
    await p.load(newConversation(), "alpha");
    const before = await p.call(tool, args);
    advance(61);
    expect((await p.call(tool, args)).parts).toEqual(before.parts);
  });
});

/** Calls one id-less route prompt every 10 minutes for 7 hours and returns the minutes whose answer started with the untracked line. */
async function untrackedMinutes(p: Proc): Promise<number[]> {
  const shown: number[] = [];
  for (let minute = 10; minute <= 420; minute += 10) {
    advance(10);
    const r = await p.call("session_route_prompt", { prompt: "hello" });
    if (r.first.startsWith(`${UNTRACKED}\n`)) shown.push(minute);
    expect(r.text).not.toContain("alpha");
  }
  return shown;
}

describe("calls that reach no tracked conversation", () => {
  const route = (p: Proc, cid?: string) => p.call("session_route_prompt", { prompt: "hello", ...(cid ? { conversation_id: cid } : {}) });
  const untracked = (r: Reply) => r.first.startsWith(`${UNTRACKED}\n`);

  it("calls without an id get the line at most hourly, long after the session idled out, and it names no project", async () => {
    clock();
    const p = await startProcess();
    await p.load(newConversation(), "alpha");
    expect(await untrackedMinutes(p)).toEqual([70, 130, 190, 250, 310, 370]);
  });

  it("a local-only storage gets neither line", async () => {
    clock();
    const p = await startProcess();
    p.storage.detectDrift = undefined;
    const cid = newConversation();
    await p.load(cid, "alpha");
    expect(await untrackedMinutes(p)).toEqual([]);
    await p.load(cid, "alpha");
    advance(61);
    expect((await route(p, cid)).text).not.toContain("DRIFT");
  });

  it("61 minutes of only verify_behavior calls, then prism_infer: the line appears there, in both halves", async () => {
    clock();
    const p = await startProcess();
    await p.load(newConversation(), "alpha");
    const verify = () => p.call("verify_behavior", { file_path: "src/cart.ts", change_summary: "change how a cart total is rounded" });
    expect((await verify()).text).not.toContain("Drift is not tracked");
    for (let i = 0; i < 6; i++) { advance(10); await verify(); }
    advance(1);
    expect((await verify()).text).not.toContain("Drift is not tracked"); // a JSON answer neither carries nor uses up the line
    const r = await p.call("prism_infer", INFER);
    expect(r.first.startsWith(`${UNTRACKED}\n[prism_infer] backend=omlx`), r.first.slice(0, 300)).toBe(true);
    expect(Object.keys(r.structured!)[0]).toBe("drift_reminder");
    expect(r.structured!.drift_reminder).toBe(UNTRACKED);
    expect(r.parts).toHaveLength(2); // no full block: there is no session to name
    expect(untracked(await route(p))).toBe(false); // showing it restarted its clock
  });

  it("an old process with a new conversation says nothing on its first call: the hour starts there", async () => {
    clock();
    const p = await startProcess();
    await p.load(newConversation(), "alpha");
    advance(180);
    const fresh = newConversation();
    expect((await route(p, fresh)).text).not.toContain("Drift is not tracked");
    advance(59);
    expect((await route(p, fresh)).text).not.toContain("Drift is not tracked");
    advance(1);
    const due = await route(p, fresh);
    expect(untracked(due)).toBe(true);
    expect(due.text).not.toContain("alpha");
  });

  it.each([
    ["a tracked call", async (p: Proc, cid: string) => { await route(p, cid); }],
    ["a load without an id", async (p: Proc) => { expect((await p.call("session_load_context", { project: "alpha", level: "quick" })).isError).toBe(false); }],
    ["a bootstrap", async (p: Proc) => { expect((await p.call("session_bootstrap", { prompt: "hello" })).isError).toBe(false); }],
  ])("%s clears the clock", async (_what, clear) => {
    clock();
    const p = await startProcess();
    const cid = newConversation();
    await p.load(cid, "alpha");
    await route(p);
    advance(59);
    await clear(p, cid);
    advance(2);
    expect(untracked(await route(p))).toBe(false);
    advance(59);
    expect(untracked(await route(p))).toBe(false);
    advance(1);
    expect(untracked(await route(p))).toBe(true);
  });

  it("an error, a load, a bootstrap or a drift check never shows it; an error does not use it up", async () => {
    clock();
    const p = await startProcess();
    await p.load(newConversation(), "alpha");
    await route(p);
    advance(61);
    const refused = await p.call("session_save_ledger", { project: "alpha", conversation_id: newConversation(), summary: "work that was done here" });
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain("Drift is not tracked");
    detectDrift.mockResolvedValueOnce(answer("alpha", { conversation_scoped: false, alignment_status: "unscoped" }));
    const check = await p.call("session_detect_drift", { project: "alpha", goal: "g" });
    expect(check.isError, check.first).toBe(false);
    expect(check.text).not.toContain("Drift is not tracked");
    expect(untracked(await route(p))).toBe(true);
    advance(61);
    for (const [tool, args] of [["session_load_context", { project: "alpha", level: "quick" }], ["session_bootstrap", { prompt: "hello" }]] as const) {
      expect((await p.call(tool, args)).text).not.toContain("Drift is not tracked");
    }
  });

  it("after a restart at 119 minutes, following the line brings the real reminder back with the old start time", async () => {
    clock();
    const first = await startProcess();
    const cid = newConversation();
    await first.load(cid, "alpha");
    advance(119);
    const p = await startProcess();
    expect((await route(p)).text).not.toContain("Drift is not tracked"); // nothing loaded here yet, and no id
    expect((await p.call("prism_infer", { ...INFER, conversation_id: cid })).text).not.toContain("DRIFT");
    advance(60);
    expect(untracked(await p.call("prism_infer", { ...INFER, conversation_id: cid }))).toBe(true);
    const saved = await p.call("session_save_ledger", { project: "alpha", conversation_id: cid, summary: "Followed the untracked line" });
    expect(saved.isError, saved.first).toBe(false);
    expect(saved.first.startsWith(`${overdueLine(179)}\n`), saved.first.slice(0, 300)).toBe(true);
    expect(saved.last).toContain("(179 min since context load)");
  });
});

describe("what the next line says about the last check", () => {
  const notEvaluated = { alignment_status: "not_evaluated", drifted: null, drift_score: null, goal_alignment: null, sample_count: 2,
    alignment_reason: "fewer_than_4_entries", recommendation: "Only 2 entries for this conversation in the requested window." };
  const collapse = { ...notEvaluated, reason: "context-collapse", drifted: true, recommendation: "Output quality has collapsed." };

  async function checkedAt61(result: () => void) {
    clock();
    const p = await startProcess();
    const cid = newConversation();
    await p.load(cid, "alpha");
    advance(61);
    result();
    await p.call("session_detect_drift", { project: "alpha", goal: "g", conversation_id: cid });
    const save = () => p.call("session_save_ledger", { project: "alpha", conversation_id: cid, summary: `Worked on the reminder line ${Math.random()}` });
    advance(59);
    expect((await save()).text).not.toContain("OVERDUE");
    advance(1);
    return { p, cid, save };
  }

  it.each([
    ["an evaluated check", () => detectDrift.mockResolvedValueOnce(answer("alpha")), ""],
    ["a check with no verdict", () => detectDrift.mockResolvedValueOnce(answer("alpha", notEvaluated)), NO_VERDICT],
    ["a not_evaluated answer that carries a reason", () => detectDrift.mockResolvedValueOnce(answer("alpha", collapse)), ""],
    ["a plan refusal", () => detectDrift.mockRejectedValueOnce(new Error(PLAN_REFUSAL)), ""],
  ])("%s: due again after 60 minutes", async (_what, result, note) => {
    const { save } = await checkedAt61(result);
    const due = await save();
    expect(due.first.startsWith(`${overdueLine(60, "alpha", note)}\n`), due.first.slice(0, 300)).toBe(true);
    expect(due.last).toContain("(60 min since the last check or plan refusal, context loaded 121 min ago)");
    expect(due.last).not.toContain("no verdict");
  });

  it("a later verdict removes the note", async () => {
    const { p, cid, save } = await checkedAt61(() => detectDrift.mockResolvedValueOnce(answer("alpha", notEvaluated)));
    detectDrift.mockResolvedValueOnce(answer("alpha"));
    await p.call("session_detect_drift", { project: "alpha", goal: "g", conversation_id: cid });
    advance(60);
    expect((await save()).first.startsWith(`${overdueLine(60)}\n`)).toBe(true);
  });

  it("the note belongs to its project: another project of the conversation does not get it, the first one keeps it", async () => {
    const { p, cid, save } = await checkedAt61(() => detectDrift.mockResolvedValueOnce(answer("alpha", notEvaluated)));
    await p.load(cid, "beta");
    const other = await p.call("session_save_ledger", { project: "beta", conversation_id: cid, summary: "Worked on another project" });
    expect(other.first).toContain('Project: "beta"');
    expect(other.first.split("\n")[0]).not.toContain(NO_VERDICT);
    await p.load(cid, "alpha");
    expect((await save()).first.startsWith(`${overdueLine(60, "alpha", NO_VERDICT)}\n`)).toBe(true);
  });

  it("a refusal after a check with no verdict keeps the note; a project the portal manages loses it", async () => {
    const { p, cid, save } = await checkedAt61(() => detectDrift.mockResolvedValueOnce(answer("alpha", notEvaluated)));
    detectDrift.mockRejectedValueOnce(new Error(PLAN_REFUSAL));
    await p.call("session_detect_drift", { project: "alpha", goal: "g", conversation_id: cid });
    advance(60);
    expect((await save()).first.split("\n")[0]).toContain(NO_VERDICT);
    p.session.notePortalManagedDrift(cid, "alpha", p.session.getDriftGeneration(cid));
    expect(p.session.getDriftLine(cid)).toContain("DRIFT CHECK OVERDUE");
    expect(p.session.getDriftLine(cid)).not.toContain(NO_VERDICT);
  });
});

describe("prism_infer: the structured half", () => {
  it("an overdue inference result carries the line as its first key and passes the client's schema check", async () => {
    clock();
    const p = await startProcess();
    const declared = p.tools.find(tool => tool.name === "prism_infer")!.outputSchema as { properties: Record<string, unknown> };
    expect(declared.properties.drift_reminder).toEqual({ type: "string" });
    const cid = newConversation();
    await p.load(cid, "alpha");
    const fresh = await p.call("prism_infer", { ...INFER, conversation_id: cid });
    expect(fresh.structured).not.toHaveProperty("drift_reminder");
    advance(61);
    const r = await p.call("prism_infer", { ...INFER, conversation_id: cid });
    expect(Object.keys(r.structured!)[0]).toBe("drift_reminder");
    expect(r.structured!.drift_reminder).toBe(overdueLine(61));
    expect(r.structured).toMatchObject({ output: OUTPUT, backend: "omlx" });
  });

  it("a host-task packet is unchanged, and does not use up the untracked line", async () => {
    clock();
    const p = await startProcess({ hostTasks: true });
    expect(p.tools.find(tool => tool.name === "prism_infer")!.outputSchema).toHaveProperty("oneOf");
    const cid = newConversation();
    await p.load(cid, "alpha");
    advance(61);
    const assertPacket = (r: Reply) => {
      expect(r.isError, r.first).toBe(false);
      expect(Object.keys(r.structured!)).toEqual(["status", "host_task", "message", "next_step"]);
      expect(r.first).toBe(JSON.stringify(r.structured));
    };
    const overdue = await p.call("prism_infer", { ...INFER, conversation_id: cid });
    assertPacket(overdue);
    expect(overdue.last).toContain(FULL_BLOCK);
    await p.call("prism_infer", INFER);
    advance(61);
    const due = await p.call("prism_infer", INFER);
    assertPacket(due);
    expect(due.parts).toHaveLength(1);
    expect((await p.call("session_route_prompt", { prompt: "hello" })).first.startsWith(`${UNTRACKED}\n`)).toBe(true);
  });
});
