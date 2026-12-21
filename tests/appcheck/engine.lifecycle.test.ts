/**
 * engine lifecycle and verdict selection with an in-memory browser double (no real browser). The double routes
 * requests through the engine's own route handler, so identity, publication and delivery logic run as in a browser.
 * Each case is a reproduction from review rounds 1–2: cancellation, deadlines, cleanup, identity and precedence.
 */
import { describe, expect, it } from "vitest";
import { double, type Served } from "./browserDouble.js";
import { executeSpec, type ExecRequest } from "../../src/appcheck/engine.js";
import type { Spec } from "../../src/appcheck/specPolicy.js";

const ORIGIN = "http://127.0.0.1:1";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const heading = (name: string) => ({ by: "role" as const, role: "heading" as const, name });
const steps = (...s: Spec["steps"]): Spec => ({ steps: s });
const cartVisible = steps({ op: "goto", path: "/cart.html" }, { op: "check", expect: { kind: "visible", locator: heading("Cart") } });

const req = (spec: Spec = cartVisible, extra: Partial<ExecRequest> = {}): ExecRequest => ({ origin: ORIGIN, spec, config: "M390", ...extra });
const run = (d: ReturnType<typeof double>, ms: number, r = req(), signal?: AbortSignal) => executeSpec(d.browser, r, { deadlineAt: Date.now() + ms, signal });

describe("executeSpec lifecycle", () => {
    it("a complete run passes and records start identity from the delivered document", async () => {
        const d = double();
        const r = await run(d, 10_000);
        expect(r).toMatchObject({ verdict: "passed", start_resources: { complete: true } });
        expect(d.close).toHaveBeenCalledTimes(1);
    }, 15_000);
    it("cancellation while the context is being created: cancelled, and the late context is closed exactly once", async () => {
        const d = double();
        let arrive!: (v: unknown) => void;
        const slow = double({ newContext: () => new Promise(r => { arrive = r; }) });
        const ac = new AbortController();
        const pending = run(slow, 5000, req(), ac.signal);
        ac.abort();
        arrive(d.ctx);
        expect((await pending).verdict).toBe("cancelled");
        await sleep(20);
        expect(d.close).toHaveBeenCalledTimes(1);
    });
    it("an abort raised synchronously inside context creation still closes the returned context", async () => {
        const ac = new AbortController();
        const d = double({ newContext: ctx => { ac.abort(); return Promise.resolve(ctx); } });
        expect((await run(d, 5000, req(), ac.signal)).verdict).toBe("cancelled");
        await sleep(20);
        expect(d.close).toHaveBeenCalledTimes(1);
    });
    it("the run deadline expiring during navigation is a timeout, never a pass", async () => {
        const d = double({ goto: () => new Promise(() => {}) });
        const r = await run(d, 300);
        expect(r).toMatchObject({ verdict: "timeout", failing_step: null, category: null });
        expect(d.close).toHaveBeenCalledTimes(1);
    });
    it("the deadline or cancellation arriving while the start window settles is timeout / cancelled, never passed", async () => {
        // A goto-only spec: nothing after the settle loop would notice the deadline or the abort.
        const gotoOnly = req(steps({ op: "goto", path: "/cart.html" }));
        expect((await run(double(), 1990, gotoOnly)).verdict).toBe("timeout");
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 1990);
        expect((await run(double(), 10_000, gotoOnly, ac.signal)).verdict).toBe("cancelled");
    }, 15_000);
    it("a load slower than the 5 s cap is not_settled even when the page is already quiet", async () => {
        const d = double({ goto: async (p, load) => { const s = await load(p); await sleep(5_200); return { status: () => s }; } });
        expect(await run(d, 20_000)).toMatchObject({ verdict: "incomplete", reason: "not_settled" });
    }, 15_000);
    it("a browser error during a check is an engine error, not an application failure", async () => {
        const d = double({ count: async () => { throw new Error("Target closed"); } });
        expect(await run(d, 10_000)).toMatchObject({ verdict: "incomplete", reason: "engine_error", category: null });
    }, 15_000);
    it("a later navigation rejected without transport evidence is an engine error, not transport_failed", async () => {
        let n = 0;
        const d = double({ goto: async (p, load) => { if (++n === 2) throw new Error("Target closed"); const s = await load(p); return { status: () => s }; } });
        const r = await run(d, 10_000, req(steps({ op: "goto", path: "/cart.html" }, { op: "goto", path: "/next.html" })));
        expect(r).toMatchObject({ verdict: "incomplete", reason: "engine_error", category: null });
    }, 15_000);
    it("cancellation during a check is cancelled, not a failed expectation", async () => {
        const ac = new AbortController();
        const d = double({ count: () => new Promise(() => {}) });
        setTimeout(() => ac.abort(), 2_400);   // after the 2 s settle window, while the check is pending
        expect(await run(d, 10_000, req(), ac.signal)).toMatchObject({ verdict: "cancelled", category: null });
        expect(d.close).toHaveBeenCalledTimes(1);
    }, 15_000);
    it("a completed run whose context close fails or outlasts the deadline is not passed", async () => {
        expect(await run(double({ close: async () => { throw new Error("close failed"); } }), 10_000)).toMatchObject({ verdict: "incomplete", reason: "engine_error" });
        expect((await run(double({ close: () => sleep(1_500) }), 3_000)).verdict).toBe("timeout");
    }, 15_000);
    it("cancellation while a completed run's context is closing is cancelled, not the completed verdict", async () => {
        const ac = new AbortController();
        const d = double({ close: async () => { ac.abort(); await sleep(50); } });
        expect((await run(d, 10_000, req(), ac.signal)).verdict).toBe("cancelled");
    }, 15_000);
});

describe("executeSpec identity and precedence", () => {
    it("a response the engine failed to deliver makes the run incomplete", async () => {
        const d = double({ fulfill: async p => { if (p === "/late.js") throw new Error("delivery failed"); }, count: async () => { await d.request("/late.js"); return 1; } });
        expect(await run(d, 10_000)).toMatchObject({ verdict: "incomplete", reason: "engine_error" });
    }, 15_000);
    it("ordinary mode: later journey resources never affect identity", async () => {
        const d = double({ serve: (p, n) => ({ status: 200, body: `${p}#${n}` }), count: async () => { await d.request("/late.js"); await d.request("/late.js"); return 1; } });
        expect((await run(d, 10_000)).verdict).toBe("passed");
    }, 15_000);
    it("acceptance: every received response needs the same valid stamp, including non-200 responses", async () => {
        const acceptance = { pinnedAssets: ["/cart.html"], publicationHeader: "x-pub" };
        const stamped = (seq: string, favicon?: Served) => double({
            serve: p => p === "/favicon.ico" ? (favicon ?? { status: 404, headers: { "x-pub": seq } }) : { status: 200, headers: { "x-pub": seq } },
            goto: async (p, load) => { const s = await load(p); await load("/favicon.ico"); return { status: () => s }; },
        });
        expect((await run(stamped("3"), 10_000, req(cartVisible, { acceptance }))).verdict).toBe("passed");
        expect(await run(stamped("3", { status: 404 }), 10_000, req(cartVisible, { acceptance }))).toMatchObject({ verdict: "incomplete", reason: "publication_unstamped" });
        expect(await run(stamped("3", { status: 404, headers: { "x-pub": "4" } }), 10_000, req(cartVisible, { acceptance }))).toMatchObject({ verdict: "incomplete", reason: "mixed_publication" });
        expect(await run(stamped("0"), 10_000, req(cartVisible, { acceptance }))).toMatchObject({ verdict: "incomplete", reason: "publication_unstamped" });
        expect(await run(stamped("3"), 10_000, req(cartVisible, { acceptance: { ...acceptance, pinnedAssets: [] } }))).toMatchObject({ verdict: "incomplete", reason: "snapshot_incomplete" });
    }, 30_000);
    it("a recorded refusal outranks an incomplete start", async () => {
        const d = double({ serve: () => ({ status: 500 }), goto: async (p, load) => { d.ws("ws://127.0.0.1:2/s"); const s = await load(p); return { status: () => s }; } });
        expect(await run(d, 10_000)).toMatchObject({ verdict: "refused_target", reason: "off_origin_attempt", counts: { ws_refused: 1 } });
    }, 15_000);
    it("an uncaught page error while the last responses are delivered fails the last step as script_error", async () => {
        const d = double({
            fulfill: async p => { if (p === "/late.js") { await sleep(100); d.emit("pageerror"); } },
            count: async () => { void d.request("/late.js"); await sleep(10); return 1; },
        });
        expect(await run(d, 10_000)).toMatchObject({ verdict: "failed", failing_step: 1, category: "script_error" });
    }, 15_000);
    it("an explicit goto ends the previous activation's transition comparison", async () => {
        let reviewShown = false;
        const d = double({ count: async name => (name === "Review" ? (reviewShown ? 1 : 0) : 1), goto: async (p, load) => { if (p === "/other.html") reviewShown = true; const s = await load(p); return { status: () => s }; } });
        const r = await run(d, 10_000, req(steps(
            { op: "goto", path: "/cart.html" },
            { op: "check", expect: { kind: "hidden", locator: heading("Review") } },
            { op: "activate", locator: { by: "role", role: "button", name: "Continue" } },
            { op: "goto", path: "/other.html" },
            { op: "check", expect: { kind: "visible", locator: heading("Review") } },
        )));
        expect(r).toMatchObject({ verdict: "passed", transition_occurred: false });
    }, 15_000);
});
