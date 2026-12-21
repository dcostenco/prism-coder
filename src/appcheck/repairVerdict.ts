/**
 * Repair verdict: a pure function of the binding's initial run, the retest, the mode and the
 * publication facts, applying the ordered precedence table. First matching row wins; no incomplete, unreproduced or
 * substituted case can reach verified_acceptance or passed_frozen_test. The runner decides which run is
 * the initial run and fills the records; this module only decides.
 */
export type RunVerdict = "passed" | "failed" | "incomplete" | "timeout" | "cancelled" | "no_executor" | "launch_denied" | "refused_spec" | "refused_target" | "refused_baseline";
export type RepairVerdict = "refused_baseline" | "not_reproduced" | "reproduction_mismatch" | "incomplete" | "not_retested_on_changed_build" | "failed_retest" | "verified_acceptance" | "passed_frozen_test";

export interface Binding { session: string; origin: string; start: string; test_id: string; config: string; channel: string; browser_version: string; engine_version: string }
export interface Publication { seq: number; kind: "build" | "control"; source_digest: string; snapshot_digest: string }
export interface RunRecord {
    run_id: string;
    binding: Binding;
    verdict: RunVerdict;
    achieved_matches_config: boolean;
    failing_step?: number;
    category?: string;
    transition_occurred?: boolean;
    identity: { digest: string | null; complete: boolean };
    publication?: Publication;
}
export interface VerdictInput {
    mode: "acceptance" | "ordinary";
    initial: RunRecord | null;
    compareTo: string;
    retest: RunRecord;
    signature?: { step_index: number; category: string; transition_occurred: boolean };
}

// A run counts only when it completed with complete, present identity evidence under the frozen emulation.
const completed = (r: RunRecord) => (r.verdict === "passed" || r.verdict === "failed")
    && r.identity.complete === true && typeof r.identity.digest === "string" && r.identity.digest.length > 0
    && r.achieved_matches_config === true;
const EXECUTION_FIELDS = ["origin", "start", "config", "channel", "browser_version", "engine_version"] as const;
const validPublication = (p: Publication | undefined): p is Publication => !!p && Number.isInteger(p.seq) && p.seq > 0
    && (p.kind === "build" || p.kind === "control") && !!p.source_digest && !!p.snapshot_digest;
// Acceptance evidence is consistent only when the identity the browser observed is the published snapshot.
const observedIsPublished = (r: RunRecord) => validPublication(r.publication) && r.identity.digest === r.publication.snapshot_digest;

export function repairVerdict({ mode, initial, compareTo, retest, signature }: VerdictInput): RepairVerdict {
    // 1. Only an eligible initial run of the same binding (session and test) in this process can be the baseline.
    if (!initial || !completed(initial) || compareTo !== initial.run_id
        || retest.binding.session !== initial.binding.session || retest.binding.test_id !== initial.binding.test_id) return "refused_baseline";
    // 2. Nothing to repair.
    if (initial.verdict === "passed") return "not_reproduced";
    // 3. Acceptance: the initial failure must be the frozen reproduction signature.
    if (mode === "acceptance" && (!signature || initial.failing_step !== signature.step_index
        || initial.category !== signature.category || initial.transition_occurred !== signature.transition_occurred)) return "reproduction_mismatch";
    // 4. The retest must have completed with complete, present identity evidence.
    if (!completed(retest)) return "incomplete";
    // 5. Same emulation and executor, or a new baseline is needed.
    if (EXECUTION_FIELDS.some(k => retest.binding[k] !== initial.binding[k])) return "incomplete";
    // 6. A changed build was exercised.
    if (mode === "acceptance") {
        if (!observedIsPublished(initial) || !observedIsPublished(retest)) return "incomplete";
        const before = initial.publication!, after = retest.publication!;
        if (after.kind !== "build" || after.seq <= before.seq
            || after.source_digest === before.source_digest || after.snapshot_digest === before.snapshot_digest) return "not_retested_on_changed_build";
    } else if (retest.identity.digest === initial.identity.digest) return "not_retested_on_changed_build";
    // 7. The retest itself must pass.
    if (retest.verdict === "failed") return "failed_retest";
    // 8 / 9.
    return mode === "acceptance" ? "verified_acceptance" : "passed_frozen_test";
}
