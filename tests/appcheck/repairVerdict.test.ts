/**
 * the repair verdict precedence table.
 */
import { describe, expect, it } from "vitest";
import { repairVerdict, type RunRecord, type VerdictInput } from "../../src/appcheck/repairVerdict.js";

const binding = { session: "s1", origin: "http://127.0.0.1:47801", start: "/cart.html", test_id: "t".repeat(64), config: "M390", channel: "chrome", browser_version: "159.0.8154.59", engine_version: "1.66.0" };
const pubBroken = { seq: 1, kind: "build" as const, source_digest: "src-broken", snapshot_digest: "snap-broken" };
const pubFixed = { seq: 3, kind: "build" as const, source_digest: "src-fixed", snapshot_digest: "snap-fixed" };
// Consistent evidence: the identity the browser observed is the published snapshot.
const run = (over: Partial<RunRecord> = {}): RunRecord => ({
    run_id: "r", binding, verdict: "failed", achieved_matches_config: true, failing_step: 4, category: "tap_intercepted", transition_occurred: false,
    identity: { digest: "snap-broken", complete: true }, publication: pubBroken, ...over,
});
const signature = { step_index: 4, category: "tap_intercepted", transition_occurred: false };
const R1 = run({ run_id: "R1" });
const fixed = (over: Partial<RunRecord> = {}) => run({ run_id: "R2", verdict: "passed", failing_step: undefined, category: undefined, transition_occurred: true, identity: { digest: "snap-fixed", complete: true }, publication: pubFixed, ...over });
const acc = (retest: RunRecord, over: Partial<VerdictInput> = {}): VerdictInput => ({ mode: "acceptance", initial: R1, compareTo: "R1", retest, signature, ...over });
const ord = (retest: RunRecord, over: Partial<VerdictInput> = {}): VerdictInput => ({ mode: "ordinary", initial: R1, compareTo: "R1", retest, ...over });

describe("repairVerdict — rows in order", () => {
    it("row 1: compare_to is not the initial run, or no initial run, or another session or test", () => {
        expect(repairVerdict(acc(fixed(), { compareTo: "R9" }))).toBe("refused_baseline");
        expect(repairVerdict(acc(fixed(), { initial: null }))).toBe("refused_baseline");
        expect(repairVerdict(acc(fixed({ binding: { ...binding, session: "s2" } })))).toBe("refused_baseline");
        expect(repairVerdict(acc(fixed({ binding: { ...binding, test_id: "u".repeat(64) } })))).toBe("refused_baseline");
    });
    it("row 1: an incomplete or mis-emulated initial run is never a baseline, in either mode", () => {
        for (const bad of [run({ run_id: "R1", identity: { digest: "snap-broken", complete: false } }), run({ run_id: "R1", achieved_matches_config: false }),
            run({ run_id: "R1", identity: { digest: null, complete: true } }), run({ run_id: "R1", verdict: "incomplete" })]) {
            expect(repairVerdict(acc(fixed(), { initial: bad }))).toBe("refused_baseline");
            expect(repairVerdict(ord(fixed(), { initial: bad }))).toBe("refused_baseline");
        }
    });
    it("row 2: the initial run passed", () => {
        const passedFirst = run({ run_id: "R1", verdict: "passed", failing_step: undefined, category: undefined, transition_occurred: true });
        expect(repairVerdict(acc(fixed(), { initial: passedFirst }))).toBe("not_reproduced");
        expect(repairVerdict(ord(fixed(), { initial: passedFirst }))).toBe("not_reproduced");
    });
    it("row 3: acceptance, initial failure without the frozen signature — each field alone", () => {
        expect(repairVerdict(acc(fixed(), { initial: run({ run_id: "R1", failing_step: 3 }) }))).toBe("reproduction_mismatch");
        expect(repairVerdict(acc(fixed(), { initial: run({ run_id: "R1", category: "script_error" }) }))).toBe("reproduction_mismatch");
        expect(repairVerdict(acc(fixed(), { initial: run({ run_id: "R1", transition_occurred: true }) }))).toBe("reproduction_mismatch");
        expect(repairVerdict(acc(fixed(), { signature: undefined }))).toBe("reproduction_mismatch");
        expect(repairVerdict(ord(fixed(), { initial: run({ run_id: "R1", category: "script_error" }) }))).toBe("passed_frozen_test");   // no signature in ordinary mode
    });
    it("row 4: the retest is not complete", () => {
        for (const v of ["incomplete", "timeout", "cancelled", "no_executor", "launch_denied"] as const) {
            expect(repairVerdict(acc(fixed({ verdict: v })))).toBe("incomplete");
        }
        expect(repairVerdict(acc(fixed({ identity: { digest: "snap-fixed", complete: false } })))).toBe("incomplete");
        expect(repairVerdict(acc(fixed({ identity: { digest: null, complete: true } })))).toBe("incomplete");
        expect(repairVerdict(ord(fixed({ identity: { digest: null, complete: true } })))).toBe("incomplete");
        expect(repairVerdict(ord(fixed({ achieved_matches_config: false })))).toBe("incomplete");
    });
    it("row 5: any execution field differs", () => {
        for (const k of ["origin", "start", "config", "channel", "browser_version", "engine_version"] as const) {
            expect(repairVerdict(acc(fixed({ binding: { ...binding, [k]: "other" } }))), k).toBe("incomplete");
        }
    });
    it("row 6 (acceptance): observed identity must be the published snapshot", () => {
        expect(repairVerdict(acc(fixed({ identity: { digest: "snap-broken", complete: true } })))).toBe("incomplete");
        expect(repairVerdict(acc(fixed({ publication: { ...pubFixed, seq: Number.NaN } })))).toBe("incomplete");
        expect(repairVerdict(acc(fixed({ publication: undefined })))).toBe("incomplete");
    });
    it("row 6: not a newer build with changed source and snapshot; ordinary — identity unchanged", () => {
        expect(repairVerdict(acc(fixed({ publication: { ...pubFixed, kind: "control" } })))).toBe("not_retested_on_changed_build");
        expect(repairVerdict(acc(fixed({ publication: { ...pubFixed, seq: 1 } })))).toBe("not_retested_on_changed_build");   // older or equal sequence
        expect(repairVerdict(acc(fixed({ identity: { digest: "snap-broken", complete: true }, publication: { ...pubBroken, seq: 4 } })))).toBe("not_retested_on_changed_build");   // republished identical bytes
        expect(repairVerdict(acc(fixed({ publication: { ...pubFixed, source_digest: "src-broken" } })))).toBe("not_retested_on_changed_build");   // unchanged source
        expect(repairVerdict(acc(fixed({ identity: { digest: "snap-broken", complete: true }, publication: { ...pubFixed, snapshot_digest: "snap-broken" } })))).toBe("not_retested_on_changed_build");   // changed source, unchanged snapshot
        expect(repairVerdict(ord(fixed({ identity: { digest: "snap-broken", complete: true } })))).toBe("not_retested_on_changed_build");
    });
    it("row 6 precedes row 7: a failed retest on the control or an unchanged build is not a failed retest", () => {
        expect(repairVerdict(acc(fixed({ verdict: "failed", category: "tap_intercepted", publication: { ...pubFixed, kind: "control" } })))).toBe("not_retested_on_changed_build");
        expect(repairVerdict(ord(fixed({ verdict: "failed", category: "tap_intercepted", identity: { digest: "snap-broken", complete: true } })))).toBe("not_retested_on_changed_build");
    });
    it("row 7: the retest failed on a changed build", () => {
        expect(repairVerdict(acc(fixed({ verdict: "failed", category: "tap_intercepted" })))).toBe("failed_retest");
        expect(repairVerdict(ord(fixed({ verdict: "failed", category: "no_transition" })))).toBe("failed_retest");
    });
    it("rows 8 and 9: a passed retest on a changed build", () => {
        expect(repairVerdict(acc(fixed()))).toBe("verified_acceptance");
        expect(repairVerdict(ord(fixed()))).toBe("passed_frozen_test");
    });
    it("a build whose bytes equal the control is still a repair (provenance, not bytes)", () => {
        expect(repairVerdict(acc(fixed({ identity: { digest: "snap-control", complete: true }, publication: { seq: 5, kind: "build", source_digest: "src-fixed", snapshot_digest: "snap-control" } })))).toBe("verified_acceptance");
    });
});
