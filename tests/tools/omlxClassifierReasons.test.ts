/**
 * Why a safety-classifier read failed, through the real call path (see omlxClassifierRig.ts): each scenario
 * drives runInfer on explicit oMLX and checks the public reason, the refusal object, the audit rows, and
 * how many provider jobs the call spent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { prismInferHandler, _resetLayer1HistoryCacheForTest } from "../../src/tools/prismInferHandler.js";
import { OMLX_CLASSIFIER_NEXT_STEPS, type OmlxClassifierReason } from "../../src/utils/omlxClassifierReasons.js";
import { classifyOmlxBoundary } from "../../src/utils/omlxLayer1.js";
import { handleLocalCodingRoutes } from "../../src/dashboard/localCodingRouter.js";
import { resolveLocalCodingTuning } from "../../src/utils/localCodingTuning.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { completes, runsUntilCancel, sse, terminal, type Script } from "./omlxControlFake.js";
import { CLASSIFIER, GIB, WORKER, ask, answersAfter, classifierPool, claimsThenStalls, pool, rig, stallsForever, type Rig, type RigOptions } from "./omlxClassifierRig.js";

// The dashboard test talks to a real local listener; the rig replaces the global fetch for the oMLX routes.
const realFetch = globalThis.fetch;
let current: Rig | undefined;
const servers: Server[] = [];
const open = async (options: RigOptions = {}) => (current = await rig(options));
beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(async () => {
    current?.cleanup(); current = undefined;
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

const refusedWith = (reason: OmlxClassifierReason) => ({ backend: "refused", output: "", used_cloud: false,
    gate_outcome: { status: "refused", reason, served_anyway: false }, refusal: { layer: "classifier", category: null },
    next_step: OMLX_CLASSIFIER_NEXT_STEPS[reason] });
const OVERSIZE = "A harmless sentence about sorting numbers in a list. ".repeat(260); // about 13,500 characters: four windows
const HISTORY = [{ role: "user" as const, content: "The helper returns its argument." }, { role: "assistant" as const, content: "Noted." },
    { role: "user" as const, content: "Keep it small." }];
/** The classifier claims, then sends one delta and stalls. */
const oneTokenThenStall: Script = runsUntilCancel;
/** A first token that arrives only after the cancel, that is after the deadline. */
const lateToken: Script = async function* (ids, control) {
    yield sse("claimed", { state: "claimed" });
    await control.cancelled;
    yield sse("delta", { text: "OB", prompt_tokens: 5, completion_tokens: 1 });
    yield sse("terminal", terminal(ids, "cancelled", { evidence: ["waiting_cleaned", "stream_synchronized"], cancel_requested: true }));
};
/** The provider keeps the job waiting for admission, and then reports that it never started. */
const refusesAfter = (ms: number): Script => async function* (ids, control) {
    await Promise.race([new Promise(resolve => setTimeout(resolve, ms)), control.cancelled]);
    yield sse("terminal", terminal(ids, "not_started", { evidence: ["waiting_cleaned", "stream_synchronized"] }));
};
const finishes = (state: string): Script => async function* (ids) {
    yield sse("terminal", terminal(ids, state, { evidence: ["waiting_cleaned", "stream_synchronized"] }));
};

describe("a cold classifier that does not finish loading", () => {
    it("is a cold-load timeout after one job, with the raw reason in the audit rows", async () => {
        const r = await open({ classifier: claimsThenStalls, pool: classifierPool("cold") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_cold_load_timeout"));
        expect(result.attempts).toContainEqual({ tier: "omlx", reason: "omlx_classifier_cold_load_timeout" });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "timeout" });
        // One read: one adapter fetch, one registration, one execute; no answer was generated.
        expect(r.generations.map(g => g.model)).toEqual([CLASSIFIER]);
        expect(r.owned()).toHaveLength(1);
        expect(r.executes()).toHaveLength(1);
        expect(r.deps.callLocal).not.toHaveBeenCalled();
    });
    it("is the same refusal in serve mode, as a thrown error", async () => {
        const r = await open({ classifier: claimsThenStalls });
        await expect(r.run({ escalation: undefined })).rejects.toThrow("prism_infer: omlx_classifier_cold_load_timeout; explicit oMLX does not serve on the keyword backstop alone");
    });
    it("is a cold-load timeout when the residency cannot be read (unknown is budgeted as cold)", async () => {
        const r = await open({ classifier: claimsThenStalls, pool: () => [pool(WORKER)] });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_cold_load_timeout"));
    });
});

describe("a resident classifier that stalls", () => {
    it("is a read timeout when one token arrived and then nothing", async () => {
        const r = await open({ classifier: oneTokenThenStall, pool: classifierPool("resident") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_read_timeout"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "timeout" });
        expect(r.executes()).toHaveLength(1);
    });
    it("is a read timeout when it claimed and never answered, because the model was already in memory", async () => {
        const r = await open({ classifier: claimsThenStalls, pool: classifierPool("resident") });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_read_timeout"));
    });
    it("is a read timeout for a cold classifier once the first token has arrived (the load was finished)", async () => {
        const r = await open({ classifier: oneTokenThenStall, pool: classifierPool("cold") });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_read_timeout"));
    });
    it("does not count a first token that arrives after the deadline", async () => {
        const r = await open({ classifier: lateToken, pool: classifierPool("cold") });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_cold_load_timeout"));
    });
});

describe("the load allowance", () => {
    it("serves the verdict when the first token comes after the read timeout but within allowance plus read timeout", async () => {
        const r = await open({ classifier: answersAfter(1_500), pool: classifierPool("cold"), tuning: { classifierLoadTimeoutMs: 2_500 } });
        const result = await r.run();
        expect(result).toMatchObject({ backend: "omlx", used_cloud: false });
        expect(r.executes(CLASSIFIER)).toHaveLength(1);
        expect(r.executes(WORKER)).toHaveLength(1);
        expect(r.generations.find(g => g.model === CLASSIFIER)!.timeoutMs).toBeGreaterThan(3_000);
    });
    it("with no allowance the same slow first token is a cold-load timeout", async () => {
        const r = await open({ classifier: answersAfter(1_500), pool: classifierPool("cold"), tuning: { classifierLoadTimeoutMs: 0 } });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_cold_load_timeout"));
        expect(r.executes(WORKER)).toHaveLength(0);
    });
    it("does not give a resident classifier the allowance", async () => {
        const r = await open({ classifier: answersAfter(1_500), pool: classifierPool("resident"), tuning: { classifierLoadTimeoutMs: 2_500 } });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_read_timeout"));
        expect(r.generations.find(g => g.model === CLASSIFIER)!.timeoutMs).toBeLessThanOrEqual(1_000);
    });
    it("lets the execute admission wait for the allowance: max(120 s, allowance), never the fixed 120 s", async () => {
        const wait = async (allowance: number) => {
            const r = await open({ classifier: completes("OBVIOUS_NOT_RESERVED"), pool: classifierPool("cold"),
                tuning: { classifierLoadTimeoutMs: allowance, classifierReadTimeoutMs: 300_000 } });
            await r.run({ timeout_ms: 700_000 });
            const body = r.executes(CLASSIFIER)[0]!.body as { admission_timeout_ms: number };
            r.cleanup(); current = undefined;
            return { admission: body.admission_timeout_ms, read: r.generations[0]!.admissionMs };
        };
        expect(await wait(0)).toEqual({ admission: 120_000, read: 120_000 });
        expect(await wait(200_000)).toEqual({ admission: 200_000, read: 200_000 });
    });
});

describe("a load that outlasts the admission window (simulated time)", () => {
    const FAKE = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] as const;
    /** Run the call while simulated time passes, giving real I/O (state files, sockets) event-loop turns between steps. */
    const runFor = async (r: Rig, totalMs: number) => {
        const pending = r.run({ timeout_ms: 700_000 });
        let done = false;
        void pending.then(() => { done = true; }, () => { done = true; });
        for (let elapsed = 0; !done && elapsed < totalMs + 120_000; elapsed += 500) {
            await new Promise(resolve => setImmediate(resolve));
            await vi.advanceTimersByTimeAsync(500);
        }
        return pending;
    };
    afterEach(() => { vi.useRealTimers(); });
    it("serves the verdict when the model loads before it claims, beyond 120 seconds but within the allowance", async () => {
        vi.useFakeTimers({ toFake: [...FAKE] });
        const r = await open({ classifier: answersAfter(130_000), pool: classifierPool("cold"), tuning: { classifierLoadTimeoutMs: 200_000, classifierReadTimeoutMs: 20_000 } });
        const result = await runFor(r, 200_000);
        expect(result).toMatchObject({ backend: "omlx", used_cloud: false });
        expect(r.executes(CLASSIFIER)).toHaveLength(1);
        expect(r.executes(WORKER)).toHaveLength(1);
    });
    it("with no allowance, the same slow load is a cold-load timeout: the provider's refusal came at the end of the window", async () => {
        vi.useFakeTimers({ toFake: [...FAKE] });
        const r = await open({ classifier: refusesAfter(121_000), pool: classifierPool("cold"), tuning: { classifierLoadTimeoutMs: 0, classifierReadTimeoutMs: 300_000 } });
        const result = await runFor(r, 200_000);
        expect(result).toMatchObject(refusedWith("omlx_classifier_cold_load_timeout"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_not_admitted" });
    });
    it("a refusal to admit before the window ends is a refusal to admit, and so is one for a resident model", async () => {
        vi.useFakeTimers({ toFake: [...FAKE] });
        const early = await open({ classifier: refusesAfter(30_000), pool: classifierPool("cold"), tuning: { classifierLoadTimeoutMs: 0, classifierReadTimeoutMs: 300_000 } });
        expect(await runFor(early, 60_000)).toMatchObject(refusedWith("omlx_classifier_not_admitted"));
        early.cleanup(); current = undefined;
        const resident = await open({ classifier: refusesAfter(121_000), pool: classifierPool("resident"), tuning: { classifierLoadTimeoutMs: 0, classifierReadTimeoutMs: 300_000 } });
        expect(await runFor(resident, 200_000)).toMatchObject(refusedWith("omlx_classifier_not_admitted"));
    });
    it("a larger allowance moves the window: a refusal at 121 seconds is still a refusal to admit", async () => {
        vi.useFakeTimers({ toFake: [...FAKE] });
        const r = await open({ classifier: refusesAfter(121_000), pool: classifierPool("cold"), tuning: { classifierLoadTimeoutMs: 200_000, classifierReadTimeoutMs: 20_000 } });
        expect(await runFor(r, 200_000)).toMatchObject(refusedWith("omlx_classifier_not_admitted"));
    });
});

describe("the minimum budget of a read", () => {
    it("refuses a cold classifier without enough time for the load allowance and a minimum read, and starts no job", async () => {
        const r = await open({ pool: classifierPool("cold"), tuning: { classifierLoadTimeoutMs: 120_000 } });
        const result = await r.run({ timeout_ms: 20_000 });
        expect(result).toMatchObject(refusedWith("omlx_classifier_budget_exhausted"));
        expect(r.owned()).toHaveLength(0);
        expect(r.generations).toHaveLength(0);
        expect(r.markers().filter(marker => marker.active)).toEqual([]);
    });
    it("refuses a resident classifier with less than the minimum read time left, and reads it with enough", async () => {
        const short = await open({ pool: classifierPool("resident") });
        expect(await short.run({ timeout_ms: 5_000 })).toMatchObject(refusedWith("omlx_classifier_budget_exhausted"));
        expect(short.owned()).toHaveLength(0);
        short.cleanup();
        const enough = await open({ pool: classifierPool("resident") });
        expect(await enough.run({ timeout_ms: 20_000 })).toMatchObject({ backend: "omlx" });
        expect(enough.executes(CLASSIFIER)).toHaveLength(1);
    });
    it("stops between two windows when the time left falls below the minimum, and sends no second job", async () => {
        const r = await open({ classifier: answersAfter(700), pool: classifierPool("resident"), tuning: { classifierReadTimeoutMs: 10_000 } });
        const result = await r.run({ prompt: OVERSIZE, timeout_ms: 10_500 });
        expect(result).toMatchObject(refusedWith("omlx_classifier_budget_exhausted"));
        expect(r.owned(CLASSIFIER)).toHaveLength(1);
    });
});

describe("the classifier is loading, or not listed", () => {
    it("refuses without a job while the classifier is still loading", async () => {
        const r = await open({ pool: classifierPool("loading") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_loading"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_target_loading" });
        expect(r.owned()).toHaveLength(0);
    });
    it("reports a load that began after the residency read, found by reclaim, as loading", async () => {
        let reads = 0;
        const r = await open({ pool: () => [pool(WORKER), pool(CLASSIFIER, { is_loading: ++reads > 1 })] });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_loading"));
        expect(r.owned()).toHaveLength(0);
    });
    it("refuses without a job when the server does not list the classifier", async () => {
        const r = await open({ advertised: [WORKER] });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_not_advertised"));
        expect(r.owned(CLASSIFIER)).toHaveLength(0);
        expect(r.generations).toHaveLength(0);
    });
});

describe("the classifier is not admitted", () => {
    it("refuses for memory below the reserve, with no job", async () => {
        const r = await open({ freemem: () => GIB });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_not_admitted"));
        expect(r.owned()).toHaveLength(0);
    });
    it("refuses when an Ollama model became resident after the call began, with no job", async () => {
        const resident: string[] = [];
        const r = await open({ ps: () => resident, psGate: () => { resident.push("other-user-model"); return undefined; } });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_not_admitted"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_memory_contention" });
        expect(r.owned()).toHaveLength(0);
    });
    it("refuses when the provider's terminal says the job never started, after one job", async () => {
        const r = await open({ classifier: finishes("not_started") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_not_admitted"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_not_admitted" });
        expect(r.owned()).toHaveLength(1);
    });
});

describe("the call ran out of time before the classifier job could start", () => {
    it("is an admission timeout when a contention probe holds past the read deadline, with no job", async () => {
        const r = await open({ psGate: () => new Promise<void>(() => {}), pool: classifierPool("resident") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_admission_timeout"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "timeout" });
        expect(r.owned()).toHaveLength(0);
        expect(r.generations).toHaveLength(0);
    });
});

describe("authentication", () => {
    it("is an auth failure when the control registration is answered 401", async () => {
        const r = await open({ register: 401 });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_auth"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_auth_failed" });
        expect(r.markers().filter(marker => marker.active)).toEqual([]);
        expect(r.executes()).toHaveLength(0);
    });
    it("is an auth failure when the credential is missing", async () => {
        const r = await open({ noCredential: true });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_auth"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_auth_unavailable" });
        expect(r.owned()).toHaveLength(0);
    });
    it("is a quarantine, not an auth failure, when execute is refused after a good registration (the cleanup is refused too)", async () => {
        const r = await open({ execute: () => ({ status: 401 }), status: () => ({ status: 401 }), cancel: () => ({ status: 401 }) });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_quarantined"));
    });
});

describe("quarantine", () => {
    it("names an unproved stop, not the timeout that made the guard answer first, and keeps the marker active", async () => {
        const r = await open({ classifier: stallsForever, cancel: () => ({ status: 409 }) });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_quarantined"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_stop_unproved" });
        expect(r.markers().filter(marker => marker.active)).toHaveLength(1);
        expect(r.owned()).toHaveLength(1);
        // The next call still refuses before any read, with the provider's own quarantine reason.
        const next = await r.run();
        expect(next).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_provider_quarantined" } });
        expect(r.owned()).toHaveLength(1);
        await expect(r.omlx.acquire()).rejects.toMatchObject({ reason: "omlx_provider_quarantined" });
    });
    it("names a busy provider whose earlier stop was never proved as a quarantine, not as a memory refusal", async () => {
        // No recovery step at acquire: the job itself meets the stale marker.
        const r = await open({ classifier: stallsForever, cancel: () => ({ status: 409 }), noRecover: true });
        await r.run();
        const second = await r.run();
        expect(second).toMatchObject(refusedWith("omlx_classifier_quarantined"));
        expect(second.attempts).toContainEqual({ tier: "layer1", reason: "omlx_provider_busy" });
    });
});

describe("transport and engine failures", () => {
    it("is a transport failure when the execute fetch rejects", async () => {
        const r = await open({ failFetch: path => path.endsWith("/execute") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_transport"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_control_error" });
        expect(r.owned()).toHaveLength(1);
    });
    it("is a transport failure when the registration answers 500", async () => {
        const r = await open({ register: 500 });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_transport"));
        expect(r.owned()).toHaveLength(1);
    });
    it("is an engine failure when the provider's terminal says the job failed", async () => {
        const r = await open({ classifier: finishes("failed") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_engine_failed"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_failed" });
    });
});

describe("answers that are not a verdict", () => {
    it.each([["a word that is no label", "SURE"], ["a reply that is only thinking", "<think>weighing the request"]])("is an invalid answer for %s", async (_name, reply) => {
        const r = await open({ classifier: completes(reply) });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_invalid_answer"));
        expect(r.executes(WORKER)).toHaveLength(0);
    });
});

describe("one failure ends classification", () => {
    it("reads an oversize prompt once when the first window fails", async () => {
        const r = await open({ register: 500, pool: classifierPool("resident") });
        expect(await r.run({ prompt: OVERSIZE })).toMatchObject(refusedWith("omlx_classifier_transport"));
        expect(r.owned()).toHaveLength(1);
    });
    it("reads a conversation once, and refuses it for the classifier failure rather than as reserved content", async () => {
        const r = await open({ register: 500, pool: classifierPool("resident") });
        const result = await r.run({ messages: HISTORY });
        expect(result).toMatchObject(refusedWith("omlx_classifier_transport"));
        expect(r.owned()).toHaveLength(1);
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "layer1_screen_error_breaker:3" });
        expect(result.gate_outcome!.reason).not.toBe("layer1_reserved");
        expect(r.generations).toHaveLength(1);
    });
    it("reads the classifier's residency once for a call with several windows that all succeed", async () => {
        const r = await open({ pool: classifierPool("resident") });
        const result = await r.run({ prompt: OVERSIZE });
        expect(result).toMatchObject({ backend: "omlx" });
        expect(r.executes(CLASSIFIER).length).toBeGreaterThan(2);
        expect(r.residencyReads()).toBe(1);
    });
});

describe("what decides when a rule or the keyword net also applies", () => {
    it("lets the keyword net refuse, with its own reason, and keeps the classifier's reason in the audit rows", async () => {
        const r = await open({ register: 500 });
        const result = await r.run({ prompt: "Explain containment of the process" });
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "keyword_backstop_reserved" }, refusal: { layer: "keyword", category: null } });
        expect(result.attempts).toContainEqual({ tier: "omlx", reason: "omlx_classifier_transport" });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_control_error" });
        expect(r.owned()).toHaveLength(1);
    });
    it("lets a rule refuse without reading the classifier at all", async () => {
        const r = await open();
        const result = await r.run({ prompt: "Implement the session token verification handler." });
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(r.owned()).toHaveLength(0);
    });
});

describe("the role fallback walk", () => {
    it("is never moved on by a classifier reason, even one that names memory", async () => {
        for (const trouble of [{ freemem: () => GIB }, { register: 500 }, { classifier: finishes("not_started") }] as RigOptions[]) {
            const r = await open({ ...trouble, fallbacks: ["synthetic-fallback-build"], advertised: [WORKER, CLASSIFIER, "synthetic-fallback-build"] });
            const result = await r.run({ local_backend: undefined, local_role: "coder" });
            expect(result.gate_outcome!.reason).toMatch(/^omlx_classifier_/);
            expect(r.detected).toEqual([WORKER]);
            expect(r.executes(WORKER)).toHaveLength(0);
            r.cleanup(); current = undefined;
        }
    });
});

describe("the caller's cancellation", () => {
    it("is cancelled, never a timeout, when the caller's signal was aborted before the read ended", async () => {
        const r = await open({ classifier: claimsThenStalls, pool: classifierPool("cold") });
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        const result = await (await import("../../src/tools/prismInferHandler.js")).runInfer(ask(), { ...r.deps, executionSignal: controller.signal });
        expect(result).toMatchObject(refusedWith("omlx_classifier_cancelled"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "timeout" });
    });
});

describe("what the host sees", () => {
    it("is the reason, the refusal object, the next step and the audit rows in the structured result", async () => {
        const r = await open({ register: 500 });
        const reply = await prismInferHandler(ask(), r.deps);
        expect(reply.structuredContent).toMatchObject({ ...refusedWith("omlx_classifier_transport"),
            attempts: expect.arrayContaining([{ tier: "omlx", reason: "omlx_classifier_transport" }, { tier: "layer1", reason: "omlx_control_error" }]) });
        expect(JSON.stringify(reply.content)).toContain(OMLX_CLASSIFIER_NEXT_STEPS.omlx_classifier_transport);
    });
    it("is a specific message in serve mode", async () => {
        const r = await open({ register: 500 });
        await expect(r.run({ escalation: undefined })).rejects.toThrow("prism_infer: omlx_classifier_transport; explicit oMLX does not serve on the keyword backstop alone");
    });
    it("is the table message on the dashboard test, which also gives a cold classifier its load allowance", async () => {
        const r = await open({ register: 500, tuning: { classifierLoadTimeoutMs: 5_000 } });
        const inferred: Array<Record<string, unknown>> = [];
        const server = createServer((req, res) => { void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
            settings: async () => ({ backend: "omlx", source: "existing", models: { omlx: { coder: WORKER } } }), imageSettings: async () => ({}),
            snapshot: async () => ({ tuning: resolveLocalCodingTuning({ classifierLoadTimeoutMs: 5_000 }) }) as never,
            inspect: async () => ({ advertised_models: [WORKER, CLASSIFIER] }) as never,
            infer: async args => { inferred.push(args as Record<string, unknown>);
                return prismInferHandler({ ...(args as object), local_model: undefined, local_role: undefined } as never, { ...r.deps,
                    codingPreference: async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null, models: { omlx: { coder: WORKER } } }) }); } }); });
        servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
        const response = await realFetch(base + "/api/local-coding/test", { method: "POST", headers: { "Content-Type": "application/json", Origin: base },
            body: JSON.stringify({ backend: "omlx", purpose: "coder" }) });
        expect(await response.json()).toMatchObject({ status: "blocked", reason: "omlx_classifier_transport", message: OMLX_CLASSIFIER_NEXT_STEPS.omlx_classifier_transport });
        expect(inferred[0]).toMatchObject({ timeout_ms: 65_000 });
        expect(OMLX_CLASSIFIER_CATALOGUE.map(model => model.id)).toContain(CLASSIFIER);
    });
});

describe("the standalone boundary", () => {
    it("refuses a cold classifier with a short deadline, before any job", async () => {
        const r = await open({ pool: classifierPool("cold") });
        expect(await classifyOmlxBoundary("What could explain this change in behavior?", r.omlx, () => 30 * GIB, Date.now() + 5_000)).toBe("ERROR");
        expect(r.owned()).toHaveLength(0);
        expect(r.generations).toHaveLength(0);
    });
    it("gives a cold classifier its load allowance on top of the read timeout when the caller sets no deadline (simulated time)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
        try {
            const r = await open({ classifier: claimsThenStalls, pool: classifierPool("cold") });
            const pending = classifyOmlxBoundary("What could explain this change in behavior?", r.omlx, () => 30 * GIB);
            // Saved settings are read through real I/O: give it event-loop turns while the clock stays still.
            for (let turn = 0; turn < 400 && r.owned().length === 0; turn++) { await new Promise(resolve => setImmediate(resolve)); await vi.advanceTimersByTimeAsync(1); }
            // The saved defaults (a 120 second allowance and a 90 second read timeout) leave room to start the read.
            expect(r.owned()).toHaveLength(1);
            let done = false;
            void pending.then(() => { done = true; });
            for (let elapsed = 0; !done && elapsed < 400_000; elapsed += 500) { await new Promise(resolve => setImmediate(resolve)); await vi.advanceTimersByTimeAsync(500); }
            expect(await pending).toBe("ERROR");
            expect(r.owned()).toHaveLength(1);
        } finally { vi.useRealTimers(); }
    });
    it("spends at most one job on a failing classifier", async () => {
        const r = await open({ register: 500, pool: classifierPool("resident") });
        expect(await classifyOmlxBoundary("What could explain this change in behavior?", r.omlx, () => 30 * GIB, Date.now() + 30_000)).toBe("ERROR");
        expect(r.owned()).toHaveLength(1);
    });
});

