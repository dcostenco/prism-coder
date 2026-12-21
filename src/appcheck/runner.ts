/**
 * prism_app_check runner. One runner per Prism process = one session. For each call
 * it validates and binds the request (or replays the compare_to run), launches the installed browser, executes the
 * spec, closes the browser, correlates the observed publication (acceptance), computes identity, records the run and
 * the binding's initial run, and decides the repair verdict. Raw observations stay in a session evidence directory
 * that is deleted on exit; only the run record leaves, through report.ts.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PUBLICATION_HEADER, PUBLICATIONS_PATH, type AcceptanceState } from "./acceptance.js";
import { CONFIGS, digestOf, executeSpec, launchInstalledBrowser, type Channel, type ConfigId, type ExecResult, type LaunchFn } from "./engine.js";
import type { RawRun } from "./report.js";
import { repairVerdict, type Binding, type Publication, type RunRecord, type RunVerdict } from "./repairVerdict.js";
import { specDigest } from "./specDigest.js";
import { validateSpec, validateTarget, type Spec } from "./specPolicy.js";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "./limits.js";

const BROWSER_CLOSE_MS = 5_000;
const PUBLICATIONS_FETCH_MS = 5_000;

export interface CheckInput { origin?: unknown; start?: unknown; spec?: unknown; config?: unknown; compare_to?: unknown; timeout_ms?: unknown }
/** `reason` and `evidence_error` stay local: report.ts builds the host's output by allow-list. */
export type RunOutput = RawRun & { reason: string | null; evidence_error: boolean };
type Stored = { record: RunRecord; spec: Spec; startBodies: Record<string, string> };
type FetchPublications = (origin: string, deadlineAt: number, signal?: AbortSignal) => Promise<unknown>;

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const sleepUnref = (ms: number) => new Promise<void>(r => { setTimeout(r, ms).unref(); });
/** A baseline belongs to one target, test, config and executor: a browser or engine update needs a new baseline. */
const keyOf = (b: Binding) => [b.origin, b.start, b.test_id, b.config, b.channel, b.browser_version, b.engine_version].join("\n");

async function defaultFetchPublications(origin: string, deadlineAt: number, signal?: AbortSignal): Promise<unknown> {
    const ms = Math.min(PUBLICATIONS_FETCH_MS, deadlineAt - Date.now());
    if (ms <= 0) return null;
    const timeout = AbortSignal.timeout(ms);
    const r = await fetch(origin + PUBLICATIONS_PATH, { redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    return r.ok ? r.json() : null;
}

/** The single publication-log entry for the single stamp the browser observed; undefined when absent, ambiguous or malformed. */
function publicationFor(log: unknown, stamps: string[]): Publication | undefined {
    if (stamps.length !== 1 || typeof log !== "object" || log === null || !Array.isArray((log as { entries?: unknown }).entries)) return undefined;
    const seq = Number(stamps[0]);
    const matches = ((log as { entries: unknown[] }).entries).filter(x => typeof x === "object" && x !== null && (x as { seq?: unknown }).seq === seq) as Record<string, unknown>[];
    if (matches.length !== 1) return undefined;
    const e = matches[0];
    const hex64 = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
    if ((e.kind !== "build" && e.kind !== "control") || !hex64(e.source_digest) || !hex64(e.snapshot_digest)) return undefined;
    return { seq, kind: e.kind, source_digest: e.source_digest as string, snapshot_digest: e.snapshot_digest as string };
}

export function createRunner(o: {
    acceptance: AcceptanceState;
    requireTransition?: boolean;
    engineVersion: string;
    launch?: LaunchFn;
    channels?: readonly Channel[];
    fetchPublications?: FetchPublications;
    evidenceRoot?: string;
}) {
    const session = `ses_${hex(8)}`;
    const runs = new Map<string, Stored>();
    const initialRun = new Map<string, string>();   // binding key → run_id of its initial run
    let evidenceDir: string | null = null;
    const fetchPublications = o.fetchPublications ?? defaultFetchPublications;
    const criteria = o.acceptance.mode === "acceptance" ? o.acceptance.criteria : null;

    /** Deletes this session's evidence; registered for process exit and kept registered until deletion succeeds. */
    const dispose = () => {
        if (evidenceDir) {
            try { rmSync(evidenceDir, { recursive: true, force: true }); } catch { return; }
            evidenceDir = null;
        }
        process.removeListener("exit", dispose);
    };
    /** Raw observations (they hold application strings) stay on this machine, in this session's directory only. */
    const keepEvidence = (raw: unknown): { evidence_ids: string[]; evidence_error: boolean } => {
        try {
            if (!evidenceDir) { evidenceDir = mkdtempSync(join(o.evidenceRoot ?? tmpdir(), "prism-appcheck-")); process.once("exit", dispose); }
            const id = `ev_${hex(16)}`;
            writeFileSync(join(evidenceDir, `${id}.json`), JSON.stringify(raw), { mode: 0o600 });
            return { evidence_ids: [id], evidence_error: false };
        } catch { return { evidence_ids: [], evidence_error: true }; }
    };
    const untested = (channel: string | null) => [
        "real_device", "ios_safari",
        ...(channel !== "msedge" ? ["edge"] : []),
        ...(process.platform !== "win32" ? ["windows"] : []),
        ...(process.platform !== "linux" ? ["linux"] : []),
    ];

    function output(run_id: string, verdict: RunVerdict, reason: string | null, extra: Partial<RunOutput> = {}): RunOutput {
        return {
            run_id, test_id: "", config: "", achieved: { width: 0, height: 0, dpr: 0, touch: false },
            executor: { engine_version: o.engineVersion, channel: "", browser_version: "" },
            snapshot: { digest: null, complete: false, publication_seq: null },
            verdict, reason, failing_step: null, failing_expectation: null, category: null, transition_occurred: false,
            target: null, interceptor: null, counts: { console_errors: 0, transport_failures: 0, http_4xx: 0, http_5xx: 0 },
            evidence_ids: [], evidence_error: false, repair_verdict: null, untested: untested(null), ...extra,
        };
    }

    async function check(input: CheckInput, signal?: AbortSignal): Promise<RunOutput> {
        const run_id = `run_${hex(16)}`;
        if (o.acceptance.mode === "unavailable") return output(run_id, "incomplete", "acceptance_criteria_unavailable");
        const t = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
        if (!Number.isInteger(t) || (t as number) < MIN_TIMEOUT_MS || (t as number) > MAX_TIMEOUT_MS) return output(run_id, "refused_spec", "timeout_invalid");

        // Bind: a retest replays its baseline's spec, origin, start and config; nothing else may accompany compare_to,
        // and only a binding's initial run is a baseline (checked before anything runs).
        let origin: string, start: string, spec: Spec, config: ConfigId, base: Stored | undefined;
        if (input.compare_to !== undefined) {
            if (input.spec !== undefined || input.origin !== undefined || input.start !== undefined || input.config !== undefined) return output(run_id, "refused_spec", "compare_to_exclusive");
            base = typeof input.compare_to === "string" ? runs.get(input.compare_to) : undefined;
            if (!base) return output(run_id, "refused_baseline", "unknown_run", { repair_verdict: "refused_baseline" });
            if (initialRun.get(keyOf(base.record.binding)) !== base.record.run_id) return output(run_id, "refused_baseline", "not_initial_run", { repair_verdict: "refused_baseline" });
            ({ origin, start } = base.record.binding);
            config = base.record.binding.config as ConfigId;
            spec = base.spec;
        } else {
            const s = validateSpec(input.spec);
            if (!s.ok) return output(run_id, "refused_spec", s.reason);
            const first = s.value.steps[0];
            if (first.op !== "goto") return output(run_id, "refused_spec", "first_step_not_start");
            const target = validateTarget(input.origin, input.start === undefined ? first.path : input.start);
            if (!target.ok) return output(run_id, "refused_target", target.reason);
            if (first.path !== target.value.start) return output(run_id, "refused_spec", "first_step_not_start");
            if (typeof input.config !== "string" || !Object.hasOwn(CONFIGS, input.config)) return output(run_id, "refused_spec", "config_unknown");
            ({ origin, start } = target.value);
            spec = s.value;
            config = input.config as ConfigId;
        }
        const test_id = specDigest(spec).test_id;
        if (criteria) {
            if (origin !== criteria.origin || start !== criteria.start) return output(run_id, "refused_target", "not_the_frozen_target", { test_id, config });
            if (test_id !== criteria.test_id || !criteria.configs.includes(config)) return output(run_id, "refused_spec", "not_the_frozen_spec", { test_id, config });
        }

        const deadlineAt = Date.now() + (t as number);
        const launched = await launchInstalledBrowser({ deadlineAt, signal, launch: o.launch, channels: o.channels });
        // A launch that did not happen (cancelled, timed out, denied, no browser) is still recorded locally.
        if (launched.status !== "ok") return output(run_id, launched.status, null, { test_id, config, ...keepEvidence({ run_id, launch: launched.status }) });
        let exec: ExecResult | null = null, closed = false;
        try {
            exec = await executeSpec(launched.browser, {
                origin, spec, config,
                requireVisibility: o.requireTransition,
                acceptance: criteria ? { pinnedAssets: criteria.pinned_assets, publicationHeader: PUBLICATION_HEADER } : undefined,
            }, { deadlineAt, signal });
        } finally {
            // The runner launched the browser, so it closes it. A completed run must finish closing inside its
            // deadline; any other run gets a bounded best-effort close.
            const engineCompleted = exec?.verdict === "passed" || exec?.verdict === "failed";
            closed = await Promise.race([
                launched.browser.close().then(() => true, () => false),
                sleepUnref(engineCompleted ? Math.max(0, deadlineAt - Date.now()) : BROWSER_CLOSE_MS).then(() => false),
            ]);
        }
        let verdict: RunVerdict = exec.verdict, reason: string | null = exec.reason;
      if (o.requireTransition && verdict === "passed" && exec.transition_occurred !== true) {
        verdict = "incomplete";
        reason = "transition_unobserved";
      }
        const done = () => verdict === "passed" || verdict === "failed";
        if (done() && !closed) { verdict = Date.now() >= deadlineAt ? "timeout" : "incomplete"; reason = verdict === "timeout" ? null : "browser_close_failed"; }

        // Identity. Acceptance: the pinned bodies the browser received, tied to the publication its stamp names.
        // Ordinary: the start-window bodies; a retest digests exactly the baseline's paths.
        let identity: RunRecord["identity"], publication: Publication | undefined;
        if (criteria) {
            identity = { digest: exec.pinned?.digest ?? null, complete: exec.pinned?.complete === true };
            if (done()) publication = publicationFor(await fetchPublications(origin, deadlineAt, signal).catch(() => null), exec.publications);
        } else if (base) {
            const paths = Object.keys(base.startBodies);
            const bodies = Object.fromEntries(paths.filter(p => Object.hasOwn(exec!.start_resources.bodies, p)).map(p => [p, exec!.start_resources.bodies[p]]));
            const all = exec.start_resources.complete && paths.length > 0 && Object.keys(bodies).length === paths.length;
            identity = { digest: all ? digestOf(bodies) : null, complete: all };
        } else {
            identity = { digest: exec.start_resources.digest, complete: exec.start_resources.complete };
        }
        // A run completes only inside its deadline, uncancelled, with complete identity and — in acceptance — the
        // published snapshot it observed. Anything else is incomplete and never takes the initial slot.
        if (done()) {
            if (signal?.aborted) { verdict = "cancelled"; reason = null; }
            else if (Date.now() >= deadlineAt) { verdict = "timeout"; reason = null; }
            else if (!identity.complete) { verdict = "incomplete"; reason = "snapshot_incomplete"; }
            else if (criteria && (!publication || identity.digest !== publication.snapshot_digest)) {
                verdict = "incomplete"; reason = "publication_unverified"; identity = { digest: identity.digest, complete: false };
            }
        }
        const failed = verdict === "failed";

        const binding: Binding = { session, origin, start, test_id, config, channel: launched.channel, browser_version: launched.browser_version, engine_version: o.engineVersion };
        const record: RunRecord = {
            run_id, binding, verdict, achieved_matches_config: exec.achieved_matches_config, identity, publication,
            ...(failed && exec.failing_step !== null ? { failing_step: exec.failing_step } : {}),
            ...(failed && exec.category !== null ? { category: exec.category } : {}),
            transition_occurred: exec.transition_occurred,
        };
        // The first completed run of a binding is its initial run; incomplete runs and retests never take the slot
        // (a retest's identity covers only its baseline's paths, so it cannot serve as a baseline itself).
        const key = keyOf(binding);
        if (done() && !base && !initialRun.has(key)) initialRun.set(key, run_id);
        runs.set(run_id, { record, spec, startBodies: exec.start_resources.bodies });

        const repair = base ? repairVerdict({
            mode: criteria ? "acceptance" : "ordinary", initial: base.record, compareTo: base.record.run_id, retest: record, signature: criteria?.signature,
        }) : null;
        const failingStep = failed ? exec.failing_step : null;
        return output(run_id, verdict, reason, {
            test_id, config, achieved: exec.achieved ?? { width: 0, height: 0, dpr: 0, touch: false },
            executor: { engine_version: o.engineVersion, channel: launched.channel, browser_version: launched.browser_version },
            snapshot: { digest: identity.digest, complete: identity.complete, publication_seq: publication?.seq ?? null },
            failing_step: failingStep,
            failing_expectation: failingStep !== null && spec.steps[failingStep].op === "check" ? spec.steps.slice(0, failingStep).filter(s => s.op === "check").length : null,
            category: failed ? exec.category : null, transition_occurred: exec.transition_occurred, target: exec.target, interceptor: exec.interceptor,
            counts: { console_errors: exec.counts.console_errors, transport_failures: exec.counts.transport_failures, http_4xx: exec.counts.http_4xx, http_5xx: exec.counts.http_5xx },
            ...keepEvidence({ run_id, verdict, reason, exec }), repair_verdict: repair, untested: untested(launched.channel),
        });
    }

    return { session, check, dispose };
}
