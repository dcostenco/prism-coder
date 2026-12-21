/**
 * Bounded report. Three outputs built from a run record by allow-list only:
 *   defaultOutput   — returned to the MCP host (and so possibly to a cloud model): numbers, enums, validated digests;
 *   connectedSubset — the only fields a permitted connected diagnosis may receive;
 *   spokenSummary   — a fixed template filled with enum values and step numbers.
 * Application strings (paths, test ids, accessible names, page text, console messages, URLs, error text) are never
 * copied; values outside an enum are replaced, invalid identifiers become null. Every field is read exactly once
 * into a plain snapshot before validation. Shape checks cannot prove that identifiers and versions came from Prism;
 * the runner constructs them.
 */
type Box = { x: number; y: number; w: number; h: number };

export interface RawRun {
    run_id: string;
    test_id: string;
    config: string;
    achieved: { width: number; height: number; dpr: number; touch: boolean };
    executor: { engine_version: string; channel: string; browser_version: string };
    snapshot: { digest: string | null; complete: boolean; publication_seq: number | null };
    verdict: string;
    failing_step: number | null;
    failing_expectation: number | null;
    category: string | null;
    transition_occurred: boolean;
    target: { box: Box; role: string; enabled: boolean; [raw: string]: unknown } | null;
    interceptor: { box: Box; role: string; enabled: boolean; [raw: string]: unknown } | null;
    counts: { console_errors: number; transport_failures: number; http_4xx: number; http_5xx: number };
    evidence_ids: string[];
    repair_verdict: string | null;
    untested: string[];
    [raw: string]: unknown;
}

export const MAX_EVIDENCE_IDS = 16;
const VERDICTS = ["passed", "failed", "timeout", "no_executor", "launch_denied", "refused_target", "refused_spec", "refused_baseline", "cancelled", "incomplete"] as const;
const REPAIR = ["refused_baseline", "not_reproduced", "reproduction_mismatch", "incomplete", "not_retested_on_changed_build", "failed_retest", "verified_acceptance", "passed_frozen_test"] as const;
const CATEGORIES = ["tap_intercepted", "element_disabled", "no_transition", "element_missing", "not_visible", "http_error", "transport_failed", "script_error", "timeout", "insufficient_evidence"] as const;
const ROLES = ["button", "link", "heading", "complementary", "banner", "contentinfo", "dialog", "img", "navigation", "main", "region", "textbox", "checkbox", "radio", "menuitem", "tab", "list", "listitem", "article", "form", "alert", "generic", "presentation", "none"] as const;
const UNTESTED = ["real_device", "ios_safari", "windows", "linux", "edge", "host_integration", "dictation"] as const;
const CONFIGS = ["M390", "D1280"] as const;
const CHANNELS = ["chrome", "msedge"] as const;

const oneOf = <T extends string>(list: readonly T[], v: unknown, dflt: T | null): T | null => (list as readonly unknown[]).includes(v) ? (v as T) : dflt;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const intOrNull = (v: unknown): number | null => (Number.isInteger(v) ? (v as number) : null);
const hex64 = (v: unknown): string | null => (typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null);
const version = (v: unknown): string | null => (typeof v === "string" && /^\d{1,6}(\.\d{1,6}){0,3}$/.test(v) ? v : null);

/** One read of every field the outputs use, into plain values (getters run once). */
function snapshot(r: RawRun) {
    const { run_id, test_id, config, achieved, executor, snapshot: snap, verdict, failing_step, failing_expectation, category, transition_occurred,
        target, interceptor, counts, evidence_ids, repair_verdict, untested } = r;
    const part = (t: RawRun["target"] | RawRun["interceptor"]) => {
        if (!t) return null;
        const { box, role, enabled } = t;
        const b = box ? (({ x, y, w, h }) => ({ x: num(x), y: num(y), w: num(w), h: num(h) }))(box) : { x: 0, y: 0, w: 0, h: 0 };
        return { box: b, role: oneOf(ROLES, role, "other") ?? "other", enabled: enabled === true };
    };
    const c = counts ?? ({} as RawRun["counts"]);
    const a = achieved ?? ({} as RawRun["achieved"]);
    const e = executor ?? ({} as RawRun["executor"]);
    const s = snap ?? ({} as RawRun["snapshot"]);
    return {
        run_id: typeof run_id === "string" && /^run_[0-9a-f]{1,32}$/.test(run_id) ? run_id : null,
        test_id: hex64(test_id),
        config: oneOf(CONFIGS, config, null),
        achieved: { width: num(a.width), height: num(a.height), dpr: num(a.dpr), touch: a.touch === true },
        executor: { engine_version: version(e.engine_version), channel: oneOf(CHANNELS, e.channel, null), browser_version: version(e.browser_version) },
        snapshot: { digest: hex64(s.digest), complete: s.complete === true, publication_seq: intOrNull(s.publication_seq) },
        verdict: oneOf(VERDICTS, verdict, "incomplete")!,
        failing_step: intOrNull(failing_step),
        failing_expectation: intOrNull(failing_expectation),
        category: category == null ? null : oneOf(CATEGORIES, category, "insufficient_evidence"),
        transition_occurred: transition_occurred === true,
        target: part(target),
        interceptor: part(interceptor),
        counts: { console_errors: num(c.console_errors), transport_failures: num(c.transport_failures), http_4xx: num(c.http_4xx), http_5xx: num(c.http_5xx) },
        evidence_ids: [...new Set((Array.isArray(evidence_ids) ? [...evidence_ids] : []).filter(id => typeof id === "string" && /^ev_[0-9a-f]{1,32}$/.test(id)))].slice(0, MAX_EVIDENCE_IDS),
        repair_verdict: oneOf(REPAIR, repair_verdict, null),
        untested: UNTESTED.filter(u => Array.isArray(untested) && [...untested].includes(u)),
    };
}
type Snap = ReturnType<typeof snapshot>;

const PHRASE: Record<(typeof CATEGORIES)[number], string> = {
    tap_intercepted: "another element covered the control",
    element_disabled: "the control was disabled",
    no_transition: "the expected next step did not appear",
    element_missing: "the control was not found",
    not_visible: "an expected element was not visible",
    http_error: "the server returned an error",
    transport_failed: "a request failed to load",
    script_error: "the page raised a script error",
    timeout: "the check ran out of time",
    insufficient_evidence: "the cause could not be told apart from the evidence",
};
export const REPAIR_TEXT: Record<(typeof REPAIR)[number], string> = {
    verified_acceptance: "Verified: the same acceptance test failed before the fix and passes on the refreshed build.",
    passed_frozen_test: "The frozen test now passes on the changed build; this is not an independent verification.",
    failed_retest: "The fix did not work: the same test still fails.",
    not_reproduced: "The problem did not reproduce, so nothing was changed.",
    not_retested_on_changed_build: "Not verified: the retest did not run on a changed build.",
    incomplete: "Not verified: the check could not complete.",
    reproduction_mismatch: "Not verified: the first run failed for a different reason than expected.",
    refused_baseline: "Not verified: the retest was not compared with the original run.",
};

function summary(s: Snap): string {
    if (s.repair_verdict === "failed_retest" && s.category === "not_visible") {
        return REPAIR_TEXT.failed_retest + " The expected element must be visible. Check for overlap. Changing pointer-events alone cannot reveal it.";
    }
    if (s.repair_verdict) return REPAIR_TEXT[s.repair_verdict];
    switch (s.verdict) {
        case "passed": return "The check passed.";
        case "failed": return `The check failed${s.failing_step !== null ? ` at step ${s.failing_step + 1}` : ""}: ${PHRASE[s.category ?? "insufficient_evidence"]}.`;
        case "timeout": return "The check ran out of time before it could finish.";
        case "no_executor": return "The check was not run: no compatible browser was found. Nothing was changed.";
        case "launch_denied": return "The check was not run: the browser could not start. Nothing was changed.";
        case "cancelled": return "The check was cancelled.";
        case "refused_target": case "refused_spec": case "refused_baseline": return "The check was refused: it did not match the authorized test or target.";
        default: return "The check could not complete.";
    }
}

export function spokenSummary(r: RawRun): string { return summary(snapshot(r)); }

export function defaultOutput(r: RawRun) {
    const s = snapshot(r);
    return { ...s, spoken_summary: summary(s) };
}

export function connectedSubset(r: RawRun) {
    const s = snapshot(r);
    return { category: s.category, failing_step: s.failing_step, transition_occurred: s.transition_occurred, target: s.target, interceptor: s.interceptor, counts: s.counts, config: s.config };
}
