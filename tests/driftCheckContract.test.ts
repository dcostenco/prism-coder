/**
 * session_detect_drift end to end on the client (20.22.5): which answers count as a completed check for the hourly
 * reminder, which ids and project names are refused before any request, and that a verdict is only ever shown as a
 * drift answer for the exact project and scope asked about. The verdict's meaning is the portal's (pinned by its own
 * contract tests); the client checks identity. Drives the real server dispatch over an in-memory MCP transport.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const detectDrift = vi.fn();
vi.mock("../src/storage/index.js", () => ({ getStorage: vi.fn(async () => ({ detectDrift })) }));
import { recordLaneBlock } from "../src/session/laneStatus.js";

import { createServer } from "../src/server.js";
import { getStorage } from "../src/storage/index.js";
import { PLAN_REFUSAL_TEXT, checkDriftAnswer, isPlanRefusal } from "../src/tools/sessionDriftHandler.js";
import { SESSION_DETECT_DRIFT_TOOL } from "../src/tools/sessionMemoryDefinitions.js";
import {
  getDriftGeneration, getDriftReminder, getSessionState, markContextLoaded, noteCompletedDriftCheck, noteDriftSessionStart, noteLedgerCheckpoint,
} from "../src/session/sessionContext.js";

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-11-27T10:00:00Z");
// The reminder runs on monotonic time: fake both clocks and move them together.
const clock = () => { vi.useFakeTimers({ toFake: ["Date", "performance"] }); vi.setSystemTime(T0); };
const advance = (ms: number) => vi.advanceTimersByTime(ms);

const evaluated = (project: string, over: Record<string, unknown> = {}) => ({
  status: "success", action: "detect_drift", project, alignment_status: "evaluated", conversation_scoped: true,
  drifted: false, reason: null, warning: null, drift_score: 0, goal_alignment: 0.8, quality_avg: 0.9, sample_count: 4,
  adaptive_threshold: 1.2, recommendation: "Session is healthy — no drift detected.", ...over,
});
const notEvaluated = (project: string, over: Record<string, unknown> = {}) => ({
  status: "success", action: "detect_drift", project, alignment_status: "not_evaluated", alignment_reason: "fewer_than_4_entries",
  conversation_scoped: true, drifted: null, reason: null, warning: null, drift_score: null, goal_alignment: null,
  sample_count: 0, recommendation: "No entries for this conversation in the requested window.", ...over,
});
const unscoped = (project: string) => ({
  status: "success", action: "detect_drift", project, alignment_status: "unscoped", conversation_scoped: false,
  drifted: false, reason: null, warning: null, drift_score: 0, sample_count: 0,
  recommendation: "No project entries in the requested window. Scope: project-wide, not this conversation.",
});

describe("checkDriftAnswer: only a complete drift answer for this project and scope counts", () => {
  it("accepts the three statuses with their verdict fields", () => {
    expect(checkDriftAnswer(evaluated("p"), "p", "c1")).toEqual({ complete: true, scoped: true });
    expect(checkDriftAnswer(evaluated("p", { drifted: true, reason: "goal-drift", drift_score: 0.8, recommendation: "Significant goal drift detected." }), "p", "c1")).toEqual({ complete: true, scoped: true });
    expect(checkDriftAnswer(notEvaluated("p"), "p", "c1")).toEqual({ complete: true, scoped: true });
    // Withheld alignment with an independent quality collapse is still a completed check.
    expect(checkDriftAnswer(notEvaluated("p", { drifted: true, reason: "context-collapse", drift_score: 0.5, sample_count: 2,
      recommendation: "Output quality has collapsed. Run session_compact_ledger and reload context before continuing." }), "p", "c1")).toEqual({ complete: true, scoped: true });
    // Four or more entries with a goal the check cannot score.
    expect(checkDriftAnswer(notEvaluated("p", { alignment_reason: "goal_not_scorable", sample_count: 5,
      recommendation: "The goal has no words the alignment check can read." }), "p", "c1")).toEqual({ complete: true, scoped: true });
    expect(checkDriftAnswer(unscoped("p"), "p", undefined)).toEqual({ complete: true, scoped: false });
  });

  it("refuses another project, action or status, a scope or status that does not match the request, another echoed conversation", () => {
    expect(checkDriftAnswer({ status: "success", project: "p", alignment_status: "evaluated" }, "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { conversation_scoped: false }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(unscoped("p"), "p", "c1")).toEqual({ complete: false, scoped: false });
    expect(checkDriftAnswer(evaluated("p"), "p", undefined).complete).toBe(false);
    expect(checkDriftAnswer({ ...unscoped("p"), alignment_status: "evaluated" }, "p", undefined).complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { alignment_status: "unscoped" }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { alignment_status: "healthy" }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("other"), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { action: "load_context" }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { status: "error" }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { conversation_id: "c2" }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { conversation_id: "c1" }), "p", "c1").complete).toBe(true);
    expect(checkDriftAnswer(evaluated("p", { drifted: "yes" }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { drifted: undefined }), "p", "c1").complete).toBe(false);
    expect(checkDriftAnswer(evaluated("p", { recommendation: "  " }), "p", "c1").complete).toBe(false);
  });

  it("leaves the verdict's meaning to the portal: an answer of the right identity and scope is shown as sent", () => {
    // These are checked where the answer is built (the portal's detect_drift contract tests), not here.
    expect(checkDriftAnswer(evaluated("p", { sample_count: 1 }), "p", "c1")).toEqual({ complete: true, scoped: true });
    expect(checkDriftAnswer(evaluated("p", { drifted: true, reason: null }), "p", "c1")).toEqual({ complete: true, scoped: true });
    expect(checkDriftAnswer(notEvaluated("p", { drifted: null, drift_score: 0.4 }), "p", "c1")).toEqual({ complete: true, scoped: true });
  });

  it("a plan refusal is only the portal's whole entitlement sentence, as the storage adapter reports it", () => {
    const at = "[SynaluxStorage] /api/v1/prism/memory failed: ";
    expect(isPlanRefusal(`${at}Cloud Memory Sync requires Standard plan or higher.`)).toBe(true);
    expect(isPlanRefusal(`${at}Cloud Memory Sync requires Prism Pro or Team, or a Synalux Standard plan or higher.`)).toBe(true);
    expect(isPlanRefusal(`${at}Cloud Memory Sync requires a fresh sign-in.`)).toBe(false);
    expect(isPlanRefusal("Cloud Memory Sync requires Standard plan or higher.")).toBe(false);
    expect(isPlanRefusal(`${at}Cloud Memory Sync requires Standard plan or higher. Also something else.`)).toBe(false);
  });
});

describe("the hourly reminder reads only completed drift checks", () => {
  beforeEach(() => { clock(); });
  afterEach(() => { vi.useRealTimers(); });

  it("a written ledger entry does not silence it, a reload does not postpone it, a completed check does", () => {
    const cid = "conv-reminder-unit-0001";
    markContextLoaded(cid, "p", "v1");
    noteDriftSessionStart(cid);
    advance(HOUR + 60_000);
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");
    noteLedgerCheckpoint(cid, "p", getDriftGeneration(cid));
    expect(getSessionState(cid)?.ledgerLastCheckpoint).toBeDefined(); // the checkpoint was recorded
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");
    noteDriftSessionStart(cid); // the same conversation loads again
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");
    noteCompletedDriftCheck(cid, "another-project", getDriftGeneration(cid));
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");
    noteCompletedDriftCheck(cid, "p", getDriftGeneration(cid));
    expect(getDriftReminder(cid)).toBe("");
    markContextLoaded(cid, "q", "v1"); // the same conversation switches to a project never checked
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");
    markContextLoaded(cid, "constructor", "v1"); // a project name that is also an object key
    const due = getDriftReminder(cid);
    expect(due).toMatch(/OVERDUE for project "[^"]*" \(\d+ min since context load\)/);
    // The overdue text names the real field and status, stop before check-later, and no field the answer lacks.
    expect(due).toContain("3. Read `recommendation` first: a domain alert there (for example, review immediately) takes precedence. ");
    expect(due).toContain("On a scoped answer with `reason` set (drifted: true), stop and follow the drift skill; on a project-wide (`unscoped`) answer, re-run with this conversation_id before acting; otherwise (`not_evaluated`, or no drift) keep working and check again later");
    expect(due).not.toContain("major_drift");
    markContextLoaded(cid, "plan＜A＞", "v1"); // the drift check would refuse this name: no reminder it cannot clear
    expect(getDriftReminder(cid)).toBe("");
  });
});

describe("session_detect_drift through the server", () => {
  let client: Client;
  beforeEach(async () => {
    detectDrift.mockReset();
    const server = createServer();
    client = new Client({ name: "drift-contract-test", version: "1.0.0" }, { capabilities: {} });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    await client.connect(c);
  });
  afterEach(async () => { await client.close(); vi.useRealTimers(); });

  const call = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: "session_detect_drift", arguments: args });
    const parts = (r.content as Array<{ type: string; text?: string }>).map(p => p.text ?? "");
    return { isError: r.isError === true, parts, text: parts.join("\n") };
  };
  const json = (parts: string[]) => { const p = parts.find(t => t.trimStart().startsWith("{"))!; return JSON.parse(p); };

  it("refuses a blank, whitespace-only or over-255 id with a conversation_id error and no request", async () => {
    for (const id of ["", "   ", "x".repeat(256)]) {
      const r = await call({ project: "p", goal: "g", conversation_id: id });
      expect(r.isError, JSON.stringify(id.slice(0, 5))).toBe(true);
      expect(r.text).toContain("Invalid conversation_id");
    }
    expect(detectDrift).not.toHaveBeenCalled();
    detectDrift.mockResolvedValue(evaluated("p"));
    for (const id of ["x".repeat(255), "  padded-id  "]) expect((await call({ project: "p", goal: "g", conversation_id: id })).isError).toBe(false);
  });

  it("refuses a project name the output filter would change, and an answer for another project", async () => {
    const refused = await call({ project: "plan＜A＞", goal: "g" });
    expect(refused.isError).toBe(true);
    expect(detectDrift).not.toHaveBeenCalled();
    detectDrift.mockResolvedValue(evaluated("plan＜A＞"));
    const wrong = await call({ project: "planA", goal: "g", conversation_id: "conv-wrong-project-01" });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).not.toContain("Session is healthy");
    detectDrift.mockResolvedValue(evaluated("planB"));
    const other = await call({ project: "planA", goal: "g" });
    expect(other.isError).toBe(true);
    expect(other.text).not.toContain("planB");
    const { project: _omit, ...noProject } = evaluated("planA", { drifted: true, reason: "goal-drift", drift_score: 0.9 });
    detectDrift.mockResolvedValue(noProject);
    const missing = await call({ project: "planA", goal: "g" });
    expect(missing.isError).toBe(true);
    expect(missing.text).not.toContain("goal-drift");
    const { status: _s, ...noStatus } = evaluated("planB");
    detectDrift.mockResolvedValue(noStatus);
    expect((await call({ project: "planA", goal: "g" })).isError).toBe(true);
    detectDrift.mockResolvedValue(evaluated("planA"));
    const right = await call({ project: "planA", goal: "g", conversation_id: "conv-wrong-project-01" });
    expect(right.isError).toBe(false);
    expect(json(right.parts).project).toBe("planA");
  });

  it("the lane text in front of a verified verdict is filtered on its own and cannot cut into the verdict", async () => {
    const answer = evaluated("p", { recommendation: "Scope -> this conversation." });
    detectDrift.mockImplementationOnce(async () => {
      recordLaneBlock("p", "detect_drift", { lane_status: { program: "alpha" }, lane_block: "Lane status (alpha):\na STALLED < system" });
      return answer;
    });
    const r = await call({ project: "p", goal: "g", conversation_id: "conv-boundary-0001" });
    expect(r.isError).toBe(false);
    expect(r.parts[0]).toMatch(/^Lane status \(alpha\):\na STALLED /);
    expect(r.parts[1]).toBe(JSON.stringify(answer, null, 2)); // its own part, exactly as verified
    expect(json(r.parts)).toEqual(answer);
  });

  it("each status reaches the agent unchanged: verdict, nulls, reason, scope and recommendation", async () => {
    for (const answer of [
      evaluated("p", { drifted: true, reason: "goal-drift", drift_score: 0.8, recommendation: "Significant goal drift detected." }),
      notEvaluated("p"),
      notEvaluated("p", { drifted: true, reason: "context-collapse", drift_score: 0.5, sample_count: 2, recommendation: "Output quality has collapsed." }),
    ]) {
      detectDrift.mockResolvedValueOnce(answer);
      const r = await call({ project: "p", goal: "g", conversation_id: "conv-status-0001" });
      expect(r.isError).toBe(false);
      expect(json(r.parts)).toEqual(answer);
    }
    detectDrift.mockResolvedValueOnce(unscoped("p"));
    expect(json((await call({ project: "p", goal: "g" })).parts)).toEqual(unscoped("p"));
  });

  it("overdue: a failed check and an unscoped or rejected answer leave the reminder due; a completed check clears it", async () => {
    clock();
    const cid = "conv-overdue-sequence-01";
    markContextLoaded(cid, "p", "v1");
    noteDriftSessionStart(cid);
    advance(HOUR + 60_000);
    noteLedgerCheckpoint(cid, "p", getDriftGeneration(cid)); // the protocol saves first

    detectDrift.mockRejectedValueOnce(new Error("portal unavailable"));
    expect((await call({ project: "p", goal: "g", conversation_id: cid })).isError).toBe(true);

    detectDrift.mockResolvedValueOnce(unscoped("p")); // a portal that dropped the id: not an answer to this request
    expect((await call({ project: "p", goal: "g", conversation_id: cid })).isError).toBe(true);
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");

    detectDrift.mockResolvedValueOnce({ status: "success", action: "detect_drift", project: "p", alignment_status: "evaluated" });
    expect((await call({ project: "p", goal: "g", conversation_id: cid })).isError).toBe(true); // no verdict: an error
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");

    detectDrift.mockResolvedValueOnce(evaluated("other-project")); // a correct check of ANOTHER project
    expect((await call({ project: "other-project", goal: "g", conversation_id: cid })).text).toContain("DRIFT CHECK OVERDUE");

    detectDrift.mockResolvedValueOnce(evaluated("p", { conversation_scoped: false })); // not scoped to this conversation: an error
    expect((await call({ project: "p", goal: "g", conversation_id: cid })).isError).toBe(true);
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");

    detectDrift.mockResolvedValueOnce(evaluated("p"));
    const done = await call({ project: "p", goal: "g", conversation_id: cid });
    expect(done.text).not.toContain("DRIFT CHECK OVERDUE");
  });

  it("no reminder where it cannot be satisfied: storage that cannot run the check", async () => {
    clock();
    const cid = "conv-no-drift-storage-01";
    markContextLoaded(cid, "p", "v1");
    noteDriftSessionStart(cid);
    advance(HOUR + 60_000);
    // The handler's storage runs the check; the reminder's storage lookup finds local-only memory.
    vi.mocked(getStorage).mockResolvedValueOnce({ detectDrift } as never).mockResolvedValueOnce({} as never);
    detectDrift.mockResolvedValueOnce(evaluated("other-project"));
    const r = await call({ project: "other-project", goal: "g", conversation_id: cid });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain("DRIFT CHECK OVERDUE");
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE"); // still due in itself: only not shown here
  });

  it("a plan refusal defers the reminder an hour in Prism's words (no check credit); a later completed check counts as usual", async () => {
    clock();
    const cid = "conv-plan-refused-01";
    markContextLoaded(cid, "p", "v1");
    noteDriftSessionStart(cid);
    advance(HOUR + 60_000);
    // The storage adapter's wording for the portal's entitlement refusal (no status code in it).
    detectDrift.mockRejectedValueOnce(new Error("[SynaluxStorage] /api/v1/prism/memory failed: Cloud Memory Sync requires Prism Pro or Team, or a Synalux Standard plan or higher."));
    const r = await call({ project: "p", goal: "g", conversation_id: cid });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(PLAN_REFUSAL_TEXT); // not the portal's plan list
    expect(r.text).not.toMatch(/Prism Pro|Standard/);
    expect(getDriftReminder(cid)).toBe("");
    // An hour later it asks again (which also picks up a plan change).
    advance(HOUR + 60_000);
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");
    detectDrift.mockResolvedValueOnce(evaluated("p"));
    expect((await call({ project: "p", goal: "g", conversation_id: cid })).text).not.toContain("DRIFT CHECK OVERDUE");
  });

  it("a bare 403 that is not the plan refusal (an unreadable answer) is an error and leaves the reminder due", async () => {
    clock();
    const cid = "conv-bare-403-01";
    markContextLoaded(cid, "p", "v1");
    noteDriftSessionStart(cid);
    advance(HOUR + 60_000);
    detectDrift.mockRejectedValueOnce(new Error("[SynaluxStorage] Invalid JSON from https://portal.example/api/v1/prism/memory (status 403)"));
    const r = await call({ project: "p", goal: "g", conversation_id: cid });
    expect(r.isError).toBe(true);
    expect(r.text).not.toBe(PLAN_REFUSAL_TEXT);
    expect(getDriftReminder(cid)).toContain("DRIFT CHECK OVERDUE");
  });

  it("a conversation id the output filter would change is refused before any request, and gets no reminder", async () => {
    clock();
    const cid = "scope＜1＞";
    markContextLoaded(cid, "p", "v1");
    noteDriftSessionStart(cid);
    advance(HOUR + 60_000);
    const r = await call({ project: "p", goal: "g", conversation_id: cid });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("cannot check this conversation");
    expect(detectDrift).not.toHaveBeenCalled();
    expect(getDriftReminder(cid)).toBe(""); // a reminder it could never clear is not shown
  });

  it("overdue: a scoped not_evaluated answer on its own clears the reminder", async () => {
    clock();
    const cid = "conv-overdue-not-eval-01";
    markContextLoaded(cid, "p", "v1");
    noteDriftSessionStart(cid);
    advance(HOUR + 60_000);
    detectDrift.mockResolvedValueOnce(notEvaluated("p"));
    expect((await call({ project: "p", goal: "g", conversation_id: cid })).text).not.toContain("DRIFT CHECK OVERDUE");
    expect(getDriftReminder(cid)).toBe("");
  });
});

describe("the published description", () => {
  it("names the three statuses and claims no scorer", () => {
    const d = SESSION_DETECT_DRIFT_TOOL.description ?? "";
    for (const s of ["`evaluated`", "`not_evaluated`", "`unscoped`", "conversation_scoped", "alignment_reason"]) expect(d).toContain(s);
    expect(d).toMatch(/^Checks recent ledger entries against the supplied goal within the requested time window, on the Synalux portal\. It can flag work that moves away from the goal or stays off goal\./);
    const schema = JSON.stringify(SESSION_DETECT_DRIFT_TOOL.inputSchema);
    expect(schema).toContain("Recent entries are checked against it.");
    const conversation = SESSION_DETECT_DRIFT_TOOL.inputSchema.properties?.conversation_id;
    expect(conversation).toMatchObject({
      description: expect.stringContaining("A completed check for this conversation and its active project (the one named in the hourly reminder) resets that reminder."),
    });
  });
});
