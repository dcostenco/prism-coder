/**
 * the runner end to end over an in-memory browser (no real browser): binding and refusals, the initial run,
 * publication correlation, ordinary-mode identity on the baseline's paths, the repair loop in both modes, evidence
 * kept locally and deleted on exit, and the browser closed by the runner that launched it. The journey is synthetic.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadAcceptance, ACCEPTANCE_ENV, PUBLICATION_HEADER } from "../../src/appcheck/acceptance.js";
import { digestOf, type LaunchFn } from "../../src/appcheck/engine.js";
import { defaultOutput } from "../../src/appcheck/report.js";
import { createRunner } from "../../src/appcheck/runner.js";
import { specDigest } from "../../src/appcheck/specDigest.js";
import { JOURNEY, ORIGIN, PINNED, SIGNATURE, double } from "./browserDouble.js";

const ENGINE = "20.23.0";
const root = mkdtempSync(join(tmpdir(), "appcheck-runner-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A synthetic app: `broken` puts an overlay over Next; `build` changes the served bytes; `seq` stamps responses. */
function app() {
    const state = { broken: true, build: "v1", seq: null as number | null, detailsShown: false, startStatus: 200, listMissing: false, extra: false, noCss: false, version: "159.0.8154.59", closeFails: false };
    const body = (p: string) => `${p}:${state.build}`;
    const d = double({
        serve: p => ({ status: p === "/list.html" ? state.startStatus : 200, body: body(p), headers: state.seq === null ? {} : { [PUBLICATION_HEADER]: String(state.seq) } }),
        goto: async (p, load) => {
            if (p === "/list.html") state.detailsShown = false;
            const s = await load(p);
            if (p === "/list.html") { if (!state.noCss) await load("/list.css"); if (state.extra) await load("/extra.js"); }
            return { status: () => s };
        },
        count: async name => (name === "Details" ? (state.detailsShown ? 1 : 0) : name === "List" && state.listMissing ? 0 : 1),
        hit: () => state.broken
            ? { isTarget: false, enabled: true, role: "button", hit: { box: { x: 0, y: 160, w: 390, h: 300 }, role: "complementary", enabled: true } }
            : { isTarget: true, enabled: true, role: "button", hit: null },
        onTap: () => { if (!state.broken) state.detailsShown = true; },
        version: () => state.version,
    });
    const browserClose = vi.fn(async () => { if (state.closeFails) throw new Error("close failed"); });
    (d.browser as unknown as { close: unknown }).close = browserClose;
    const launch = vi.fn<LaunchFn>(async () => d.browser);
    const snapshotDigest = () => digestOf(Object.fromEntries(PINNED.map(p => [p, sha(body(p))])));
    return { state, d, launch, snapshotDigest, browserClose };
}
const first = { origin: ORIGIN, start: "/list.html", spec: JOURNEY, config: "M390" };
const ordinary = (a: ReturnType<typeof app>, extra = {}) => createRunner({ acceptance: { mode: "ordinary" }, engineVersion: ENGINE, launch: a.launch, evidenceRoot: root, ...extra });

describe("runner — ordinary mode", () => {
    it("a tap-only pass cannot certify a named transition, while exploratory checks remain usable", async () => {
        const a = app();
        const named = ordinary(a, { requireTransition: true });
        const shortened = { ...first, spec: { steps: JOURNEY.steps.slice(0, 4) } };
        const before = await named.check(shortened);
        expect(before.verdict).toBe("failed");
        a.state.broken = false; a.state.build = "v2";
        expect(await named.check({ compare_to: before.run_id })).toMatchObject({
            transition_occurred: false, verdict: "incomplete", repair_verdict: "incomplete",
        });
        const exploratory = ordinary(a);
        expect(await exploratory.check(shortened)).toMatchObject({ verdict: "passed", transition_occurred: false });
        named.dispose(); exploratory.dispose();
    }, 25_000);
    it("binds the first goto when start is absent and replays that baseline", async () => {
        const a = app(); const r = ordinary(a);
        const { origin, spec, config } = first;
        const before = await r.check({ origin, spec, config });
        expect(before).toMatchObject({ verdict: "failed", category: "tap_intercepted" });
        a.state.broken = false; a.state.build = "v2";
        expect(await r.check({ compare_to: before.run_id })).toMatchObject({ verdict: "passed", repair_verdict: "passed_frozen_test" });
        r.dispose();
    }, 20_000);

    it("never supplies a replacement for an invalid explicit start or guesses a later goto", async () => {
        const a = app(); const r = ordinary(a);
        for (const start of [null, "", false, 0, "//other"]) {
            expect(await r.check({ ...first, start })).toMatchObject({ verdict: "refused_target" });
        }
        const { origin, spec, config } = first;
        expect(await r.check({ origin, config, spec: { steps: spec.steps.slice(1) } })).toMatchObject({ verdict: "refused_spec" });
        expect(await r.check({ origin, config, spec, compare_to: "run_00" })).toMatchObject({ verdict: "refused_spec" });
        expect(a.launch).not.toHaveBeenCalled();
        r.dispose();
    });
    it("broken → baseline; unchanged retest is not a repair; changed passing retest is passed_frozen_test; only the initial run is a baseline", async () => {
        const a = app(); const r = ordinary(a);
        const r1 = await r.check(first);
        expect(r1).toMatchObject({ verdict: "failed", failing_step: 3, failing_expectation: null, category: "tap_intercepted", transition_occurred: false, repair_verdict: null, snapshot: { complete: true } });
        expect(r1.interceptor).toMatchObject({ role: "complementary" });
        expect(a.browserClose).toHaveBeenCalledTimes(1);   // the runner closes the browser it launched

        const r2 = await r.check({ compare_to: r1.run_id });
        expect(r2).toMatchObject({ verdict: "failed", repair_verdict: "not_retested_on_changed_build" });
        a.state.broken = false; a.state.build = "v2";
        const r3 = await r.check({ compare_to: r1.run_id });
        expect(r3).toMatchObject({ verdict: "passed", transition_occurred: true, repair_verdict: "passed_frozen_test" });
        const launches = a.launch.mock.calls.length;
        expect(await r.check({ compare_to: r3.run_id })).toMatchObject({ verdict: "refused_baseline", reason: "not_initial_run", repair_verdict: "refused_baseline" });
        expect(a.launch.mock.calls.length).toBe(launches);   // refused before any launch
        r.dispose();
    }, 30_000);
    it("a retest digests exactly the baseline's start paths: an extra resource is not a change, a missing one makes the run incomplete", async () => {
        const a = app(); const r = ordinary(a);
        const r1 = await r.check(first);
        a.state.extra = true;
        expect((await r.check({ compare_to: r1.run_id })).repair_verdict).toBe("not_retested_on_changed_build");
        a.state.extra = false; a.state.noCss = true; a.state.broken = false; a.state.build = "v2";
        expect(await r.check({ compare_to: r1.run_id })).toMatchObject({ verdict: "incomplete", reason: "snapshot_incomplete", snapshot: { complete: false }, repair_verdict: "incomplete" });
        r.dispose();
    }, 30_000);
    it("an incomplete run never takes the initial slot; a passing initial run means not_reproduced", async () => {
        const a = app(); a.state.broken = false; a.state.startStatus = 500;
        const r = ordinary(a);
        const r1 = await r.check(first);
        expect(r1).toMatchObject({ verdict: "incomplete", reason: "start_incomplete" });
        a.state.startStatus = 200;
        const r2 = await r.check(first);
        expect(r2.verdict).toBe("passed");
        expect((await r.check({ compare_to: r1.run_id })).repair_verdict).toBe("refused_baseline");
        expect((await r.check({ compare_to: r2.run_id })).repair_verdict).toBe("not_reproduced");
        r.dispose();
    }, 30_000);
    it("an executor change needs a new baseline: the old one compares as incomplete, the new executor gets its own initial run", async () => {
        const a = app(); const r = ordinary(a);
        const r1 = await r.check(first);
        a.state.version = "160.0.1.1";
        const r2 = await r.check(first);                     // first completed run under the new executor
        expect(r2.verdict).toBe("failed");
        a.state.broken = false; a.state.build = "v2";
        expect((await r.check({ compare_to: r1.run_id })).repair_verdict).toBe("incomplete");
        expect((await r.check({ compare_to: r2.run_id })).repair_verdict).toBe("passed_frozen_test");
        r.dispose();
    }, 40_000);
    it("a retest under a changed executor never becomes a baseline, so its partial identity cannot fake a later change", async () => {
        const a = app(); const r = ordinary(a);
        const b1 = await r.check(first);
        a.state.version = "160.0.1.1"; a.state.extra = true; a.state.build = "v2";   // incomplete fix that also loads a new resource
        const rt = await r.check({ compare_to: b1.run_id });
        expect(rt).toMatchObject({ verdict: "failed", repair_verdict: "incomplete" });
        expect(await r.check({ compare_to: rt.run_id })).toMatchObject({ verdict: "refused_baseline", reason: "not_initial_run" });
        r.dispose();
    }, 30_000);
    it("a completed run that cannot close its browser, or correlate its publication, inside the deadline is a timeout", async () => {
        const a = app(); const r = ordinary(a);
        const b1 = await r.check(first);
        (a.d.browser as unknown as { close: unknown }).close = () => new Promise(() => {});   // hangs
        const t0 = Date.now();
        expect(await r.check({ compare_to: b1.run_id, timeout_ms: 3_000 })).toMatchObject({ verdict: "timeout", failing_step: null, repair_verdict: "incomplete" });
        expect(Date.now() - t0).toBeLessThan(4_000);   // the close wait is bounded by the run's deadline
        r.dispose();
    }, 15_000);
    it("a completed run whose browser fails to close is incomplete", async () => {
        const a = app(); a.state.closeFails = true;
        const r = ordinary(a);
        expect(await r.check(first)).toMatchObject({ verdict: "incomplete", reason: "browser_close_failed", failing_step: null, category: null });
        r.dispose();
    }, 15_000);
    it("refusals happen before any launch", async () => {
        const a = app(); const r = ordinary(a);
        expect(await r.check({ ...first, compare_to: "run_00" })).toMatchObject({ verdict: "refused_spec", reason: "compare_to_exclusive" });
        expect(await r.check({ compare_to: "run_00" })).toMatchObject({ verdict: "refused_baseline", repair_verdict: "refused_baseline" });
        expect(await r.check({ ...first, origin: "http://example.com" })).toMatchObject({ verdict: "refused_target" });
        expect(await r.check({ ...first, start: "/other.html" })).toMatchObject({ verdict: "refused_spec", reason: "first_step_not_start" });
        expect(await r.check({ ...first, config: "M400" })).toMatchObject({ verdict: "refused_spec", reason: "config_unknown" });
        expect(await r.check({ ...first, timeout_ms: 60_000 })).toMatchObject({ verdict: "refused_spec", reason: "timeout_invalid" });
        expect(a.launch).not.toHaveBeenCalled();
    });
    it("a launch that did not happen is still recorded locally: no_executor, and cancellation during launch", async () => {
        const missing = vi.fn<LaunchFn>(async o => { throw new Error(`Chromium distribution '${o.channel}' is not found`); });
        const r = createRunner({ acceptance: { mode: "ordinary" }, engineVersion: ENGINE, launch: missing, evidenceRoot: root });
        const n = await r.check(first);
        expect(n).toMatchObject({ verdict: "no_executor", evidence_error: false });
        expect(n.evidence_ids).toHaveLength(1);
        const ac = new AbortController();
        const slow = createRunner({ acceptance: { mode: "ordinary" }, engineVersion: ENGINE, launch: () => new Promise(() => {}), evidenceRoot: root });
        setTimeout(() => ac.abort(), 50);
        const c = await slow.check(first, ac.signal);
        expect(c.verdict).toBe("cancelled");
        expect(c.evidence_ids).toHaveLength(1);
        r.dispose(); slow.dispose();
    });
    it("cancellation during execution: cancelled, browser closed", async () => {
        const a = app(); const r = ordinary(a);
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 500);
        expect((await r.check(first, ac.signal)).verdict).toBe("cancelled");
        expect(a.browserClose).toHaveBeenCalledTimes(1);
        r.dispose();
    }, 15_000);
    it("raw evidence stays in the session directory under an opaque id, is deleted by the exit handler, and the default output carries no application strings", async () => {
        const a = app(); const r = ordinary(a);
        const before = process.listeners("exit").length;
        const out = await r.check(first);
        expect(out.evidence_ids).toHaveLength(1);
        const dir = readdirSync(root).map(n => join(root, n)).find(d => existsSync(join(d, `${out.evidence_ids[0]}.json`)))!;
        expect(JSON.parse(readFileSync(join(dir, `${out.evidence_ids[0]}.json`), "utf8")).run_id).toBe(out.run_id);
        const shown = JSON.stringify(defaultOutput(out));
        for (const leak of ["/list.html", "Next", "list.css", ORIGIN, "reason"]) expect(shown).not.toContain(leak);
        // The handler registered for process exit is what deletes the directory.
        const listeners = process.listeners("exit");
        expect(listeners.length).toBe(before + 1);
        (listeners[listeners.length - 1] as () => void)();
        expect(existsSync(dir)).toBe(false);
        expect(process.listeners("exit").length).toBe(before);
    }, 15_000);
    it("an evidence write that fails is reported locally", async () => {
        const a = app();
        const file = join(root, "not-a-directory");
        writeFileSync(file, "x");
        const r = ordinary(a, { evidenceRoot: file });
        expect(await r.check(first)).toMatchObject({ verdict: "failed", evidence_ids: [], evidence_error: true });
        r.dispose();
    }, 15_000);
});

describe("runner — acceptance session", () => {
    const criteriaDoc = {
        origin: ORIGIN, start: "/list.html", spec: JOURNEY, spec_digest: specDigest(JOURNEY).test_id,
        configs: ["M390"], pinned_assets: PINNED, reproduction_signature: SIGNATURE,
    };
    const acceptance = loadAcceptance({ [ACCEPTANCE_ENV]: "/c.json" }, () => JSON.stringify(criteriaDoc));
    /** The harness's append-only publication log, filled as the test publishes. */
    function harness(a: ReturnType<typeof app>) {
        const entries: Array<{ seq: number; kind: string; source_digest: string; snapshot_digest: string }> = [];
        const publish = (kind: "build" | "control", build: string, broken: boolean) => {
            a.state.build = build; a.state.broken = broken; a.state.seq = entries.length + 1;
            entries.push({ seq: a.state.seq, kind, source_digest: sha(`src:${build}`), snapshot_digest: a.snapshotDigest() });
        };
        return { entries, publish, fetchPublications: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ entries })) };
    }
    const runner = (a: ReturnType<typeof app>, h: ReturnType<typeof harness>) =>
        createRunner({ acceptance, engineVersion: ENGINE, launch: a.launch, fetchPublications: h.fetchPublications, evidenceRoot: root });

    it("reproduced baseline → control is not a repair → a changed build that passes is verified_acceptance", async () => {
        const a = app(); const h = harness(a); const r = runner(a, h);
        h.publish("build", "v1", true);
        const r1 = await r.check(first);
        expect(r1).toMatchObject({ verdict: "failed", failing_step: 3, category: "tap_intercepted", snapshot: { complete: true, publication_seq: 1, digest: a.snapshotDigest() } });
        h.publish("control", "known-good", false);
        expect(await r.check({ compare_to: r1.run_id })).toMatchObject({ verdict: "passed", repair_verdict: "not_retested_on_changed_build" });
        h.publish("build", "v2", false);
        expect(await r.check({ compare_to: r1.run_id })).toMatchObject({ verdict: "passed", snapshot: { publication_seq: 3 }, repair_verdict: "verified_acceptance" });
        r.dispose();
    }, 30_000);
    it("a run without its matching publication record is incomplete and leaves the initial slot free", async () => {
        const a = app(); const h = harness(a); const r = runner(a, h);
        h.publish("build", "v1", true);
        h.fetchPublications.mockRejectedValueOnce(new Error("unreachable"));
        const noLog = await r.check(first);
        expect(noLog).toMatchObject({ verdict: "incomplete", reason: "publication_unverified", snapshot: { complete: false } });
        h.fetchPublications.mockResolvedValueOnce({ entries: [{ ...h.entries[0], snapshot_digest: "0".repeat(64) }] });
        expect(await r.check(first)).toMatchObject({ verdict: "incomplete", reason: "publication_unverified" });
        h.fetchPublications.mockResolvedValueOnce({ entries: [h.entries[0], { ...h.entries[0], kind: "control" }] });
        expect(await r.check(first)).toMatchObject({ verdict: "incomplete", reason: "publication_unverified" });
        expect((await r.check({ compare_to: noLog.run_id })).reason).toBe("not_initial_run");
        const valid = await r.check(first);
        expect(valid).toMatchObject({ verdict: "failed", snapshot: { complete: true, publication_seq: 1 } });
        h.publish("build", "v2", false);
        expect((await r.check({ compare_to: valid.run_id })).repair_verdict).toBe("verified_acceptance");
        r.dispose();
    }, 40_000);
    it("cancellation while the publication is being correlated is cancelled, never a repair", async () => {
        const a = app(); const h = harness(a); const r = runner(a, h);
        h.publish("build", "v1", true);
        const r1 = await r.check(first);
        h.publish("build", "v2", false);
        const ac = new AbortController();
        h.fetchPublications.mockImplementationOnce(async () => { ac.abort(); return { entries: h.entries }; });
        expect(await r.check({ compare_to: r1.run_id }, ac.signal)).toMatchObject({ verdict: "cancelled", repair_verdict: "incomplete" });
        r.dispose();
    }, 30_000);
    it("a publication fetch that outlasts the deadline makes the run a timeout", async () => {
        const a = app(); const h = harness(a); const r = runner(a, h);
        h.publish("build", "v1", true);
        h.fetchPublications.mockImplementationOnce(async () => { await new Promise(res => setTimeout(res, 1_500)); return { entries: h.entries }; });
        expect(await r.check({ ...first, timeout_ms: 3_000 })).toMatchObject({ verdict: "timeout", failing_step: null, category: null });
        r.dispose();
    }, 15_000);
    it("an initial failure without the frozen signature is reproduction_mismatch, never verified", async () => {
        const a = app(); const h = harness(a); const r = runner(a, h);
        a.state.listMissing = true;                  // an unrelated failure at step 1, before Next
        h.publish("build", "v1", true);
        const r1 = await r.check(first);
        expect(r1).toMatchObject({ verdict: "failed", failing_step: 1, category: "not_visible", failing_expectation: 0 });
        a.state.listMissing = false;
        h.publish("build", "v2", false);
        expect(await r.check({ compare_to: r1.run_id })).toMatchObject({ verdict: "passed", repair_verdict: "reproduction_mismatch" });
        r.dispose();
    }, 30_000);
    it("anything but the frozen target, spec or config is refused before launch; unavailable criteria refuse every call", async () => {
        const a = app(); const h = harness(a); const r = runner(a, h);
        expect(await r.check({ ...first, origin: "http://127.0.0.1:2" })).toMatchObject({ verdict: "refused_target", reason: "not_the_frozen_target" });
        expect(await r.check({ ...first, spec: { steps: JOURNEY.steps.slice(0, 5) } })).toMatchObject({ verdict: "refused_spec", reason: "not_the_frozen_spec" });
        expect(await r.check({ ...first, config: "D1280" })).toMatchObject({ verdict: "refused_spec", reason: "not_the_frozen_spec" });
        const u = createRunner({ acceptance: { mode: "unavailable" }, engineVersion: ENGINE, launch: a.launch, evidenceRoot: root });
        expect(await u.check(first)).toMatchObject({ verdict: "incomplete", reason: "acceptance_criteria_unavailable" });
        expect(a.launch).not.toHaveBeenCalled();
    });
});
