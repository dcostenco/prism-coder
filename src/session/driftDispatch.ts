/**
 * The dispatcher's steps for the hourly drift reminder: it runs session_detect_drift and records its effect for the
 * session that was live when the call started, and it places the one-line form of the reminder in an answer.
 */

import {
  DRIFT_CHECK_INTERVAL_MS, getDriftGeneration, getDriftReminder, getPortalManagedDriftProject,
  noteCompletedDriftCheck, noteDriftRefusedByPlan, notePortalManagedDrift,
} from "./sessionContext.js";

/** What the drift handler returns, including the dispatcher-only fields this step consumes and removes. */
export interface DriftHandlerResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  driftCredit?: boolean;
  driftPortalManaged?: boolean;
  driftNoVerdict?: boolean;
  driftUnavailable?: boolean;
  driftProject?: string;
  [key: string]: unknown;
}

/**
 * Captures the session generation synchronously at entry (before the handler's first await), then runs the
 * handler. Only a verified drift answer for this project, scoped to this conversation, credits the reminder; a plan
 * refusal defers it an hour. Both apply only to the session that was live at entry, so a reply that arrives after
 * the session ended and was loaded again changes nothing. Returns the result without the dispatcher-only fields.
 */
export async function dispatchDriftCheck(
  args: unknown,
  handler: (args: unknown) => Promise<DriftHandlerResult>,
): Promise<DriftHandlerResult> {
  const cid = (args as Record<string, unknown> | null | undefined)?.conversation_id;
  const generation = typeof cid === "string" ? getDriftGeneration(cid) : undefined;
  const drift = await handler(args);
  if (drift.driftPortalManaged === true && !drift.isError && typeof cid === "string" && typeof drift.driftProject === "string") {
    notePortalManagedDrift(cid, drift.driftProject, generation);
  }
  if (drift.driftCredit === true && !drift.isError && typeof cid === "string" && typeof drift.driftProject === "string") {
    noteCompletedDriftCheck(cid, drift.driftProject, generation, drift.driftNoVerdict === true);
  }
  if (drift.driftUnavailable === true && typeof cid === "string" && typeof drift.driftProject === "string") {
    noteDriftRefusedByPlan(cid, drift.driftProject, generation);
  }
  delete drift.driftUnavailable;
  delete drift.driftCredit;
  delete drift.driftPortalManaged;
  delete drift.driftNoVerdict;
  delete drift.driftProject;
  return drift;
}

/** The only tools whose answers carry the one-line reminder. Every other answer, the JSON ones among them, is left as it is. */
export const DRIFT_LINE_TOOLS = new Set([
  "session_save_ledger", "session_save_handoff", "session_load_context", "prism_infer", "session_route_prompt",
]);

/**
 * Puts the line first in the answer's first text, and for a prism_infer inference result also as the first structured
 * key, for a host that shows only that half. Returns whether it was added; every failure leaves the answer as it was.
 * Call it after the output filter: joined before it, a tag-like name in the line could get text of the answer removed.
 */
export function addDriftLine(
  tool: string,
  result: { content?: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown>; isError?: boolean } | undefined,
  line: string,
): boolean {
  try {
    if (!line || !result || result.isError || !DRIFT_LINE_TOOLS.has(tool)) return false;
    const structured = result.structuredContent;
    // Only a host-task packet has a `status`: the host approves it as it is, under a closed schema.
    if (structured && "status" in structured) return false;
    const first = result.content?.[0];
    if (first?.type !== "text" || typeof first.text !== "string") return false;
    first.text = `${line}\n${first.text}`;
    if (structured) result.structuredContent = { drift_reminder: line, ...structured };
    return true;
  } catch {
    return false;
  }
}

/** Portal-managed credit is consulted on memory calls only and is never cached. */
export async function resolveDriftReminder(
  conversationId: string,
  readState?: (project: string, conversationId: string) => Promise<{ checkedAt: string | null }>,
): Promise<string> {
  const reminder = getDriftReminder(conversationId);
  const project = reminder ? getPortalManagedDriftProject(conversationId) : undefined;
  if (!project) return reminder;
  if (!readState) return "";

  const generation = getDriftGeneration(conversationId);
  try {
    const { checkedAt } = await readState(project, conversationId);
    if (getDriftGeneration(conversationId) === generation &&
        getPortalManagedDriftProject(conversationId) === project &&
        hasFreshDriftCredit(checkedAt, Date.now(), DRIFT_CHECK_INTERVAL_MS)) return "";
  } catch { /* A failed read cannot suppress a due reminder. */ }
  return getDriftReminder(conversationId);
}

export function hasFreshDriftCredit(checkedAt: string | null, nowMs: number, intervalMs: number): boolean {
  if (checkedAt === null) {
    return false;
  }

  const checkedMs = Date.parse(checkedAt);

  if (!Number.isFinite(checkedMs)) {
    return false;
  }

  const ageMs = nowMs - checkedMs;

  return ageMs >= 0 && ageMs < intervalMs;
}
