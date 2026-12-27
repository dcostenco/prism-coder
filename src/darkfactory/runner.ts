/**
 * Dark Factory Background Runner (v7.3)
 *
 * Non-blocking background loop that:
 *   1. On startup: marks stale RUNNING pipelines as FAILED ("Unexpected Server Termination")
 *   2. On each tick: picks up RUNNING pipelines and advances their step
 *   3. Executes the PLAN → EXECUTE → VERIFY → iterate cycle
 *   4. Pulses heartbeat during LLM execution
 *   5. Sweeps for zombie pipelines (lapsed heartbeats)
 *   6. Emits experience events on completion/failure
 *
 * CRITICAL: This module MUST NOT block the MCP event loop.
 *   - Uses setInterval (not while-true) to yield between ticks
 *   - All errors are caught — crashes never propagate to the MCP server
 *   - Only ONE pipeline step executes per tick (sequential, not parallel)
 *
 * CRITICAL: All logging MUST use console.error() (stderr).
 *   Using console.log() (stdout) will corrupt the MCP JSON-RPC stream.
 */

import { getStorage } from '../storage/index.js';
import { SqliteStorage } from '../storage/sqlite.js';
import type { PipelineState, PipelineStatus, StorageBackend } from '../storage/interface.js';
import type { PipelineSpec, DarkFactoryStep, IterationResult, ExecutionStepResult, ActionPayload, ContractPayload, EvaluationPayload } from './schema.js';
import { VALID_ACTION_TYPES } from './schema.js';
import { SafetyController } from './safetyController.js';
import { invokeClawAgent } from './clawInvocation.js';
import { PRISM_DARK_FACTORY_POLL_MS, PRISM_DARK_FACTORY_MAX_RUNTIME_MS, PRISM_USER_ID, PRISM_VERIFICATION_LAYERS, PRISM_VERIFICATION_DEFAULT_SEVERITY } from '../config.js';
import { debugLog } from '../utils/logger.js';
import { executeActions } from './actionExecutor.js';
import { keepStart, keepTail } from './outputTail.js';
import path from 'path';
import fs from 'fs';
import * as crypto from 'crypto';
import { Gatekeeper } from '../verification/gatekeeper.js';
import { VerificationRunner } from '../verification/runner.js';
import { computeRubricHash, type ValidationResult, type VerificationConfig, type VerificationHarness, type VerificationResult } from '../verification/schema.js';
import { VerificationGateError } from '../errors.js';
import { registerPipelineAuthority, isPipelineAuthorized, claimPipelineLease, readPipelineRecord, FACTORY_LEASE_RENEW_MS, STOPPED_ON_SERVER, type PipelineRecord } from './executionAuthority.js';
import { claimFactoryPoll, readFactoryPollSnapshot, DEFAULT_FACTORY_LEASE_MS } from '../storage/configStorage.js';

type ExecutionLease = NonNullable<Awaited<ReturnType<typeof claimPipelineLease>>>;
const LEASED_STORAGE_WRITES = new Set(['savePipeline', 'saveVerificationHarness', 'saveVerificationRun']);

async function locallyAuthorized(pipeline: PipelineState, backend: StorageBackend): Promise<boolean> {
  if (await isPipelineAuthorized(pipeline)) return true;
  // Existing local SQLite queues already belong to this machine. Remote
  // rows require a receipt created by the local start handler.
  if (backend instanceof SqliteStorage && pipeline.status === 'PENDING') {
    await registerPipelineAuthority(pipeline);
    return true;
  }
  return false;
}

/** Interval handle for graceful shutdown */
let runnerInterval: ReturnType<typeof setInterval> | null = null;

/** The next try of a start whose storage was not available: after one poll interval, then the pause doubles. */
let startTimer: ReturnType<typeof setTimeout> | null = null;
const START_RETRY_MAX_MS = 5 * 60_000;

/** Tracks whether the runner is currently processing a tick (prevents overlap) */
let tickInProgress = false;
let startupRecoveryPending = true;
const DISCOVERY_FOLLOW_INTERVAL_MS = 25;
// Saved text keeps its end, where a test run reports what failed.
const NOTES_LIMIT = 15_999;
const FAILURE_LIMIT = 4_000;
// The harness reports after the test output and must leave it its room (FAILED_OUTPUT in actionExecutor.ts).
const CHECKS_LIMIT = 480;
const CHECKS_SHOWN = 3;
// The executor gives up a command when its liveness check takes 5 seconds, so the runner has to stop waiting before that.
const STATUS_READ_TIMEOUT_MS = 4_000;

const isOpen = (status: PipelineStatus) => status === 'PENDING' || status === 'RUNNING';
const isStopped = (status: PipelineStatus) => status === 'ABORTED' || status === 'FAILED';

function failureText(prefix: string, detail: string): string {
  return prefix + keepTail(detail, FAILURE_LIMIT - prefix.length);
}

/** Names the failed checks, the ones that stopped the run first. A critical check that was skipped counts as failed. */
function failedCheckList({ severity_gate, assertion_results }: VerificationResult): string {
  const failed = [...new Set([...severity_gate.failed_assertions, ...assertion_results.filter(a => !a.passed && !a.skipped)])];
  const shown = failed.slice(0, CHECKS_SHOWN).map((check, _index, { length }) => {
    const reason = check.error ?? check.skip_reason;
    return `\n- ${keepStart(`${check.id}: ${check.description}${reason ? ` (${reason})` : ''}`, Math.floor(CHECKS_LIMIT / length))}`;
  });
  return shown.join('') + (failed.length > CHECKS_SHOWN ? `\n- and ${failed.length - CHECKS_SHOWN} more` : '');
}

// ─── What the server is asked and told ───────────────────────
// The local record says how far a job is. The server shows the job and can stop it, nothing else.

/** The job's row on the server now: null if there is none, undefined if there is no usable answer. */
async function readServerRow(pipeline: PipelineState): Promise<PipelineState | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const row = await Promise.race([
      getStorage().then(storage => storage.getPipeline(pipeline.id, pipeline.user_id)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('no answer in time')), STATUS_READ_TIMEOUT_MS); }),
    ]);
    if (row && row.id !== pipeline.id) throw new Error('the answer is for another job');
    return row;
  } catch (error) {
    console.error(`[DarkFactory] Status read failed for pipeline ${pipeline.id}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Asked while a step changes files or runs the test command. Only an explicit stop counts; a failed read does not. */
async function mayContinue(pipeline: PipelineState, lease: ExecutionLease): Promise<boolean> {
  if (!runnerInterval || !(await lease.isHeld())) return false;
  const row = await readServerRow(pipeline);
  // A stop counts from the first time it is seen, whatever the server says a moment later.
  if (row && isStopped(row.status)) {
    await endStoppedJob(lease, pipeline, row.status);
    return false;
  }
  return !!runnerInterval && await lease.isHeld();
}

async function endStoppedJob(lease: ExecutionLease, job: PipelineState, status: PipelineStatus): Promise<void> {
  // A lost lease records nothing, so its recovery mark has to stay.
  if (!(await lease.isHeld())) return;
  await lease.record({ ...job, status, error: STOPPED_ON_SERVER });
  await lease.acknowledgeRecovery();
  // The job is over: without its lease, every later lease check stops the step.
  await lease.release();
}

/** The job has ended here and is still open on the server: send the end on the server's own row. */
async function sendEnd(backend: StorageBackend, row: PipelineState, end: PipelineRecord): Promise<void> {
  try {
    await backend.savePipeline({ ...row, status: end.status, current_step: end.current_step, error: end.error });
  } catch (error) {
    console.error(`[DarkFactory] Could not send the end of pipeline ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ─── Startup Initialization ──────────────────────────────────

/**
 * Called once during server startup after storage is warm.
 * Marks any stale RUNNING pipelines as FAILED — they were orphaned
 * by a previous server crash or OOM event.
 */
async function recoverStalePipelines(storage: StorageBackend, runningPipelines?: PipelineState[]): Promise<void> {
  try {
    runningPipelines ??= await storage.listPipelines(undefined, 'RUNNING', PRISM_USER_ID);

    if (runningPipelines.length === 0) {
      debugLog('[DarkFactory] No stale pipelines found on startup.');
      return;
    }

    debugLog(`[DarkFactory] Checking ${runningPipelines.length} RUNNING pipeline(s) for locally authorized recovery.`);

    for (const pipeline of runningPipelines) {
      if (!(await locallyAuthorized(pipeline, storage))) continue;
      const lease = await claimPipelineLease(pipeline);
      if (!lease) continue;
      try {
        const live = await storage.getPipeline(pipeline.id, pipeline.user_id);
        if (!live || live.id !== pipeline.id || live.status !== 'RUNNING' || !(await isPipelineAuthorized(live))) continue;
        if (!lease.reclaimed && !SafetyController.isHeartbeatLapsed(live)) continue;
        if (!(await lease.isHeld())) continue;
        const error = 'Unexpected Server Termination: pipeline was RUNNING when server restarted.';
        // An ended record is left to the main loop, which sends its end. An open one ends before the server is told.
        const record = await readPipelineRecord(live.id);
        if (record && !(isOpen(record.status) && await lease.record({ ...record, status: 'FAILED', error }))) continue;
        await storage.savePipeline({
          ...live,
          status: 'FAILED',
          error,
          current_step: record?.current_step ?? pipeline.current_step,
        });
        pipeline.status = 'FAILED';
        await lease.acknowledgeRecovery();
        debugLog(`[DarkFactory] Pipeline ${pipeline.id} marked FAILED (was RUNNING on restart).`);
      } catch (err) {
        // Status guard may fire if pipeline was already ABORTED/COMPLETED
        // by a concurrent process — safe to ignore.
        console.error(`[DarkFactory] Failed to recover pipeline ${pipeline.id}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        await lease.release();
      }
    }
  } catch (err) {
    console.error(`[DarkFactory] Startup recovery failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── Heartbeat ─────────────────────────────────────────────────

/**
 * Pulse the heartbeat timestamp for a running pipeline.
 * Called periodically during LLM execution to prove liveness.
 * This is intentionally cheap — just a timestamp update.
 */
async function pulseHeartbeat(pipelineId: string, userId: string, lease: ExecutionLease): Promise<void> {
  try {
    if (!(await lease.isHeld())) return;
    const storage = await getStorage();
    const pipeline = await storage.getPipeline(pipelineId, userId);
    if (!pipeline || pipeline.status !== 'RUNNING') return;

    await storage.savePipeline({
      ...pipeline,
      last_heartbeat: new Date().toISOString(),
    });
  } catch {
    // Heartbeat failures are non-fatal — the zombie sweep will catch it
  }
}

/**
 * Creates a heartbeat interval that pulses every 15 seconds during execution.
 * Returns a cleanup function to stop the interval.
 */
function startHeartbeatInterval(pipelineId: string, userId: string, lease: ExecutionLease): () => void {
  const interval = setInterval(() => {
    pulseHeartbeat(pipelineId, userId, lease).catch(() => {});
  }, 15_000);

  return () => clearInterval(interval);
}

// ─── Zombie Sweep ─────────────────────────────────────────────

/**
 * Find RUNNING pipelines whose heartbeat has lapsed and mark them FAILED.
 * This catches pipelines where the LLM call silently hung or the runner
 * crashed mid-execution without updating status.
 */
async function sweepZombies(storage: StorageBackend, running: PipelineState[]): Promise<void> {
  try {
    for (const pipeline of running) {
      if (pipeline.status !== 'RUNNING') continue;
      if (SafetyController.isHeartbeatLapsed(pipeline)) {
        if (!(await locallyAuthorized(pipeline, storage))) continue;
        const lease = await claimPipelineLease(pipeline);
        if (!lease) continue;
        debugLog(`[DarkFactory] Zombie detected: pipeline ${pipeline.id} heartbeat lapsed.`);

        let endedHere = false;
        try {
          const live = await storage.getPipeline(pipeline.id, pipeline.user_id);
          if (!live || live.id !== pipeline.id || live.status !== 'RUNNING' || !SafetyController.isHeartbeatLapsed(live) || !(await lease.isHeld())) continue;
          const error = `Zombie pipeline: no heartbeat for ${SafetyController.HEARTBEAT_TIMEOUT_MS / 1000}s.`;
          const record = await readPipelineRecord(live.id);
          if (record) {
            if (!(isOpen(record.status) && await lease.record({ ...record, status: 'FAILED', error }))) continue;
            endedHere = true;
          }
          await storage.savePipeline({
            ...live,
            status: 'FAILED',
            error,
            current_step: record?.current_step ?? live.current_step,
          });
          endedHere = true;
          pipeline.status = 'FAILED';
          await lease.acknowledgeRecovery();
        } catch {
          // Status guard may fire — pipeline was already terminated
        } finally {
          await lease.release();
        }

        // Emit failure experience event
        if (endedHere) await emitExperienceEvent(pipeline, 'failure', 'Pipeline zombie-swept due to heartbeat lapse.');
      }
    }
  } catch (err) {
    console.error(`[DarkFactory] Zombie sweep failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── Experience Event Emission ─────────────────────────────────

/**
 * Emit a structured experience event to the session ledger.
 * This feeds the ML routing system (v7.2) so future pipelines benefit
 * from past success/failure patterns.
 */
async function emitExperienceEvent(
  pipeline: PipelineState,
  eventType: 'success' | 'failure',
  outcome: string
): Promise<void> {
  try {
    // A job that was stopped in the meantime has not failed.
    const end = eventType === 'failure' && await readPipelineRecord(pipeline.id).catch(() => null);
    if (end && end.status !== 'FAILED') return;
    const storage = await getStorage();
    const spec: PipelineSpec = JSON.parse(pipeline.spec);

    const summary = `[${eventType.toUpperCase()}] Dark Factory pipeline ${pipeline.id} → ${spec.objective.slice(0, 100)} → ${outcome.slice(0, 200)}`;

    // Use saveLedger directly (same pattern as sessionSaveExperienceHandler)
    await storage.saveLedger({
      project: pipeline.project,
      conversation_id: `dark-factory-${pipeline.id}`,
      user_id: pipeline.user_id,
      event_type: eventType,
      summary,
      decisions: [
        `Context: Dark Factory autonomous pipeline`,
        `Action: ${spec.objective.slice(0, 200)}`,
        `Outcome: ${outcome.slice(0, 200)}`,
        `Iterations: ${pipeline.iteration}`,
        `Final Step: ${pipeline.current_step}`,
      ],
      keywords: ['dark-factory', 'autonomous', eventType, pipeline.project],
      importance: eventType === 'failure' ? 1 : 0,
    });

    debugLog(`[DarkFactory] Experience event emitted: ${eventType} for pipeline ${pipeline.id}`);
  } catch (err) {
    // Experience events are advisory — never block execution
    console.error(`[DarkFactory] Experience event failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── EXECUTE Output Parsing ────────────────────────────────────

/**
 * Defensively parse raw LLM output into an ExecutionStepResult.
 *
 * The LLM is instructed to return pure JSON, but in practice may:
 *   - Wrap JSON in markdown code fences (```json ... ```)
 *   - Include preamble text before the JSON ("Here's my output:\n{...}")
 *   - Include trailing commentary after the JSON
 *
 * Extraction strategy (ordered from most to least precise):
 *   1. Try raw input as-is (pure JSON)
 *   2. Strip markdown code fences and try the inner content
 *   3. Extract first { ... last } and try as JSON (brace extraction)
 *   4. Give up — return parse error
 *
 * After successful JSON parse, validates shape:
 *   - Root must be an object with `actions` array
 *   - Each action must have a valid ActionType and non-empty targetPath
 *
 * Returns { parsed, error } — exactly one will be non-null.
 *
 * @internal Exported for unit testing only. Not part of the public API.
 */
function extractJsonFromLlmOutput(raw: string): { json: string | null; error: string | null } {
  if (!raw || typeof raw !== 'string' || raw.trim() === '') {
    return { json: null, error: 'JSON Parse Error: empty or non-string input' };
  }

  const cleaned = raw.trim();
  let jsonCandidate: string | null = null;

  if (cleaned.startsWith('{')) {
    jsonCandidate = cleaned;
  }
  if (!jsonCandidate) {
    const fenceMatch = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
    if (fenceMatch) {
      jsonCandidate = fenceMatch[1].trim();
    }
  }
  if (!jsonCandidate) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      jsonCandidate = cleaned.slice(firstBrace, lastBrace + 1);
    }
  }

  if (!jsonCandidate) {
    return { json: null, error: 'JSON Parse Error: no JSON object found in LLM output' };
  }
  return { json: jsonCandidate, error: null };
}

export function parseExecuteOutput(raw: string): { parsed: ExecutionStepResult | null; error: string | null } {
  const ext = extractJsonFromLlmOutput(raw);
  if (ext.error || !ext.json) return { parsed: null, error: ext.error };

  let parsed: unknown;
  try {
    parsed = JSON.parse(ext.json);
  } catch {
    return { parsed: null, error: 'JSON Parse Error: LLM output is not valid JSON' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { parsed: null, error: 'Shape Error: output is not a JSON object' };
  }

  if (!Array.isArray((parsed as any).actions)) {
    return { parsed: null, error: 'Shape Error: output missing required "actions" array' };
  }

  const result = parsed as ExecutionStepResult;

  for (let i = 0; i < result.actions.length; i++) {
    const action = result.actions[i];
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      return { parsed: null, error: `Shape Error: actions[${i}] is not an object` };
    }
    if (!action.type || !VALID_ACTION_TYPES.includes(action.type as any)) {
      return { parsed: null, error: `Shape Error: actions[${i}].type "${action.type}" is not a valid ActionType` };
    }
    if (!action.targetPath || typeof action.targetPath !== 'string' || action.targetPath.trim() === '') {
      return { parsed: null, error: `Shape Error: actions[${i}].targetPath is empty or missing` };
    }
  }

  return { parsed: result, error: null };
}

export function parseContractOutput(raw: string): { parsed: ContractPayload | null; error: string | null } {
  const ext = extractJsonFromLlmOutput(raw);
  if (ext.error || !ext.json) return { parsed: null, error: ext.error };

  let parsed: unknown;
  try {
    parsed = JSON.parse(ext.json);
  } catch {
    return { parsed: null, error: 'JSON Parse Error: LLM output is not valid JSON' };
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as any).criteria)) {
    return { parsed: null, error: 'Shape Error: output missing required "criteria" array' };
  }

  // Validate each criterion element has the required string fields
  for (let i = 0; i < (parsed as any).criteria.length; i++) {
    const c = (parsed as any).criteria[i];
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || typeof c.description !== 'string') {
      return { parsed: null, error: `Shape Error: criteria[${i}] must have string "id" and "description"` };
    }
  }

  return { parsed: parsed as ContractPayload, error: null };
}

export function parseEvaluationOutput(raw: string): { parsed: EvaluationPayload | null; error: string | null } {
  const ext = extractJsonFromLlmOutput(raw);
  if (ext.error || !ext.json) return { parsed: null, error: ext.error };

  let parsed: unknown;
  try {
    parsed = JSON.parse(ext.json);
  } catch {
    return { parsed: null, error: 'JSON Parse Error: LLM output is not valid JSON' };
  }

  if (!parsed || typeof parsed !== 'object' || typeof (parsed as any).pass !== 'boolean') {
    return { parsed: null, error: 'Shape Error: output missing required "pass" boolean' };
  }

  const p = parsed as any;
  if (p.findings !== undefined) {
    if (!Array.isArray(p.findings)) {
      return { parsed: null, error: 'Shape Error: "findings" must be an array when present' };
    }
    // Fix #3: Each failing finding must supply an evidence object so the
    // Evaluator cannot submit bare severity claims without evidence pointers.
    for (let i = 0; i < p.findings.length; i++) {
      const f = p.findings[i];
      if (!f || typeof f !== 'object') {
        return { parsed: null, error: `Shape Error: findings[${i}] must be an object` };
      }
      if (f.pass_fail === false && (!f.evidence || typeof f.evidence !== 'object')) {
        return { parsed: null, error: `Shape Error: findings[${i}] is missing required "evidence" object for failure` };
      }
    }
  }

  return { parsed: parsed as EvaluationPayload, error: null };
}

// ─── Step Execution ────────────────────────────────────────────

/**
 * Execute a single step of the pipeline.
 * Returns an IterationResult with success/failure status.
 *
 * v7.3.1: EXECUTE steps are parsed as structured JSON. Malformed output
 * or out-of-scope actions cause immediate step failure (fail closed).
 * The `scopeViolation` field on the result signals the runner to
 * terminate the entire pipeline (not just the step).
 */
async function executeStep(
  pipeline: PipelineState,
  spec: PipelineSpec,
  lease: ExecutionLease
): Promise<IterationResult & { scopeViolation?: string }> {
  const stepStart = new Date().toISOString();
  const step = pipeline.current_step as DarkFactoryStep;

  debugLog(`[DarkFactory] Executing step=${step} iter=${pipeline.iteration} pipeline=${pipeline.id}`);

  // VERIFY has already decided the outcome, so closing the run needs no model.
  // A failure still on record means no later VERIFY passed: it cannot complete.
  if (step === 'FINALIZE') {
    return {
      iteration: pipeline.iteration,
      step,
      started_at: stepStart,
      completed_at: stepStart,
      success: !pipeline.error,
      notes: pipeline.error || undefined,
    };
  }

  // Start heartbeat pulse during LLM execution
  const stopHeartbeat = startHeartbeatInterval(pipeline.id, pipeline.user_id, lease);

  try {
    // All steps use the Claw invocation wrapper which applies:
    // - SafetyController boundary prompt
    // - BYOM model override
    // - Timeout enforcement
    const { success, resultText } = await invokeClawAgent(spec, pipeline);

    // For non-JSON steps, return as-is (free-form text)
    if (step !== 'EXECUTE' && step !== 'PLAN_CONTRACT' && step !== 'EVALUATE') {
      return {
        iteration: pipeline.iteration,
        step,
        started_at: stepStart,
        completed_at: new Date().toISOString(),
        success,
        // Never empty: the notes of the step before would then stand in for this step's answer.
        notes: resultText.slice(0, 2000) || '(no output)',
      };
    }

    if (!success) {
      // LLM invocation itself failed (timeout, error, etc.)
      return {
        iteration: pipeline.iteration,
        step,
        started_at: stepStart,
        completed_at: new Date().toISOString(),
        success: false,
        notes: `LLM invocation failed: ${resultText.slice(0, 500)}`,
      };
    }

    // Parse appropriate JSON output depending on step
    if (step === 'PLAN_CONTRACT') {
      const { parsed, error: parseError } = parseContractOutput(resultText);
      if (parseError || !parsed) {
        debugLog(`[DarkFactory] PLAN_CONTRACT output parse failure: ${parseError}`);
        return {
          iteration: pipeline.iteration,
          step,
          started_at: stepStart,
          completed_at: new Date().toISOString(),
          success: false,
          notes: parseError || 'Unknown parse error',
        };
      }
      
      return {
        iteration: pipeline.iteration,
        step,
        started_at: stepStart,
        completed_at: new Date().toISOString(),
        success: true,
        notes: `Contract accepted with ${parsed.criteria.length} criteria.`,
        contractPayload: parsed, // Passthrough for runner to write to disk
      } as any;
    }
    
    if (step === 'EVALUATE') {
      const { parsed, error: parseError } = parseEvaluationOutput(resultText);
      if (parseError || !parsed) {
        debugLog(`[DarkFactory] EVALUATE output parse failure: ${parseError}`);
        return {
          iteration: pipeline.iteration,
          step,
          started_at: stepStart,
          completed_at: new Date().toISOString(),
          success: false,
          notes: parseError || 'Unknown parse error',
        };
      }
      
      // Fix #2: Serialize findings array into notes so the Generator's retry
      // prompt receives the full line-by-line critique, not just a summary string.
      const findingsText = parsed.findings && parsed.findings.length > 0
        ? '\nFindings:\n' + parsed.findings.map((f: any) =>
            `- [${f.severity}] Criterion ${f.criterion_id}: ${
              f.evidence?.description || 'Failed'
            } (${f.evidence?.file || 'unknown'}:${f.evidence?.line ?? '?'})`
          ).join('\n')
        : '';

      return {
        iteration: pipeline.iteration,
        step,
        started_at: stepStart,
        completed_at: new Date().toISOString(),
        success: parsed.pass,
        notes: (parsed.notes || `Evaluation complete: ${parsed.pass ? 'PASS' : 'FAIL'}`) + findingsText,
        evaluationPayload: parsed, // Passthrough for orchestrator logic
      } as any;
    }

    // EXECUTE
    const { parsed, error: parseError } = parseExecuteOutput(resultText);

    if (parseError || !parsed) {
      debugLog(`[DarkFactory] EXECUTE output parse failure: ${parseError}`);
      return {
        iteration: pipeline.iteration,
        step,
        started_at: stepStart,
        completed_at: new Date().toISOString(),
        success: false,
        notes: parseError || 'Unknown parse error',
      };
    }

    // Empty actions array is valid (LLM decided nothing needs doing)
    if (parsed.actions.length === 0) {
      return {
        iteration: pipeline.iteration,
        step,
        started_at: stepStart,
        completed_at: new Date().toISOString(),
        success: true,
        notes: parsed.notes || 'No actions taken',
      };
    }

    // Validate ALL actions are within scope BEFORE any execution
    const scopeError = SafetyController.validateActionsInScope(parsed.actions, spec);
    if (scopeError) {
      debugLog(`[DarkFactory] EXECUTE scope violation: ${scopeError}`);
      return {
        iteration: pipeline.iteration,
        step,
        started_at: stepStart,
        completed_at: new Date().toISOString(),
        success: false,
        notes: `Scope Violation: ${scopeError}`,
        scopeViolation: scopeError,
      };
    }

    let observations: string[];
    try {
      observations = await executeActions(parsed.actions, spec, () => mayContinue(pipeline, lease),
        async () => !!runnerInterval && await lease.isHeld());
    } catch (error) {
      return { iteration: pipeline.iteration, step, started_at: stepStart, completed_at: new Date().toISOString(), success: false, notes: String(error instanceof Error ? error.message : error) };
    }
    return {
      iteration: pipeline.iteration,
      step,
      started_at: stepStart,
      completed_at: new Date().toISOString(),
      success: true,
      notes: `${parsed.notes || `Executed ${parsed.actions.length} action(s) successfully`}\n${observations.join('\n')}`,
    };
  } finally {
    stopHeartbeat();
  }
}

// ─── Main Tick ─────────────────────────────────────────────────

/**
 * A single tick of the runner loop. Picks up one RUNNING pipeline
 * and advances it by one step.
 *
 * Design: Sequential execution (one pipeline per tick) to prevent
 * resource starvation. The poll interval (default 30s) determines throughput.
 */
async function runnerTick(): Promise<void> {
  // Guard: prevent overlapping ticks if a previous LLM call runs long
  if (tickInProgress) {
    debugLog('[DarkFactory] Tick skipped — previous tick still in progress.');
    return;
  }

  tickInProgress = true;
  let lease: ExecutionLease | null = null;
  let renewalInterval: ReturnType<typeof setInterval> | undefined;

  try {
    const backend = await getStorage();
    const poll = backend.factoryPollScope
      ? await claimFactoryPoll(backend.factoryPollScope, PRISM_DARK_FACTORY_POLL_MS)
      : null;
    let candidates: PipelineState[] = [];
    let selected: { row: PipelineState; record: PipelineRecord } | undefined;
    if (backend.factoryPollScope && !poll) {
      // Followers may execute from shared discovery results. Discovery ownership
      // must never become an execution gate for another authorized host window.
      const deadline = Date.now() + DEFAULT_FACTORY_LEASE_MS;
      let snapshot = await readFactoryPollSnapshot(backend.factoryPollScope);
      while (snapshot.scanning && snapshot.candidates.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, DISCOVERY_FOLLOW_INTERVAL_MS));
        snapshot = await readFactoryPollSnapshot(backend.factoryPollScope);
      }
      candidates = snapshot.candidates;
    } else {
      const pollRenewal = poll ? setInterval(() => {
        void poll.renew().catch(error => console.error(`[DarkFactory] Discovery lease renewal failed: ${error instanceof Error ? error.message : String(error)}`));
      }, FACTORY_LEASE_RENEW_MS) : undefined;
      pollRenewal?.unref();
      let discoveryOutcome: 'idle' | 'busy' | 'failed' = 'failed';
      try {
        const running = await backend.listPipelines(undefined, 'RUNNING', PRISM_USER_ID);
        if (startupRecoveryPending) {
          await recoverStalePipelines(backend, running);
          startupRecoveryPending = false;
        }
        await sweepZombies(backend, running);
        const discovered = [
          ...await backend.listPipelines(undefined, 'PENDING', PRISM_USER_ID), ...running.filter(p => p.status === 'RUNNING'),
        ].sort((a,b) => Date.parse(a.updated_at) - Date.parse(b.updated_at));
        // Persist only work already authorized on this machine, never foreign specs.
        for (const candidate of discovered) {
          if (await locallyAuthorized(candidate, backend)) candidates.push(candidate);
        }
        discoveryOutcome = candidates.length ? 'busy' : 'idle';
      } catch (error) {
        if (!backend.factoryPollScope) throw error;
        console.error(`[DarkFactory] Discovery scan failed: ${error instanceof Error ? error.message : String(error)}`);
        // A failed queue read must not strand active work whose hint is already
        // local. The execution loop still checks authority, leases and live state.
        candidates = (await readFactoryPollSnapshot(backend.factoryPollScope)).candidates;
      } finally {
        if (pollRenewal) clearInterval(pollRenewal);
        try { await poll?.finish(discoveryOutcome, Date.now(), candidates); }
        catch (error) {
          // Discovery bookkeeping cannot discard work already found this tick.
          // An unreleased discovery lease remains fenced and expires normally.
          console.error(`[DarkFactory] Discovery result persistence failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    for (const candidate of candidates) {
      if (!(await locallyAuthorized(candidate, backend))) continue;
      lease = await claimPipelineLease(candidate);
      if (!lease) continue;
      const candidateLease = lease;
      renewalInterval = setInterval(() => { void candidateLease.renew().catch(error => {
        console.error(`[DarkFactory] Execution lease renewal failed: ${error instanceof Error ? error.message : String(error)}`);
      }); }, FACTORY_LEASE_RENEW_MS);
      renewalInterval.unref();
      const live = await backend.getPipeline(candidate.id, candidate.user_id);
      // The row must be the claimed job, as it was approved on this computer.
      if (live && live.id === candidate.id && await isPipelineAuthorized(live)) {
        let record = await readPipelineRecord(live.id);
        // An older version wrote the receipt alone. Only a job that has not begun is taken over.
        if (!record && live.status === 'PENDING') {
          await registerPipelineAuthority({ id: live.id, project: live.project, user_id: live.user_id, started_at: live.started_at, spec: live.spec });
          record = await readPipelineRecord(live.id);
        }
        if (isStopped(live.status)) {
          await endStoppedJob(candidateLease, { ...live, ...record }, live.status);
        } else if (record && isOpen(live.status)) {
          if (isOpen(record.status)) {
            selected = { row: live, record };
            break;
          }
          await sendEnd(backend, live, record);
        }
      }
      clearInterval(renewalInterval);
      renewalInterval = undefined;
      await candidateLease.release();
      lease = null;
    }
    if (!selected || !lease) return;
    const heldLease = lease;
    const pipeline: PipelineState = { ...selected.row, ...selected.record };
    const serverStatus = selected.row.status;
    let rowRemoved = false;
    // Every persisted lifecycle/verification write must retain this process's
    // authority. File actions and the test command check the same lease below.
    const storage = new Proxy(backend, { get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (!LEASED_STORAGE_WRITES.has(String(key))) return value.bind(target);
      return async (...args: unknown[]) => {
        if (!(await heldLease.isHeld()) || !(await isPipelineAuthorized(pipeline))) throw new Error('Factory execution lease lost');
        if (key === 'savePipeline') {
          // Record first: if it refuses, nothing is saved anywhere.
          if (!(await heldLease.record(args[0] as PipelineState))) throw new Error('Factory execution lease lost');
          // The store would insert a removed row again.
          return rowRemoved ? undefined : Reflect.apply(value, target, args);
        }
        try {
          return await Reflect.apply(value, target, args);
        } catch (error) {
          // This error reaches the notes, which the model reads: keep the server's text out.
          console.error(`[DarkFactory] ${String(key)} failed: ${error instanceof Error ? error.message : String(error)}`);
          throw new Error('The verification result could not be saved.');
        }
      };
    } });
    if (heldLease.reclaimed && (pipeline.status === 'RUNNING' || serverStatus === 'RUNNING')) {
      await storage.savePipeline({ ...pipeline, status:'FAILED', error:'Execution owner was lost; refusing to replay an unfinished step.' });
      await heldLease.acknowledgeRecovery();
      return;
    }
    if (pipeline.status === 'PENDING' || serverStatus === 'PENDING') {
      // The one save that goes to the server first, so a PENDING record always means that nothing has run.
      if (!(await heldLease.isHeld())) return;
      if (heldLease.reclaimed) await heldLease.acknowledgeRecovery();
      pipeline.status = 'RUNNING';
      await backend.savePipeline({ ...pipeline });
      if (!(await heldLease.record(pipeline))) return;
      const promoted = await backend.getPipeline(pipeline.id, pipeline.user_id);
      // The row was read again: it must still be the approved job.
      if (!promoted || promoted.id !== pipeline.id || promoted.status !== 'RUNNING' || !(await isPipelineAuthorized(promoted))) return;
      pipeline.updated_at = promoted.updated_at;
      pipeline.last_heartbeat = promoted.last_heartbeat;
    }

    // Poison Pill Guard: Parse spec with localized error handling.
    // If a pipeline has corrupt/invalid JSON in its spec column,
    // we MUST mark it FAILED immediately. Otherwise the runner will
    // re-fetch the same broken pipeline every tick (infinite loop).
    let spec: PipelineSpec;
    try {
      spec = JSON.parse(pipeline.spec);
    } catch (parseErr) {
      debugLog(`[DarkFactory] Pipeline ${pipeline.id} has invalid spec JSON — marking FAILED.`);
      try {
        await storage.savePipeline({
          ...pipeline,
          status: 'FAILED',
          error: `Invalid spec JSON: ${parseErr instanceof Error ? parseErr.message : 'parse error'}`,
        });
      } catch {
        // Status guard — already terminated
      }
      return;
    }

    // Safety check: wall-clock runtime exceeded?
    if (SafetyController.isRuntimeExceeded(pipeline)) {
      debugLog(`[DarkFactory] Pipeline ${pipeline.id} exceeded max runtime — aborting.`);

      try {
        await storage.savePipeline({
          ...pipeline,
          status: 'FAILED',
          error: `Pipeline exceeded maximum runtime (${PRISM_DARK_FACTORY_MAX_RUNTIME_MS}ms). Aborted by safety controller.`,
        });
      } catch {
        // Status guard — already terminated
      }

      await emitExperienceEvent(pipeline, 'failure', 'Exceeded maximum runtime.');
      return;
    }

    // Safety check: runtime path-scope enforcement
    // Validates that the working directory exists and is a real path.
    // isPathWithinScope() is called later during actual file operations,
    // but we gate-check the workspace root here to fail fast.
    if (spec.workingDirectory) {
      const resolvedDir = path.resolve(spec.workingDirectory);
      if (!fs.existsSync(resolvedDir)) {
        debugLog(`[DarkFactory] Pipeline ${pipeline.id} working directory does not exist: ${spec.workingDirectory}`);
        try {
          await storage.savePipeline({
            ...pipeline,
            status: 'FAILED',
            error: `Working directory does not exist: ${spec.workingDirectory}`,
          });
        } catch { /* Status guard */ }
        await emitExperienceEvent(pipeline, 'failure', `Working directory not found: ${spec.workingDirectory}`);
        return;
      }

      // Verify path scope — prevents path traversal attacks where
      // a crafted spec.workingDirectory escapes the intended scope.
      if (!SafetyController.isPathWithinScope(resolvedDir, spec)) {
        debugLog(`[DarkFactory] Pipeline ${pipeline.id} working directory out of scope: ${spec.workingDirectory}`);
        try {
          await storage.savePipeline({
            ...pipeline,
            status: 'FAILED',
            error: `Working directory out of permitted scope: ${spec.workingDirectory}`,
          });
        } catch { /* Status guard */ }
        await emitExperienceEvent(pipeline, 'failure', `Path scope violation: ${spec.workingDirectory}`);
        return;
      }
    }

    // Safety check: iteration limit exceeded?
    if (!SafetyController.validateIterationLimit(pipeline.iteration, spec)) {
      debugLog(`[DarkFactory] Pipeline ${pipeline.id} exceeded iteration limit — aborting.`);

      try {
        await storage.savePipeline({
          ...pipeline,
          status: 'FAILED',
          error: `Pipeline exceeded max iterations (${spec.maxIterations}). Aborted by safety controller.`,
        });
      } catch {
        // Status guard
      }

      await emitExperienceEvent(pipeline, 'failure', `Exceeded max iterations (${spec.maxIterations}).`);
      return;
    }

    // Execute the current step
    const result = await executeStep(pipeline, spec, heldLease);
    if (!(await heldLease.isHeld())) return;

    // Heartbeat pulses persist their own optimistic version while the model runs.
    // Re-read after stopping the pulse; never carry a step result across a stop.
    // The lease keeps other runners out, so nothing else in the row is compared.
    const afterStep = await readServerRow(pipeline);
    if (afterStep && isStopped(afterStep.status)) {
      debugLog(`[DarkFactory] Step result discarded for ${pipeline.id}: pipeline was stopped.`);
      await endStoppedJob(heldLease, pipeline, afterStep.status);
      return;
    }
    if (afterStep?.status === 'RUNNING') {
      pipeline.updated_at = afterStep.updated_at;
      pipeline.last_heartbeat = afterStep.last_heartbeat;
    }
    rowRemoved = afterStep === null;
    if (!(await heldLease.isHeld())) return;

    // v7.3.1: Scope violation in EXECUTE step → immediate pipeline termination
    if ('scopeViolation' in result && result.scopeViolation) {
      debugLog(`[DarkFactory] Pipeline ${pipeline.id} terminated: scope violation in EXECUTE step.`);

      try {
        await storage.savePipeline({
          ...pipeline,
          status: 'FAILED',
          error: failureText('Scope violation during EXECUTE: ', result.scopeViolation),
        });
      } catch { /* Status guard */ }

      await emitExperienceEvent(pipeline, 'failure', `Scope violation: ${result.scopeViolation}`);
      return;
    }

    const currentStep = pipeline.current_step as DarkFactoryStep;
    if (currentStep === 'VERIFY') {
      if (!spec.testCommand) {
        result.success = false;
        result.notes = 'Deterministic verification requires spec.testCommand.';
      } else try {
        const verificationNotes = await executeActions([{ type: 'RUN_TEST', targetPath: '.', command: spec.testCommand }], spec,
          () => mayContinue(pipeline, heldLease), async () => !!runnerInterval && await heldLease.isHeld());
        result.notes = `${result.notes || ''}\n${verificationNotes.join('\n')}`;
        result.success = true;
      } catch (error) {
        // A stop is not a failed test.
        if (!(await mayContinue(pipeline, heldLease))) return;
        result.success = false;
        result.notes = `Deterministic verification failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    // ── Phase 4: Verification Pipeline Orchestrator ──
    if (currentStep === 'VERIFY' && spec.workingDirectory) {
      const harnessPath = path.join(path.resolve(spec.workingDirectory), 'verification_harness.json');
      if (fs.existsSync(harnessPath)) {
        let failedChecks = '';
        try {
          const rawHarness = fs.readFileSync(harnessPath, 'utf8');
          const harnessData = JSON.parse(rawHarness);

          // GAP-5 fix: Persist the harness so CLI drift detection works for DarkFactory runs
          const minPassRate = harnessData.min_pass_rate ?? 1;
          const rubricHash = computeRubricHash(harnessData.tests, minPassRate);
          const harness: VerificationHarness = {
            ...harnessData,
            project: pipeline.project,
            conversation_id: `dark-factory-${pipeline.id}`,
            created_at: pipeline.started_at,
            rubric_hash: rubricHash,
            min_pass_rate: minPassRate,
          };
          await storage.saveVerificationHarness(harness, pipeline.user_id);

          // GAP-2 fix: Build VerificationConfig from env vars so PRISM_VERIFICATION_LAYERS
          // and PRISM_VERIFICATION_DEFAULT_SEVERITY are respected in DarkFactory pipelines
          const vConfig: VerificationConfig = {
            enabled: true,
            layers: PRISM_VERIFICATION_LAYERS,
            default_severity: PRISM_VERIFICATION_DEFAULT_SEVERITY,
          };
          const verificationResult = await VerificationRunner.runSuite(rawHarness, {
            harness,
            layers: PRISM_VERIFICATION_LAYERS,
            config: vConfig,
          });
          failedChecks = failedCheckList(verificationResult);

          const coverageScore = verificationResult.total > 0 ? (verificationResult.total - verificationResult.skipped_count) / verificationResult.total : 0;
          const executedCount = verificationResult.total - verificationResult.skipped_count;
          const passRate = executedCount > 0 ? verificationResult.passed_count / executedCount : 0;

          // GAP-4 fix: Use proper ValidationResult type instead of `any`
          const valResult: ValidationResult = {
            id: crypto.randomUUID(),
            rubric_hash: rubricHash,
            project: pipeline.project,
            conversation_id: `dark-factory-${pipeline.id}`,
            run_at: new Date().toISOString(),
            passed: passRate >= minPassRate && verificationResult.severity_gate.action !== "abort",
            pass_rate: passRate,
            critical_failures: verificationResult.severity_gate.failed_assertions.length,
            coverage_score: coverageScore,
            result_json: JSON.stringify(verificationResult),
            gate_action: verificationResult.severity_gate.action,
            gate_override: false,
          };
          
          await storage.saveVerificationRun(valResult, pipeline.user_id);
          const { canContinue, validatedResult } = Gatekeeper.executeGate(valResult);

          // GAP-3 fix: Emit verification experience event for ML routing feedback
          try {
            const confidenceScore = Math.round(passRate * 100);
            await storage.saveLedger({
              project: pipeline.project,
              conversation_id: `dark-factory-${pipeline.id}`,
              user_id: pipeline.user_id,
              event_type: 'validation_result',
              summary: `[VERIFY] ${verificationResult.passed_count}/${verificationResult.total} passed (gate: ${verificationResult.severity_gate.action})`,
              keywords: ['dark-factory', 'verification', pipeline.project],
              importance: verificationResult.severity_gate.action === 'abort' ? 2 : 0,
              confidence_score: confidenceScore,
            });
          } catch { /* experience events are advisory — never block execution */ }

          if (!canContinue) {
             result.success = false;
             result.notes = (result.notes ? result.notes + '\n\n' : '') + `[GATE BLOCKED] Pipeline verification runner failed the security gate.${failedChecks}`;
          } else {
             result.success = result.success && validatedResult.passed;
             // Without this the carried failure would read as the passing test output.
             if (!validatedResult.passed) result.notes = `${result.notes ?? ''}\n[GATE] Verification harness did not pass.${failedChecks}`;
          }
        } catch (err: any) {
          if (err instanceof VerificationGateError) {
            debugLog(`[DarkFactory] Pipeline ${pipeline.id} ABORTED by Verification Gate.`);
            try {
              await storage.savePipeline({
                ...pipeline,
                status: 'FAILED',
                error: failureText('[GATE ABORT] ', `${result.notes ?? ''}\n${err.message}${failedChecks}`),
              });
            } catch { /* Status guard */ }
            await emitExperienceEvent(pipeline, 'failure', `[GATE ABORT] ${err.message}`);
            return;
          } else {
            console.error(`[DarkFactory] Verification harness crash: ${err.message}`);
            result.success = false;
            result.notes = `${result.notes ?? ''}\n[GATE CRASH] Verification suite failed to execute: ${keepStart(String(err.message), CHECKS_LIMIT)}`;
          }
        }
      }
    }

    if (currentStep === 'PLAN_CONTRACT' && spec.workingDirectory && result.success && (result as any).contractPayload) {
      const contractPath = path.join(path.resolve(spec.workingDirectory), 'contract_rubric.json');
      // A new file takes the name over, so a link of this name is replaced and never followed, on every system.
      const newPath = `${contractPath}.${crypto.randomUUID()}`;
      try {
        fs.writeFileSync(newPath, JSON.stringify((result as any).contractPayload, null, 2), { encoding: 'utf8', flag: 'wx' });
        fs.renameSync(newPath, contractPath);
        debugLog(`[DarkFactory] contract_rubric.json written to ${contractPath}`);
      } catch (writeErr: any) {
        // Disk/permissions error — fail the pipeline immediately so it doesn't
        // loop on PLAN_CONTRACT forever (each tick would re-attempt the write).
        debugLog(`[DarkFactory] Failed to write contract_rubric.json: ${writeErr.message}`);
        try { fs.rmSync(newPath, { force: true }); } catch { /* the job fails with the first error */ }
        try {
          await storage.savePipeline({
            ...pipeline,
            status: 'FAILED',
            error: `PLAN_CONTRACT failed: could not write contract_rubric.json — ${writeErr.message}`,
          });
        } catch { /* status guard */ }
        await emitExperienceEvent(pipeline, 'failure', `contract_rubric.json write failed: ${writeErr.message}`);
        return;
      }
    }

    if (currentStep === 'EVALUATE' && (result as any).evaluationPayload) {
      // Emit ML learning event for evaluation outcome.
      // Using 'learning' (valid LedgerEntry event type) rather than
      // a non-existent 'evaluation_result' to avoid runtime cast issues.
      try {
        await storage.saveLedger({
          project: pipeline.project,
          conversation_id: `dark-factory-${pipeline.id}`,
          user_id: pipeline.user_id,
          event_type: 'learning',
          summary: `[EVALUATE] ${result.success ? 'PASS' : 'FAIL'} on iter ${pipeline.iteration} rev ${pipeline.eval_revisions ?? 0}`,
          keywords: ['dark-factory', 'evaluation', pipeline.project],
          importance: result.success ? 3 : 1,
          confidence_score: result.success ? 90 : 50,
        });
      } catch { /* advisory — never block execution */ }
    }

    // ─── Determine plan_viable from evaluation payload ───
    // Default to false (conservative): a parse failure or missing payload means
    // we don't know if the plan is viable, so escalate to PLAN re-planning
    // rather than burning eval_revisions on more EXECUTE retries.
    let evalPlanViable = false;
    if (currentStep === 'EVALUATE' && (result as any).evaluationPayload) {
      // plan_viable defaults false if null/missing (same conservative principle)
      evalPlanViable = (result as any).evaluationPayload.plan_viable ?? false;
    }

    const nextStepInfo = SafetyController.getNextStep(
      pipeline,
      spec,
      result.success,
      evalPlanViable
    );

    if (nextStepInfo === null || currentStep === 'FINALIZE') {
      // Pipeline complete — determine final status
      const finalStatus: PipelineStatus = result.success ? 'COMPLETED' : 'FAILED';
      const finalError = result.success ? null : failureText(`Pipeline ended at step=${currentStep}: `, result.notes ?? '');

      try {
        await storage.savePipeline({
          ...pipeline,
          status: finalStatus,
          current_step: 'FINALIZE',
          error: finalError,
          last_heartbeat: new Date().toISOString(),
        });
      } catch (err) {
        // Kill switch: if savePipeline throws "Cannot update pipeline... already ABORTED",
        // someone externally killed this pipeline. Respect the kill.
        if (err instanceof Error && err.message.includes('Cannot update pipeline')) {
          debugLog(`[DarkFactory] Kill switch activated for pipeline ${pipeline.id}: ${err.message}`);
          return;
        }
        // Once the record holds the end, only the server missed it: a later tick sends it.
        if ((await readPipelineRecord(pipeline.id))?.status !== finalStatus) throw err;
        console.error(`[DarkFactory] Final save failed for pipeline ${pipeline.id}: ${err instanceof Error ? err.message : String(err)}`);
      }

      await emitExperienceEvent(
        { ...pipeline, status: finalStatus, current_step: 'FINALIZE' },
        result.success ? 'success' : 'failure',
        result.success
          ? `Pipeline completed successfully after ${pipeline.iteration} iteration(s).`
          : `Pipeline failed at step=${currentStep}: ${result.notes?.slice(0, 200)}`
      );

      debugLog(`[DarkFactory] Pipeline ${pipeline.id} finished: ${finalStatus}`);
    } else {
      try {
        const updatedPayload = currentStep === 'PLAN_CONTRACT' && (result as any).contractPayload 
          ? (result as any).contractPayload 
          : pipeline.contract_payload;
        // Forward the most informative notes available:
        // EXECUTE notes = what the generator did
        // EVALUATE notes = what the evaluator found
        // Other steps: preserve existing notes
        const updatedNotes = result.notes || pipeline.notes;

        await storage.savePipeline({
          ...pipeline,
          current_step: nextStepInfo.step,
          iteration: nextStepInfo.iteration,
          eval_revisions: nextStepInfo.eval_revisions,
          last_heartbeat: new Date().toISOString(),
          contract_payload: updatedPayload,
          notes: updatedNotes && keepTail(updatedNotes, NOTES_LIMIT),
          // What VERIFY found travels with the run until a later VERIFY passes.
          ...(currentStep === 'VERIFY' && { error: result.success ? null : keepTail(result.notes ?? '', FAILURE_LIMIT) }),
        });
      } catch (err) {
        // Kill switch detection
        if (err instanceof Error && err.message.includes('Cannot update pipeline')) {
          debugLog(`[DarkFactory] Kill switch activated for pipeline ${pipeline.id}: ${err.message}`);
          return;
        }
        throw err;
      }

      debugLog(`[DarkFactory] Pipeline ${pipeline.id} advanced: ${currentStep} → ${nextStepInfo.step} (iter ${nextStepInfo.iteration}, rev ${nextStepInfo.eval_revisions ?? 0})`);
    }
  } catch (err) {
    // Top-level catch: NEVER let runner errors crash the MCP server
    console.error(`[DarkFactory] Runner tick error (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (renewalInterval) clearInterval(renewalInterval);
    if (lease) await lease.release().catch(error => {
      console.error(`[DarkFactory] Execution lease release failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    tickInProgress = false;
  }
}

// ─── Public API ────────────────────────────────────────────────

/**
 * Start the Dark Factory background runner.
 * Called once during server startup, after storage is warm.
 *
 * This function:
 *   1. Recovers stale pipelines from a previous crash
 *   2. Starts the continuous poll loop (non-blocking setInterval)
 *
 * The runner is designed to be invisible to the MCP client.
 * It never blocks tool calls or resource requests.
 */
export async function startDarkFactoryRunner(retryMs = PRISM_DARK_FACTORY_POLL_MS): Promise<void> {
  debugLog(`[DarkFactory] Starting background runner (poll interval: ${PRISM_DARK_FACTORY_POLL_MS}ms)`);

  // Remote recovery participates in shared discovery instead of issuing one
  // startup request per host window. Local queues retain immediate recovery.
  startTimer = null;
  let backend: StorageBackend;
  try {
    backend = await getStorage();
  } catch (err) {
    // For example while Synalux refuses the sign-in: the storage never guesses
    // a plan. Everything else of the server works, so only this start waits.
    const waitMs = Math.min(retryMs, START_RETRY_MAX_MS);
    console.error(`[DarkFactory] Start failed, next try in ${Math.round(waitMs / 1000)} s: ${err instanceof Error ? err.message : String(err)}`);
    startTimer = setTimeout(() => {
      startDarkFactoryRunner(waitMs * 2).catch(failed => {
        console.error(`[DarkFactory] Startup failed (non-fatal): ${failed instanceof Error ? failed.message : String(failed)}`);
      });
    }, waitMs);
    startTimer.unref?.();
    return;
  }
  startupRecoveryPending = true;
  if (!backend.factoryPollScope) {
    await recoverStalePipelines(backend);
    startupRecoveryPending = false;
  }

  // Phase 2: Start the continuous poll loop
  // setInterval ensures we yield to the event loop between ticks
  runnerInterval = setInterval(() => {
    runnerTick().catch(err => {
      console.error(`[DarkFactory] Unhandled tick error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, PRISM_DARK_FACTORY_POLL_MS);

  // Prevent the interval from keeping the process alive if MCP client disconnects
  if (runnerInterval && typeof runnerInterval.unref === 'function') {
    runnerInterval.unref();
  }

  debugLog('[DarkFactory] Background runner started.');
}

/**
 * Stop the Dark Factory background runner.
 * Called during graceful shutdown.
 */
export function stopDarkFactoryRunner(): void {
  if (startTimer) {
    clearTimeout(startTimer);
    startTimer = null;
  }
  if (runnerInterval) {
    clearInterval(runnerInterval);
    runnerInterval = null;
    debugLog('[DarkFactory] Background runner stopped.');
  }
}
