/**
 * session_detect_drift — MCP Tool Handler
 *
 * Thin client: validates the arguments, asks the Synalux portal (POST /api/v1/prism/memory,
 * action=detect_drift), which owns the detection, and returns its answer after checking that it is a
 * drift answer for the project that was asked about.
 */

import { isSessionDetectDriftArgs } from "./sessionMemoryDefinitions.js";
import { getStorage } from "../storage/index.js";
import { isUsableConversationId } from "../session/laneStatus.js";
import { sanitizeMcpOutput } from "../utils/sanitizer.js";
import { debugLog } from "../utils/logger.js";

import type { DriftHandlerResult as DriftResult } from "../session/driftDispatch.js";

const fail = (text: string): DriftResult => ({ content: [{ type: "text", text }], isError: true });
const isText = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const STATUSES = new Set(["evaluated", "not_evaluated", "unscoped"]);

/**
 * Whether a portal answer is a drift answer for this request (an identity check; Synalux computes the verdict and
 * its portal tests pin what it means): the right action and exact project; conversation_scoped equal to whether a
 * conversation id was sent; a status consistent with that scope (unscoped only without an id, evaluated or
 * not_evaluated only with one); any echoed conversation_id equal to the one sent; a drifted value of true, false or
 * null; a non-blank recommendation. A scoped answer (`evaluated`, `not_evaluated`) credits the hourly reminder;
 * `unscoped` never does. Prism sends the id and Synalux scopes the check by it; Prism does not independently verify
 * which conversation was scored.
 */
export function checkDriftAnswer(answer: Record<string, unknown>, project: string, conversationId: string | undefined): { complete: boolean; scoped: boolean } {
  const no = { complete: false, scoped: false };
  const scopedRequest = conversationId !== undefined;
  if (answer.status !== "success" || answer.action !== "detect_drift" || answer.project !== project) return no;
  if (answer.conversation_scoped !== scopedRequest) return no;
  if (answer.conversation_id !== undefined && answer.conversation_id !== conversationId) return no;
  const status = answer.alignment_status;
  if (typeof status !== "string" || !STATUSES.has(status) || (status === "unscoped") === scopedRequest) return no;
  if (!(answer.drifted === true || answer.drifted === false || answer.drifted === null)) return no;
  if (!isText(answer.recommendation)) return no;
  return { complete: true, scoped: scopedRequest };
}

/**
 * The portal's refusal when the account's plan has no cloud memory: the whole sentence, as the storage adapter
 * reports it ("[SynaluxStorage] <path> failed: <sentence>"), in its current and its upcoming wording. Any other
 * error, including another sentence that starts the same way, is a failed check.
 */
const PLAN_REFUSAL_SENTENCES = [
  "Cloud Memory Sync requires Standard plan or higher.",
  "Cloud Memory Sync requires Prism Pro or Team, or a Synalux Standard plan or higher.",
];
export const isPlanRefusal = (message: string) => {
  const sentence = message.match(/^\[SynaluxStorage\] \S+ failed: (.*)$/s)?.[1];
  return sentence !== undefined && PLAN_REFUSAL_SENTENCES.includes(sentence);
};
export const PLAN_REFUSAL_TEXT =
  "session_detect_drift is not available on this account: its plan does not include cloud memory. See /pricing for the plans that do.";

/**
 * Whether a conversation can be drift-checked at all: an id session_detect_drift accepts, which Prism's output
 * filter leaves unchanged so a verdict that echoes it can be shown. The hourly reminder asks only for these.
 */
export const isDriftCheckableConversationId = (id: unknown): id is string =>
  isUsableConversationId(id) && sanitizeMcpOutput(id) === id;

export async function sessionDetectDriftHandler(args: unknown): Promise<DriftResult> {
  const a = (args ?? {}) as Record<string, unknown>;
  if (a.conversation_id !== undefined && !isUsableConversationId(a.conversation_id)) {
    return fail("Invalid conversation_id for session_detect_drift: it must be a non-blank string of at most 255 characters (UTF-16 code units; the id used in session_load_context). Omit it for a project-wide check.");
  }
  if (a.conversation_id !== undefined && !isDriftCheckableConversationId(a.conversation_id)) {
    return fail("session_detect_drift cannot check this conversation: its id contains characters Prism removes from tool output, so a verdict naming it could not be shown unchanged. Omit conversation_id for a project-wide check.");
  }
  if (!isSessionDetectDriftArgs(args)) {
    return fail("Invalid arguments for session_detect_drift. Required: project (string), goal (string). Optional: conversation_id (string), window_hours (number), min_directional_ratio (number), domain.");
  }
  // A verdict must be shown under the exact name it was computed for; Prism's output filter would change this one.
  if (sanitizeMcpOutput(args.project) !== args.project) {
    return fail("session_detect_drift cannot check this project: its name contains characters Prism removes from tool output, so the verdict could be shown under another project's name.");
  }

  try {
    const storage = await getStorage();

    // Only cloud memory (a Synalux account with cloud memory) can run the check; local storage cannot.
    if (typeof (storage as any).detectDrift !== "function") {
      return fail(JSON.stringify({
        status: "error",
        error: "session_detect_drift needs cloud memory: sign in with a Synalux account whose plan includes cloud memory.",
        upgrade_url: "/pricing",
      }));
    }

    // Build extra params for domain-specific signals
    const extra: Record<string, unknown> = {};
    if (args.domain) extra.domain = args.domain;
    if (args.behavior_functions) extra.behavior_functions = args.behavior_functions;
    if (args.contraindications) extra.contraindications = args.contraindications;
    if (args.client_descriptors) extra.client_descriptors = args.client_descriptors;
    if (args.assessment_type) extra.assessment_type = args.assessment_type;

    const result = await (storage as any).detectDrift(
      args.project,
      args.goal,
      args.window_hours,
      args.min_directional_ratio,
      Object.keys(extra).length > 0 ? extra : undefined,
    );

    // The dispatcher prepends the cleaned lane block later: the raw copies would repeat it with the characters the
    // cleaning removes, and lane_paths is for the client's own cache, not for the model.
    // The scoring method is the portal's internal detail; the agent acts on the verdict, not on how it was scored.
    const { lane_block: _block, lane_status: _status, lane_paths: _paths, scorer: _scorer,
      goal_reminder: reminderOwner, ...answer } = (result ?? {}) as Record<string, unknown>;
    // Shown only as a drift answer for exactly this project; anything else is an error, never a verdict.
    if (answer.status !== "success" || answer.action !== "detect_drift" || answer.project !== args.project) {
      return fail(`session_detect_drift: the portal's answer is not a drift answer for "${args.project}"; no verdict is shown.`);
    }
    const text = JSON.stringify(answer, null, 2);
    if (sanitizeMcpOutput(text) !== text) {
      return fail("session_detect_drift: the answer contains text Prism removes from tool output, so it cannot be shown unchanged.");
    }
    const check = checkDriftAnswer(answer, args.project, args.conversation_id);
    // An answer for another scope or status is never shown as a verdict.
    if (!check.complete) {
      return fail(`session_detect_drift: the portal's answer for "${args.project}" is not a drift answer for this project and scope; no verdict is shown. Try again later.`);
    }
    const portalManaged = check.scoped && reminderOwner === "portal" && Object.hasOwn(answer, "goal_revision");
    // A check that could not judge and names no reason still counts; the next reminder line says it gave no verdict.
    const noVerdict = answer.alignment_status === "not_evaluated" && !answer.reason;
    return { content: [{ type: "text", text }], driftCredit: check.scoped && !portalManaged,
      driftPortalManaged: portalManaged, driftProject: args.project, ...(noVerdict ? { driftNoVerdict: true } : {}) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog(`[session_detect_drift] Failed: ${message}`);
    // Only the portal's entitlement refusal means the plan lacks cloud memory (a bare 403 can be anything else). Say
    // so in Prism's words, not the portal's plan list; the dispatcher defers the reminder for an hour, as a check would.
    if (isPlanRefusal(message)) {
      return { ...fail(PLAN_REFUSAL_TEXT), driftUnavailable: true, driftProject: args.project };
    }
    return fail(`Error running drift detection: ${message}`);
  }
}
