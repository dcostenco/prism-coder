/**
 * Session state tracking — in-process hot path with a durable local receipt.
 *
 * This is NOT business logic — it's MCP connection lifecycle state.
 * Business logic (skill routing, budget tranching, content resolution)
 * lives in the Synalux service.
 *
 * What stays here (host lifecycle state, cannot be service-side):
 *   markContextLoaded / requireContextLoaded — write-gate for session tools
 *   noteInferenceForSession — telemetry counter
 *   drift timer — connection-scoped GATE 5 enforcement
 *
 * Receipts. A successful context load writes a receipt to the local config store, keyed by hashes of the
 * conversation and the project (the project name itself is also stored, in plain text, locally). Another Prism
 * process, or this one after a restart, accepts a ledger or handoff save for that exact project while the receipt is
 * wall-fresh (6 h since its last refresh). Receipt expiry uses wall-clock time; a resident session's expiry and the
 * drift reminder use monotonic time. When two writers refresh the same receipt, the last write wins.
 */

import { createHash } from "node:crypto";
import { BOUNDARIES_VERSION as CURRENT_BOUNDARIES_VERSION } from "../boundaries/boundaries.js";
import * as configStorage from "../storage/configStorage.js";
import { sanitizeMcpOutput } from "../utils/sanitizer.js";
import type { SessionContextReceipt } from "../storage/configStorage.js";

interface SessionState {
  contextLoaded: boolean;
  /** Version of the BOUNDARIES_TEXT delivered for the active project. */
  boundariesVersion: string | null;
  /** The active project: the one last loaded explicitly, or accepted from its receipt by a save. */
  project: string | null;
  /** Wall-clock ms of the last activity (informational; receipts carry their own times). */
  lastSeen: number;
  /** Monotonic ms of the last activity: in-process idle expiry uses this, so a wall-clock step cannot end or revive a session. */
  lastActive: number;
  inferenceCalls: number;
  usedCloudCalls: number;
  /** Identifies this session object: a reply to a call started in an earlier, ended session leaves it alone. */
  generation: number;
  /** Counts changes of the active context (explicit loads and receipt switches): a receipt read that sees it change
   *  decides as a race and switches nothing. */
  /** Wall-clock ms written as the active project's receipt `loaded_at`: the latest explicit load, or the accepted
   *  receipt's start; clamped so it is never later than the write that stores it. */
  originWall?: number;
  // GATE 5 drift reminder, per Prism process and in memory. Times are monotonic (performance.now), so a wall-clock
  // jump neither fires nor postpones it.
  /** Monotonic ms of the start of this session's reminder hour: its first load in this process, or, for a session a
   *  receipt recovery created, the receipt's start. Reloads and project switches do not move it. */
  driftStart?: number;
  /** Monotonic ms of the last COMPLETED scoped drift check, per project. The reminder reads the active project's. */
  driftChecks?: Map<string, number>;
  /** Projects whose last completed check gave no verdict (`not_evaluated` with no `reason`): the one-line reminder says so. */
  driftNoVerdict?: Set<string>;
  /** Projects whose current revision's check credit is owned by Portal. */
  portalManagedDrift?: Set<string>;
  /** Monotonic ms of the last plan refusal of the check, per project: defers the reminder an hour, no check credit. */
  driftRefusals?: Map<string, number>;
  /** Epoch ms of the last written ledger entry. A checkpoint, not a drift check: it never silences the reminder. */
  ledgerLastCheckpoint?: number;
}

/** Monotonic milliseconds for elapsed time in this process (idle expiry and the drift reminder). */
const monotonicNow = () => performance.now();
/** A session idle past the TTL in this process has ended. */
const isIdleExpired = (s: SessionState) => monotonicNow() - s.lastActive > SESSION_TTL_MS;
let sessionGeneration = 0;

/** Return type for requireContextLoaded — discriminated union. */
export type GateResult =
  | null                                         // OK — proceed
  | { blocked: true;  error: string }            // hard block — return error to model
  | { blocked: false; warning: string };         // soft advisory — proceed, prepend warning

const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 h — conversation-scoped
const MAX_SESSIONS   = 10_000;
/** A receipt may be at most this far in the future (clock skew between processes). */
const RECEIPT_CLOCK_SKEW_MS = 60_000;

/**
 * The last conversation_id seen via markContextLoaded. getDriftReminder falls back to it only when it is called
 * without an id; the dispatcher shows the reminder only on successful calls whose arguments carry a usable
 * conversation_id.
 */
let lastSeenConversationId: string | undefined;

// JS Map preserves insertion order. Touch-on-access (delete + re-insert) keeps
// the Map ordered LRU-last so eviction can pop the first key in O(1).
const sessions = new Map<string, SessionState>();

function touch(conversationId: string, s: SessionState): void {
  // Re-insert to move this entry to the end of insertion order (most-recently-used).
  sessions.delete(conversationId);
  s.lastSeen = Date.now();
  s.lastActive = monotonicNow();
  sessions.set(conversationId, s);
}

function evictStale(): void {
  for (const [k, v] of sessions) {
    if (isIdleExpired(v)) sessions.delete(k);
  }
  // Hard cap: evict least-recently-used entries (the ones at the front of the Map,
  // because touch() always re-inserts accessed entries at the back). An evicted conversation recovers from its
  // receipt like a restarted process.
  // Guard: use !== undefined (not truthy) so an empty-string key doesn't stall the loop.
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

function newSession(conversationId: string): SessionState {
  const s: SessionState = {
    contextLoaded: false,
    boundariesVersion: null,
    project: null,
    lastSeen: Date.now(),
    lastActive: monotonicNow(),
    inferenceCalls: 0,
    usedCloudCalls: 0,
    generation: ++sessionGeneration,
  };
  sessions.set(conversationId, s);
  if (sessions.size > MAX_SESSIONS) evictStale();
  return s;
}

function getOrInit(conversationId: string): SessionState {
  const s = sessions.get(conversationId);
  // A session idle past the TTL has ended: start a new one rather than carrying its old drift clock forward.
  if (!s || isIdleExpired(s)) {
    if (s) sessions.delete(conversationId);
    return newSession(conversationId);
  }
  // Touch on access — maintains O(1) LRU eviction order in the Map.
  touch(conversationId, s);
  return s;
}

/**
 * Marks the conversation's active project as loaded (the in-memory part of a context load). sessionLoadContextHandler
 * calls registerContextLoaded, which also writes the receipt.
 */
export function markContextLoaded(
  conversationId: string,
  project: string,
  boundariesVersion: string,
): void {
  const s = getOrInit(conversationId);
  s.contextLoaded = true;
  s.project = project;
  s.boundariesVersion = boundariesVersion;
  lastSeenConversationId = conversationId;
}

const ENFORCED = " (Enforced server-side — applies to every host.)";

/**
 * The one remedy every refusal names, so the three variants cannot drift apart
 * and the host instruction blocks (src/contextRecoveryPolicy.ts), the server
 * instructions and the tool descriptions can say the same thing. A block that
 * forbids the call a refusal asks for leaves an agent with no way forward
 * (tests/startup-recovery-contract.test.ts pins every surface).
 */
const CONTEXT_RECOVERY =
  " To recover, call session_load_context with the same project and the same conversation_id you " +
  "passed to this save, then retry the save once. You do not need to repeat session_bootstrap (it " +
  "reloads only the dashboard Auto-Load projects and reprints the startup display). A recovery load " +
  "is not a second startup. If the retry is refused too, stop and tell the user.";

function contextNotLoadedError(project?: string): GateResult {
  const projectNote = project
    ? " the requested project was not loaded for this conversation."
    : " no context is registered for this conversation.";
  return {
    blocked: true,
    error:
      "context_not_loaded:" + projectNote + CONTEXT_RECOVERY +
      " This project-scoped tool needs confirmed working context to act correctly." + ENFORCED,
  };
}

/**
 * A save whose conversation_id is the empty string can never be recovered by
 * "the same conversation_id you passed": the load handler registers nothing for
 * an empty id. Say what is actually wrong and where the real id comes from.
 */
function emptyConversationIdError(): GateResult {
  return {
    blocked: true,
    error:
      "context_not_loaded: conversation_id is empty, so no context can be registered for it." +
      " Pass this conversation's conversation_id (the value on session_bootstrap's <prism_session /> line)," +
      " call session_load_context with that conversation_id and this project, then retry the save once." +
      " If the retry is refused too, stop and tell the user." + ENFORCED,
  };
}

function contextExpiredError(): GateResult {
  return {
    blocked: true,
    error: "context_not_loaded: session expired (6 h TTL)." + CONTEXT_RECOVERY + ENFORCED,
  };
}

/** The soft advisory when the context was loaded with an older BOUNDARIES_VERSION; null when current. */
function boundariesAdvisory(version: string | null): GateResult {
  if (version === null || version === CURRENT_BOUNDARIES_VERSION) return null;
  return {
    blocked: false,
    warning:
      `[advisory] Operating boundaries updated (session loaded v${version}, ` +
      `server now at v${CURRENT_BOUNDARIES_VERSION}). Call session_load_context again ` +
      `to receive the latest boundaries. Proceeding with current write.`,
  };
}

/**
 * Longest project or conversation_id a refusal echoes back. A longer value gets
 * the remedy without a literal call: a clipped value would register the wrong
 * project, and the retry would be refused again.
 */
const MAX_ECHOED_VALUE = 200;

/**
 * Print the literal recovery call, built from the arguments the refused save
 * used, so "the same project and conversation_id" cannot be mistyped or
 * replaced by a host session id. Values are JSON-escaped and echoed whole, only
 * to the caller that just sent them; a value too long to echo gets no call.
 */
function withExactCall(gate: GateResult, conversationId: string, project: string): GateResult {
  if (!gate || !gate.blocked || !conversationId || !project.trim() || !gate.error.endsWith(ENFORCED)) {
    return gate;
  }
  if (project.length > MAX_ECHOED_VALUE || conversationId.length > MAX_ECHOED_VALUE) return gate;
  const call = JSON.stringify({
    project,
    conversation_id: conversationId,
    toolAction: "Reload context",
    toolSummary: "Recover from context_not_loaded",
  });
  return {
    blocked: true,
    error: gate.error.slice(0, -ENFORCED.length) + ` Exact call: session_load_context(${call}).` + ENFORCED,
  };
}

function hashReceiptScope(kind: "conversation" | "project", value: string): string {
  return createHash("sha256").update(`prism-session-${kind}\0${value}`).digest("hex");
}

/**
 * Writes the receipt for (conversation, project) with `last_seen = now` and `loaded_at = min(loadedAt, now)`, best
 * effort: a read-only or damaged config store keeps the in-process path working and logs the degraded recovery.
 * Uses the caller's decision time so receipt and resident timestamps agree even across a wall-clock step.
 */
async function persistContextReceipt(
  conversationId: string,
  project: string,
  boundariesVersion: string,
  loadedAt: number,
  now: number,
): Promise<void> {
  const receipt: SessionContextReceipt = {
    conversationHash: hashReceiptScope("conversation", conversationId),
    projectHash: hashReceiptScope("project", project),
    project,
    boundariesVersion,
    loadedAt,
    lastSeen: now,
  };
  try {
    await configStorage.saveSessionContextReceipt(receipt, now - SESSION_TTL_MS);
  } catch (error) {
    console.error(
      `[sessionContext] Durable context receipt unavailable for project "${project}": ` +
      `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** A receipt for this project whose times are consistent and at most the allowed clock skew in the future. */
function isWellFormedReceipt(receipt: SessionContextReceipt, project: string, now: number): boolean {
  return receipt.project === project &&
    Number.isFinite(receipt.loadedAt) &&
    Number.isFinite(receipt.lastSeen) &&
    receipt.loadedAt > 0 &&
    receipt.loadedAt <= receipt.lastSeen &&
    receipt.lastSeen <= now + RECEIPT_CLOCK_SKEW_MS;
}

/**
 * Registers a successful context load: the project becomes the conversation's active one and its receipt is
 * written with this load's time as its start. The receipt is keyed by hashes of the conversation and project.
 */
export async function registerContextLoaded(
  conversationId: string,
  project: string,
  boundariesVersion: string,
): Promise<void> {
  markContextLoaded(conversationId, project, boundariesVersion);
  noteDriftSessionStart(conversationId);
  const s = sessions.get(conversationId);
  const loadedAt = Date.now();
  if (s) s.originWall = loadedAt;
  await persistContextReceipt(conversationId, project, boundariesVersion, loadedAt, loadedAt);
}

/**
 * Soft gate for handlers that need project context to be CORRECT (not safe).
 *
 * Returns:
 *   null                          — OK, proceed
 *   { blocked: true, error }      — hard block; return the error verbatim to the model
 *   { blocked: false, warning }   — proceed, but prepend the warning to the response
 *                                   (emitted when the session was loaded with an older
 *                                   BOUNDARIES_VERSION — the host should reload context)
 *
 * Fail-closed: unknown or expired session → hard block.
 * Does NOT gate safety. Do not call this from prism_infer.
 */
export function requireContextLoaded(conversationId: string | undefined): GateResult {
  // No conversation_id (undefined) means the caller is using the session-agnostic
  // interface (auto-push host, resource reader, or legacy client). Allow through —
  // the gate is opt-in when a conversation_id is explicitly provided.
  // NOTE: use === undefined, not !conversationId, so that an empty-string ""
  // conversation_id still falls through to the sessions.get() lookup and gets
  // blocked (hard block) instead of silently bypassing the gate.
  if (conversationId === undefined) return null;

  const s = sessions.get(conversationId);

  // Enforce TTL on reads. A session idle 6 h+ is treated as expired even if no write has triggered eviction yet.
  if (s && isIdleExpired(s)) {
    sessions.delete(conversationId);
    return contextExpiredError();
  }

  if (!s || !s.contextLoaded) {
    return contextNotLoadedError();
  }

  // Touch on valid read — maintains LRU order.
  touch(conversationId, s);
  return boundariesAdvisory(s.boundariesVersion);
}

/**
 * Project-scoped gate used by ledger and handoff writes. The active project is accepted from memory; any other
 * project (or a conversation with no resident session, after a restart or in another Prism process) is accepted from
 * a well-formed, wall-fresh receipt for that exact project. Unknown, malformed, expired, and cross-project lookups
 * remain fail-closed.
 */
export async function requireContextLoadedForProject(
  conversationId: string | undefined,
  project: string,
): Promise<GateResult> {
  return (await requireContextLoadedForProjectAt(conversationId, project)).gate;
}

/**
 * The same gate, with the generation of a session this call created itself by receipt recovery (undefined when it
 * created none). A caller's later bookkeeping applies to the session that was live when the call started, or, when
 * there was none, to the one this call created.
 */
export async function requireContextLoadedForProjectAt(
  conversationId: string | undefined,
  project: string,
): Promise<{ gate: GateResult; createdGeneration: number | undefined }> {
  const decision = await evaluateContextGateForProject(conversationId, project);
  const gate = conversationId === undefined ? decision.gate : withExactCall(decision.gate, conversationId, project);
  return { gate, createdGeneration: gate && gate.blocked ? undefined : decision.createdGeneration };
}

/** Accepts the resident session's active project: touch, refresh its receipt, and return its advisory. */
async function acceptFromMemory(conversationId: string, s: SessionState): Promise<GateResult> {
  touch(conversationId, s);
  const project = s.project as string;
  const version = s.boundariesVersion ?? CURRENT_BOUNDARIES_VERSION;
  // Everything this save decides is fixed before the receipt write: a receipt-path save that switches the session to
  // another project during the write must not have its start or version overwritten afterwards. The start is clamped
  // after a backward wall-clock step, and the session keeps the clamped value until the next explicit load.
  const advisory = boundariesAdvisory(s.boundariesVersion);
  const now = Date.now();
  const origin = Math.min(s.originWall ?? now, now);
  s.originWall = origin;
  await persistContextReceipt(conversationId, project, version, origin, now);
  return advisory;
}

async function evaluateContextGateForProject(
  conversationId: string | undefined,
  project: string,
): Promise<{ gate: GateResult; createdGeneration?: number }> {
  if (conversationId === undefined) return { gate: null };
  if (!conversationId) return { gate: emptyConversationIdError() };
  if (!project.trim()) return { gate: contextNotLoadedError(project || undefined) };

  let s = sessions.get(conversationId);
  let refusal: GateResult;
  if (s && isIdleExpired(s)) {
    // The session idled out: it has ended. A wall-fresh receipt can still authorize the save below.
    sessions.delete(conversationId);
    s = undefined;
    refusal = contextExpiredError();
  } else if (!s || !s.contextLoaded) {
    refusal = contextNotLoadedError();
  } else if (s.project === project) {
    return { gate: await acceptFromMemory(conversationId, s) };
  } else {
    refusal = contextNotLoadedError(project);
  }

  // Only switch the active project if the resident session and active project still match at the decision.
  const before = s ? { generation: s.generation, project: s.project } : undefined;
  let receipt: SessionContextReceipt | null = null;
  try {
    receipt = await configStorage.getSessionContextReceipt(
      hashReceiptScope("conversation", conversationId),
      hashReceiptScope("project", project),
    );
  } catch (error) {
    console.error(
      `[sessionContext] Durable context receipt lookup failed for project "${project}": ` +
      `${error instanceof Error ? error.message : String(error)}`,
    );
    // A failed read refuses, whatever was loaded meanwhile.
    return { gate: refusal };
  }

  // Synchronously from here to the decision.
  let cur = sessions.get(conversationId);
  if (cur && isIdleExpired(cur)) {
    sessions.delete(conversationId);
    cur = undefined;
  }
  // The requested project became active during the read (an explicit load, or another save's recovery): accept it
  // from memory with that context's version.
  if (cur && cur.contextLoaded && cur.project === project) {
    return { gate: await acceptFromMemory(conversationId, cur) };
  }
  if (!receipt) return { gate: refusal };

  const now = Date.now();
  if (!isWellFormedReceipt(receipt, project, now)) return { gate: contextNotLoadedError(project) };
  if ((now - receipt.lastSeen) > SESSION_TTL_MS) return { gate: contextExpiredError() };

  const loadedAt = Math.min(receipt.loadedAt, now);
  let createdGeneration: number | undefined;
  if (!cur) {
    // No resident session (restart, another process, eviction, idle expiry): recovery creates one with this
    // project active; its reminder hour continues from the receipt's start.
    const created = newSession(conversationId);
    created.contextLoaded = true;
    created.project = project;
    created.boundariesVersion = receipt.boundariesVersion;
    created.originWall = loadedAt;
    created.driftStart = monotonicNow() - Math.max(0, now - loadedAt);
    lastSeenConversationId = conversationId;
    createdGeneration = created.generation;
  } else if (before && cur.generation === before.generation && cur.project === before.project) {
    // The save's project becomes active without moving the reminder hour. Reloading the same active project
    // during the read does not change this decision.
    cur.contextLoaded = true;
    cur.project = project;
    cur.boundariesVersion = receipt.boundariesVersion;
    cur.originWall = loadedAt;
    touch(conversationId, cur);
    lastSeenConversationId = conversationId;
  }
  // Otherwise the session changed during the read: the receipt authorizes this save, and the session's active
  // project, activity time and reminder hour stay as they are.
  await persistContextReceipt(conversationId, project, receipt.boundariesVersion, loadedAt, now);
  return { gate: boundariesAdvisory(receipt.boundariesVersion), createdGeneration };
}

/** Best-effort telemetry from prism_infer. Never affects a safety decision. */
export function noteInferenceForSession(
  conversationId: string,
  info: { backend: string; usedCloud: boolean },
  generation: number | undefined,
): void {
  // Only update sessions that already exist — don't create ghost stubs for
  // conversations that never called session_bootstrap or session_load_context.
  // Only the session the inference started under: a replacement loaded meanwhile is left alone.
  const s = sessionFor(conversationId, generation);
  if (!s) return;
  s.inferenceCalls += 1;
  if (info.usedCloud) s.usedCloudCalls += 1;
  touch(conversationId, s);
}

/** For metrics / session health checks. */
export function getSessionState(conversationId: string): Readonly<SessionState> | null {
  return sessions.get(conversationId) ?? null;
}

// ─── GATE 5: Server-Side Drift Timer ────────────────────────
// These functions track drift detection timing per conversation so the
// server can inject GATE 5 reminders into tool responses without relying
// on external hooks (guard_on_submit.py). The server is pull-based — it
// can only inject when a tool is called, so we piggyback on every
// prism-mcp tool response when the timer is overdue.

export const DRIFT_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 60 minutes

/** The session if it exists and has not been idle past the TTL; an ended one is removed. */
function liveSession(conversationId: string): SessionState | undefined {
  const s = sessions.get(conversationId);
  if (s && isIdleExpired(s)) {
    sessions.delete(conversationId);
    return undefined;
  }
  return s;
}

/**
 * Called when context is loaded: the first time starts this session's reminder hour in this process; a reload never
 * moves it.
 */
export function noteDriftSessionStart(conversationId: string): void {
  const s = sessions.get(conversationId);
  if (!s) return;
  s.driftStart ??= monotonicNow();
}

/**
 * The generation of the conversation's live session, read without ending an idle-expired one (undefined then, and
 * when there is none), so the gate a caller runs next still reports the expiry. Callers capture it synchronously at
 * entry and pass it back with their bookkeeping, so a reply that arrives after the session ended and was loaded again
 * changes nothing.
 */
export function getDriftGeneration(conversationId: string): number | undefined {
  const s = sessions.get(conversationId);
  return s && !isIdleExpired(s) ? s.generation : undefined;
}

function sessionFor(conversationId: string, generation: number | undefined): SessionState | undefined {
  const s = liveSession(conversationId);
  return s && generation !== undefined && s.generation === generation ? s : undefined;
}

/**
 * Called by the dispatcher after a session_detect_drift answer it verified: a drift answer for the requested
 * project, scoped to this conversation (`evaluated` or `not_evaluated`). Only this resets the reminder, for that
 * project, for an hour.
 */
export function noteCompletedDriftCheck(
  conversationId: string, project: string, generation: number | undefined, noVerdict = false,
): void {
  const s = sessionFor(conversationId, generation);
  if (!s || s.portalManagedDrift?.has(project)) return;
  (s.driftChecks ??= new Map()).set(project, monotonicNow());
  if (noVerdict) (s.driftNoVerdict ??= new Set()).add(project);
  else s.driftNoVerdict?.delete(project);
  touch(conversationId, s);
}

export function notePortalManagedDrift(conversationId: string, project: string, generation: number | undefined): void {
  const s = sessionFor(conversationId, generation);
  if (!s) return;
  (s.portalManagedDrift ??= new Set()).add(project);
  s.driftChecks?.delete(project);
  s.driftNoVerdict?.delete(project);
  s.driftRefusals?.delete(project);
  touch(conversationId, s);
}

export function getPortalManagedDriftProject(conversationId: string): string | undefined {
  const session = liveSession(conversationId);
  const project = session?.project;
  return project && session?.portalManagedDrift?.has(project) ? project : undefined;
}

/**
 * Called by the dispatcher when the account's plan refused session_detect_drift: the reminder for that project
 * waits an hour and then asks again (which also picks up a plan change). It is not a completed check.
 */
export function noteDriftRefusedByPlan(conversationId: string, project: string, generation: number | undefined): void {
  const s = sessionFor(conversationId, generation);
  if (!s || s.portalManagedDrift?.has(project)) return;
  (s.driftRefusals ??= new Map()).set(project, monotonicNow());
  touch(conversationId, s);
}

/**
 * Called on session_save_ledger's write path for the project it wrote. Records the checkpoint; it does not count as
 * a drift check. Applies only to the session the save is bound to (the one live at its entry, or the one its gate
 * created) and only when that project is the session's active one.
 */
export function noteLedgerCheckpoint(conversationId: string, project: string, generation: number | undefined): void {
  const s = sessionFor(conversationId, generation);
  if (!s || s.project !== project) return;
  s.ledgerLastCheckpoint = Date.now();
  touch(conversationId, s);
}

/** The active project as the reminder names it: JSON-quoted, or a generic phrase when too long to echo. */
function reminderProject(project: string): string {
  return project.length > MAX_ECHOED_VALUE ? "the active project" : `project ${JSON.stringify(project)}`;
}

/** Longest project name the one-line reminder echoes, so the line stays short. */
const MAX_LINE_PROJECT = 60;

/**
 * The project as the one-line reminder names it. That line is added after the output filter, so a name that could open
 * a tag, break the line or hide text is not echoed at all.
 */
function lineProject(project: string): string {
  return project.length > MAX_LINE_PROJECT || /[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(project)
    ? "the active project" : JSON.stringify(project);
}

/**
 * What is overdue for the session, or null: due once its reminder hour has run and an hour has passed since the last
 * completed check (or plan refusal) of the active project. Both forms of the reminder come from this one decision.
 */
function overdueDrift(conversationId: string | undefined) {
  const effectiveId = conversationId || lastSeenConversationId;
  if (!effectiveId) return null;

  const s = liveSession(effectiveId);
  if (!s || !s.contextLoaded || s.driftStart === undefined) return null;
  // No reminder it cannot clear: a project the drift check refuses (blank, or changed by the output filter), or a
  // conversation id the filter would change (a verdict echoing it could not be shown).
  if (!s.project || !s.project.trim() || sanitizeMcpOutput(s.project) !== s.project) return null;
  if (sanitizeMcpOutput(effectiveId) !== effectiveId) return null;

  const now = monotonicNow();
  const sessionAge = now - s.driftStart;
  if (sessionAge < DRIFT_CHECK_INTERVAL_MS) return null;
  const lastCheck = s.driftChecks?.get(s.project);
  const lastRefusal = s.driftRefusals?.get(s.project);
  const last = Math.max(lastCheck ?? -Infinity, lastRefusal ?? -Infinity);
  if (Number.isFinite(last) && now - last < DRIFT_CHECK_INTERVAL_MS) return null;

  return {
    project: s.project,
    minutesSinceStart: Math.round(sessionAge / 60_000),
    minutesSinceLast: Number.isFinite(last) ? Math.round((now - last) / 60_000) : undefined,
    noVerdict: s.driftNoVerdict?.has(s.project) === true,
  };
}

/**
 * The GATE 5 drift reminder, or "" when none is due (see overdueDrift). Shown on the next eligible successful tool
 * response, where the check can be satisfied. It names the project it is for.
 */
export function getDriftReminder(conversationId: string | undefined): string {
  const due = overdueDrift(conversationId);
  if (!due) return "";

  const since = due.minutesSinceLast !== undefined
    ? `${due.minutesSinceLast} min since the last check or plan refusal, context loaded ${due.minutesSinceStart} min ago`
    : `${due.minutesSinceStart} min since context load`;
  const target = reminderProject(due.project);
  return (
    `\n\n[⏰ GATE 5 — DRIFT CHECK OVERDUE for ${target} (${since})]\n` +
    `Long-session drift protocol requires action NOW:\n` +
    `1. Call session_save_ledger for the project you are working in — snapshot current state\n` +
    `2. Call session_detect_drift for ${target} with this conversation_id and the current goal\n` +
    `3. Read \`recommendation\` first: a domain alert there (for example, review immediately) takes precedence. ` +
    `On a scoped answer with \`reason\` set (drifted: true), stop and follow the drift skill; on a project-wide ` +
    `(\`unscoped\`) answer, re-run with this conversation_id before acting; otherwise (\`not_evaluated\`, or no ` +
    `drift) keep working and check again later\n` +
    `This check is MANDATORY every 60 minutes. Do not skip.`
  );
}

/**
 * The same reminder as one line, or "" when none is due. It goes first in an answer the agent reads, where the block
 * at the end can be cut off or unread, so the command comes early and the project name last.
 */
export function getDriftLine(conversationId: string): string {
  const due = overdueDrift(conversationId);
  if (!due) return "";
  const note = due.noVerdict ? "; last check: no verdict" : "";
  return `[DRIFT CHECK OVERDUE, ${due.minutesSinceLast ?? due.minutesSinceStart} min${note}] ` +
    "Now call session_save_ledger, then session_detect_drift with this conversation_id and the user's original goal. " +
    `Project: ${lineProject(due.project)}`;
}

// ─── Calls that reach no tracked conversation ───────────────
// A call that carries no id, or one with no live session, gets no reminder at all. One clock per process (monotonic)
// lets such a run of calls say so, at most hourly.

export const UNTRACKED_DRIFT_LINE = "[Drift is not tracked for this call. Call session_save_ledger with the conversation_id " +
  "from session_bootstrap; if it is refused, follow the refusal.]";

/** Monotonic ms of the first untracked call, or of the last time the line was shown; unset while calls are tracked. */
let untrackedSince: number | undefined;

/**
 * Records one tool call and returns whether the untracked line is due. A call with a live session is tracked and clears
 * the clock, as a successful bootstrap or load does (`loaded`). A call is untracked when its id has no live session, or
 * when it has no id although this process has loaded a conversation.
 */
export function noteDriftCall(conversationId: string | undefined, loaded = false): boolean {
  if (loaded || (conversationId !== undefined && getDriftGeneration(conversationId) !== undefined)) {
    untrackedSince = undefined;
    return false;
  }
  if (conversationId === undefined && lastSeenConversationId === undefined) return false;
  const now = monotonicNow();
  untrackedSince ??= now;
  return now - untrackedSince >= DRIFT_CHECK_INTERVAL_MS;
}

/** Showing the untracked line, and nothing else, restarts its clock. */
export function noteUntrackedLineShown(): void {
  untrackedSince = monotonicNow();
}
