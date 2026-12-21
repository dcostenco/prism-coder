/**
 * bounded report: the default output returned to the host, the connected subset and the
 * spoken summary carry only allow-listed fields, enums, numbers and validated digests — never application strings.
 */
import { describe, expect, it } from "vitest";
import { connectedSubset, defaultOutput, MAX_EVIDENCE_IDS, REPAIR_TEXT, spokenSummary, type RawRun } from "../../src/appcheck/report.js";

const SENTINEL = "SENTINEL_7f3a";
const hex = (c: string) => c.repeat(64);
const raw = (over: Partial<RawRun> = {}): RawRun => ({
    run_id: "run_12", test_id: hex("a"), config: "M390",
    achieved: { width: 390, height: 844, dpr: 3, touch: true },
    executor: { engine_version: "1.66.0", channel: "chrome", browser_version: "159.0.8154.59" },
    snapshot: { digest: hex("b"), complete: true, publication_seq: 2 },
    verdict: "failed", failing_step: 4, failing_expectation: null, category: "tap_intercepted", transition_occurred: false,
    target: { box: { x: 16, y: 190.9, w: 358, h: 53 }, role: "button", enabled: true, accessible_name: `Continue ${SENTINEL}` },
    interceptor: { box: { x: 0, y: 160, w: 390, h: 324 }, role: "complementary", enabled: true, accessible_name: SENTINEL },
    counts: { console_errors: 1, transport_failures: 0, http_4xx: 0, http_5xx: 0 },
    console_messages: [`TypeError ${SENTINEL}`], request_paths: [], error_text: null,
    evidence_ids: ["ev_1"], repair_verdict: null, untested: ["real_device"],
    ...over,
});
const text = (v: unknown) => JSON.stringify(v);

describe("defaultOutput", () => {
    it("has exactly the allow-listed top-level fields", () => {
        expect(Object.keys(defaultOutput(raw())).sort()).toEqual([
            "achieved", "category", "config", "counts", "evidence_ids", "executor", "failing_expectation", "failing_step", "interceptor",
            "repair_verdict", "run_id", "snapshot", "spoken_summary", "target", "test_id", "transition_occurred", "untested", "verdict",
        ]);
    });
    it("keeps numbers, enums, enabled states and digests; drops names and console text", () => {
        const out = defaultOutput(raw());
        expect(out.target).toEqual({ box: { x: 16, y: 190.9, w: 358, h: 53 }, role: "button", enabled: true });
        expect(out.interceptor).toEqual({ box: { x: 0, y: 160, w: 390, h: 324 }, role: "complementary", enabled: true });
        expect(out.counts.console_errors).toBe(1);
        expect(out.evidence_ids).toEqual(["ev_1"]);
        expect(text(out)).not.toContain(SENTINEL);
    });
    it("reports the interceptor's enabled state in both structured outputs", () => {
        const disabled = raw({ interceptor: { box: { x: 0, y: 160, w: 390, h: 324 }, role: "button", enabled: false } });
        expect(defaultOutput(disabled).interceptor?.enabled).toBe(false);
        expect(connectedSubset(disabled).interceptor?.enabled).toBe(false);
        expect(connectedSubset(raw()).interceptor?.enabled).toBe(true);
    });
    it("replaces values outside the enums and invalid identifiers and versions", () => {
        const out = defaultOutput(raw({
            category: `boom ${SENTINEL}`, target: { box: { x: 1, y: 2, w: 3, h: 4 }, role: SENTINEL, enabled: true }, test_id: SENTINEL, untested: [SENTINEL, "real_device"],
            run_id: SENTINEL, executor: { engine_version: "1..", channel: SENTINEL, browser_version: `159 ${SENTINEL}` }, evidence_ids: [SENTINEL, "ev_2"],
        }));
        expect(out.category).toBe("insufficient_evidence");
        expect(out.target?.role).toBe("other");
        expect(out.test_id).toBeNull();
        expect(out.run_id).toBeNull();
        expect(out.executor).toEqual({ engine_version: null, channel: null, browser_version: null });
        expect(out.untested).toEqual(["real_device"]);
        expect(out.evidence_ids).toEqual(["ev_2"]);
        expect(text(out)).not.toContain(SENTINEL);
    });
    it("reads each field once: a getter that changes its value cannot slip a string through", () => {
        let reads = 0;
        const rec = raw();
        Object.defineProperty(rec, "run_id", { get: () => (++reads <= 2 ? "run_7" : SENTINEL), enumerable: true });
        const out = defaultOutput(rec);
        expect(text(out)).not.toContain(SENTINEL);
        expect(reads).toBe(1);
    });
    it("bounds and deduplicates the identifier lists", () => {
        const out = defaultOutput(raw({ evidence_ids: Array.from({ length: 10_000 }, (_, i) => `ev_${(i % 50).toString(16)}`), untested: Array(10_000).fill("real_device") }));
        expect(out.evidence_ids.length).toBe(MAX_EVIDENCE_IDS);
        expect(new Set(out.evidence_ids).size).toBe(out.evidence_ids.length);
        expect(out.untested).toEqual(["real_device"]);
        expect(text(out).length).toBeLessThan(4096);
    });
});

describe("connectedSubset", () => {
    it("contains only the typed diagnosis fields — no digests, versions, publication, untested or summary", () => {
        const s = connectedSubset(raw());
        expect(Object.keys(s).sort()).toEqual(["category", "config", "counts", "failing_step", "interceptor", "target", "transition_occurred"]);
        expect(text(s)).not.toContain(SENTINEL);
        expect(text(s)).not.toContain(hex("a"));
    });
});

describe("spokenSummary", () => {
    it("uses the exact approved template for every repair verdict", () => {
        for (const [v, t] of Object.entries(REPAIR_TEXT)) expect(spokenSummary(raw({ repair_verdict: v }))).toBe(t);
        expect(REPAIR_TEXT.verified_acceptance.startsWith("Verified:")).toBe(true);
        expect(REPAIR_TEXT.passed_frozen_test).not.toMatch(/^Verified|independently verified|is fixed/i);
        for (const v of ["not_retested_on_changed_build", "incomplete", "reproduction_mismatch", "refused_baseline"] as const) expect(REPAIR_TEXT[v].startsWith("Not verified:")).toBe(true);
    });
    it("uses the exact template for every run verdict, with distinct timeout wording", () => {
        expect(spokenSummary(raw())).toBe("The check failed at step 5: another element covered the control.");
        expect(spokenSummary(raw({ verdict: "passed", category: null }))).toBe("The check passed.");
        expect(spokenSummary(raw({ verdict: "timeout", category: null }))).toBe("The check ran out of time before it could finish.");
        expect(spokenSummary(raw({ verdict: "no_executor", category: null }))).toBe("The check was not run: no compatible browser was found. Nothing was changed.");
        expect(spokenSummary(raw({ verdict: "incomplete", category: null }))).toBe("The check could not complete.");
        expect(spokenSummary(raw({ verdict: SENTINEL }))).toBe("The check could not complete.");
    });
    it("is at most 200 characters and never contains application strings", () => {
        for (const v of [...Object.keys(REPAIR_TEXT), null]) {
            const s = spokenSummary(raw({ repair_verdict: v as string | null }));
            expect(s.length).toBeLessThanOrEqual(200);
            expect(s).not.toContain(SENTINEL);
        }
    });
});

it("keeps a hidden retest failed and explains why passing taps through is insufficient", () => {
    const r = raw({ verdict: "failed", category: "not_visible", repair_verdict: "failed_retest" });
    const result = defaultOutput(r);
    expect(result).toMatchObject({ verdict: "failed", category: "not_visible", repair_verdict: "failed_retest" });
    expect(result.spoken_summary).toContain(REPAIR_TEXT.failed_retest);
    expect(result.spoken_summary).toMatch(/visible.*overlap.*pointer-events/i);
    expect(result.spoken_summary.length).toBeLessThanOrEqual(200);
    expect(result.spoken_summary).not.toContain(SENTINEL);
    expect(connectedSubset(r)).not.toHaveProperty("spoken_summary");
    expect(spokenSummary({ ...r, category: "tap_intercepted" })).toBe(REPAIR_TEXT.failed_retest);
});
