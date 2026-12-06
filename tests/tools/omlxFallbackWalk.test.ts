/**
 * Automatic role fallback for saved-role oMLX requests.
 * Every walk runs through runInfer with the real cross-process device lease on a test
 * port: a second acquisition or a second recovery in one request would block or show up
 * in the counts below. Model IDs are synthetic; nothing here names a real model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInfer, _resetLayer1HistoryCacheForTest, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { OmlxError, acquireOmlxLease, type OmlxTarget, type LocalGeneration } from "../../src/utils/omlxProvider.js";
import { resolveLocalCodingTuning } from "../../src/utils/localCodingTuning.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { ask, FALLBACK_ONE, FALLBACK_TWO, GIB, OUTPUT, PRIMARY, refusal, walk, type WalkOptions } from "./omlxFallbackHarness.js";

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("a primary that is admitted", () => {
    it("serves the primary with no fallback fields, one lease and one recovery", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "omlx", model_picked: PRIMARY, output: OUTPUT, gate_outcome: { status: "success" } });
        expect(result.fallback_from).toBeUndefined();
        expect(result.fallback_attempts).toBeUndefined();
        expect(h.detected()).toEqual([PRIMARY]);
        expect(h.omlx.acquire).toHaveBeenCalledTimes(1);
        expect(h.omlx.recover).toHaveBeenCalledTimes(1);
    });
    it("with no fallback list behaves as before: no walk fields, same attempts", async () => {
        const h = await walk();
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "omlx", model_picked: PRIMARY });
        expect(Object.keys(result)).not.toContain("fallback_from");
        expect(Object.keys(result)).not.toContain("fallback_attempts");
        expect(result.attempts).toEqual([{ tier: "omlx", reason: "authenticated_model_detected" }]);
    });
    it("a refused primary with no list keeps its refusal reason and today's text, with no wait-and-retry", async () => {
        const h = await walk();
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        await expect(runInfer(ask({ escalation: undefined }), h.deps)).rejects.toThrow(/no backend produced output/);
        expect(h.detected()).toEqual([PRIMARY]);
        expect(h.omlx.reclaim).toHaveBeenCalledTimes(1);
    });
});

describe("memory pressure after reclaim", () => {
    it("serves the first fallback and reports where it came from", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask({ local_backend: undefined }), h.deps);
        expect(result).toMatchObject({ backend: "omlx", model_picked: FALLBACK_ONE, output: OUTPUT, gate_outcome: { status: "success" },
            fallback_from: { model: PRIMARY, reason: "omlx_memory_pressure" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_memory_pressure" }],
            selection: { source: "role_assignment", requested_model: PRIMARY, actual_model: FALLBACK_ONE } });
        expect(h.generated()).toEqual([FALLBACK_ONE]);
        expect(h.omlx.acquire).toHaveBeenCalledTimes(1);
        expect(h.omlx.recover).toHaveBeenCalledTimes(1);
        // The verdict was read once for the request, before any candidate generated.
        expect(h.events.filter(event => event === "classify")).toHaveLength(1);
        expect(h.events.indexOf("classify")).toBeLessThan(h.events.indexOf("generate:" + FALLBACK_ONE));
    });
});

describe("context window", () => {
    it("serves a fitting fallback when the primary's window cannot hold the packet, and skips one that does not fit", async () => {
        const h = await walk({ advertised: { [PRIMARY]: 2_000, [FALLBACK_ONE]: 2_000, [FALLBACK_TWO]: 65_536 }, fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        const result = await runInfer(ask({ prompt: "Draft a Python helper. " + "x".repeat(3_000) }), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_TWO, fallback_from: { model: PRIMARY, reason: "omlx_ctx_insufficient" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_ctx_insufficient" }, { model: FALLBACK_ONE, reason: "omlx_ctx_insufficient" }] });
        expect(h.generated()).toEqual([FALLBACK_TWO]);
        expect(h.omlx.acquire).toHaveBeenCalledTimes(1);
    });
    it("a primary that is not advertised falls back before any classification of its own", async () => {
        const h = await walk({ advertised: { [FALLBACK_ONE]: 65_536 }, fallbacks: [FALLBACK_ONE] });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY, reason: "omlx_model_not_advertised" } });
        expect(h.omlx.acquire).toHaveBeenCalledTimes(1);
        expect(h.omlx.recover).toHaveBeenCalledTimes(1);
    });
});

describe("not admitted, one retry, and a chain of refusals", () => {
    it("retries the primary once, then the first fallback serves with the primary's reason", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        h.script(PRIMARY, refusal("omlx_not_admitted"), refusal("omlx_not_admitted"));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY, reason: "omlx_not_admitted" } });
        expect(result.fallback_attempts).toEqual([{ model: PRIMARY, reason: "omlx_not_admitted" }, { model: PRIMARY, reason: "omlx_not_admitted" }]);
        expect(h.requested.filter(model => model === PRIMARY)).toHaveLength(2);
        expect(result.attempts).toContainEqual({ tier: PRIMARY, reason: "omlx_primary_retry" });
    });
    it("a primary and a first fallback refused before generation leave the second fallback to serve", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        h.reclaim(FALLBACK_ONE, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_TWO, fallback_from: { model: PRIMARY, reason: "omlx_memory_pressure" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_memory_pressure" }, { model: FALLBACK_ONE, reason: "omlx_memory_pressure" }] });
        expect(h.generated()).toEqual([FALLBACK_TWO]);
        expect(h.omlx.acquire).toHaveBeenCalledTimes(1);
    });
});

describe("a busy victim", () => {
    it("busy on the first try, idle on the retry: the primary serves, with an attempt entry for the retry", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.reclaim(PRIMARY, "omlx_reclaim_victim_busy", "ok");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: PRIMARY, output: OUTPUT });
        expect(result.fallback_from).toBeUndefined();
        expect(result.attempts).toContainEqual({ tier: PRIMARY, reason: "omlx_primary_retry" });
        expect(result.fallback_attempts).toEqual([{ model: PRIMARY, reason: "omlx_reclaim_victim_busy" }]);
        expect(h.detected()).toEqual([PRIMARY]);
    });
    it("busy on the first try and on the retry: the first fallback serves", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.reclaim(PRIMARY, "omlx_reclaim_victim_busy", "omlx_reclaim_victim_busy");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY, reason: "omlx_reclaim_victim_busy" } });
    });
    it("a fallback whose victim is busy is skipped at once (no retry) and the next one serves", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        h.reclaim(FALLBACK_ONE, "omlx_reclaim_victim_busy", "ok");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_TWO });
        expect(result.fallback_attempts).toContainEqual({ model: FALLBACK_ONE, reason: "omlx_reclaim_victim_busy" });
        expect(h.omlx.reclaim.mock.calls.filter(call => (call[0] as OmlxTarget).model === FALLBACK_ONE)).toHaveLength(1);
    });
    it("holds the device lease through the primary's wait", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE], tuning: { primaryRetryWaitMs: 150 } });
        h.reclaim(PRIMARY, "omlx_reclaim_victim_busy", "ok");
        let sawBusy = false;
        const second = vi.fn(async () => { sawBusy = true; return acquireOmlxLease(h.port, { stateDirectory: h.stateDirectory, deadlineMs: Date.now() + 40 }).then(() => "acquired", () => "busy"); });
        const running = runInfer(ask(), h.deps);
        await vi.waitFor(() => expect(h.events).toContain("reclaim:" + PRIMARY));
        expect(await second()).toBe("busy");
        expect(sawBusy).toBe(true);
        await running;
    });
});

describe("a missing idle-unload route", () => {
    it("falls back to a fitting model, and refuses one that needs eviction with its reason", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        h.reclaim(PRIMARY, "omlx_idle_unload_unsupported");
        h.reclaim(FALLBACK_ONE, "omlx_idle_unload_unsupported");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_TWO, fallback_from: { model: PRIMARY, reason: "omlx_idle_unload_unsupported" } });
        expect(result.fallback_attempts).toEqual([{ model: PRIMARY, reason: "omlx_idle_unload_unsupported" },
            { model: FALLBACK_ONE, reason: "omlx_idle_unload_unsupported" }]);
    });
    it("asks reclaim to classify its failures only while a list is in effect", async () => {
        const withList = await walk({ fallbacks: [FALLBACK_ONE] });
        await runInfer(ask(), withList.deps);
        expect(withList.omlx.reclaim.mock.calls[0][4]).toMatchObject({ classifyFailures: true });
        const without = await walk();
        await runInfer(ask(), without.deps);
        expect(without.omlx.reclaim.mock.calls[0][4]).toMatchObject({ classifyFailures: false });
    });
});

describe("every candidate refused", () => {
    it("report mode returns the primary's reason with every attempt, and the walk is reported", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        h.reclaim(FALLBACK_ONE, "omlx_reclaim_victim_busy");
        h.reclaim(FALLBACK_TWO, "omlx_idle_unload_unsupported");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", output: "", model_picked: null, gate_outcome: { status: "refused", reason: "omlx_memory_pressure", served_anyway: false },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_memory_pressure" }, { model: FALLBACK_ONE, reason: "omlx_reclaim_victim_busy" },
                { model: FALLBACK_TWO, reason: "omlx_idle_unload_unsupported" }] });
        expect(result.fallback_from).toBeUndefined();
        expect(h.generated()).toEqual([]);
    });
    it("serve mode keeps the existing thrown text", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        h.reclaim(FALLBACK_ONE, "omlx_memory_pressure");
        await expect(runInfer(ask({ escalation: undefined }), h.deps)).rejects.toThrow(/^prism_infer: no backend produced output\. attempts=/);
    });
    it("with no list the refusal behaves as before", async () => {
        const h = await walk();
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        await expect(runInfer(ask(), h.deps)).rejects.toThrow(/no backend produced output/);
    });
    it("a primary not offered by the server and no fallback offered reports the primary's refusal in report mode", async () => {
        const h = await walk({ advertised: {}, fallbacks: [FALLBACK_ONE] });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_model_not_advertised" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_model_not_advertised" }, { model: FALLBACK_ONE, reason: "omlx_model_not_advertised" }] });
        expect(h.omlx.acquire).not.toHaveBeenCalled();
    });
});

describe("a fallback that starts and fails", () => {
    it("reports its own failure with fallback_from, structurally, and the second fallback receives nothing", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_not_admitted");
        h.script(PRIMARY, refusal("omlx_not_admitted"));
        h.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", output: "", gate_outcome: { status: "refused", reason: "omlx_failed" },
            fallback_from: { model: PRIMARY, reason: "omlx_not_admitted" } });
        expect(result.gate_outcome?.reason).not.toBe("omlx_not_admitted");
        expect(h.requested.filter(model => model === FALLBACK_TWO)).toEqual([]);
        expect(h.detected()).not.toContain(FALLBACK_TWO);
    });
});

describe("nothing falls back once generation started, or for any other reason", () => {
    const contender = (h: Awaited<ReturnType<typeof walk>>) => { h.omlx.listLoaded.mockResolvedValue(new Set(["other-user-model"])); };
    const scenarios: Array<[string, (h: Awaited<ReturnType<typeof walk>>) => void, Partial<WalkOptions>?, Partial<PrismInferArgs>?]> = [
        ["Ollama resident before classification", contender],
        ["Ollama appears during classification", h => {
            let calls = 0; h.omlx.listLoaded.mockImplementation(async () => new Set(++calls > 1 ? ["other-user-model"] : []));
        }],
        ["a Layer 1 refusal", () => {}, { verdict: "OBVIOUS_RESERVED" }],
        ["a classifier error", () => {}, { verdict: "ERROR" }],
        ["a quarantined provider", h => { h.omlx.acquire.mockRejectedValue(new OmlxError("omlx_provider_quarantined")); }],
        ["a refusal after generation completed (final memory check)", h => {
            h.script(PRIMARY, async () => { h.state.free = 1 * GIB; return { ok: true, text: OUTPUT, doneReason: "stop" }; });
        }],
        ["generation that reports itself started and failed", h => { h.script(PRIMARY, refusal("omlx_failed", true)); }],
        ["think_only", h => { h.script(PRIMARY, { ok: false, reason: "think_only", generationStarted: true }); }],
        ["a timeout after start", h => { h.script(PRIMARY, signal => new Promise<LocalGeneration>(resolve => signal.addEventListener("abort", () => resolve({ ok: false, reason: "timeout" })))); }, {}, { timeout_ms: 400 }],
        ["a quality-gate failure", h => { h.script(PRIMARY, { ok: true, text: "I am sorry, I cannot help.", doneReason: "stop" }); }, {}, { prompt: "Return only source code. Implement function readFacts from facts.txt." }],
        ["a repair call refused at admission", h => {
            h.script(PRIMARY, { ok: true, text: "function unrelated() { return null; }", doneReason: "stop" });
            h.reclaim(PRIMARY, "ok", "omlx_memory_pressure");
        }, {}, { prompt: "Return only source code. Implement function readFacts from facts.txt." }],
    ];
    it.each(scenarios)("%s: no fallback admission", async (_name, arrange, options = {}, args = {}) => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], ...options });
        arrange(h);
        const result = await runInfer(ask(args), h.deps).catch(error => error as Error);
        expect(h.detected()).toEqual([PRIMARY]);
        expect(h.generated().filter(model => model !== PRIMARY)).toEqual([]);
        if (!(result instanceof Error)) expect(result.fallback_from).toBeUndefined();
        expect(h.omlx.generate).not.toHaveBeenCalledWith(expect.objectContaining({ model: FALLBACK_ONE }), expect.anything(), expect.anything());
    });
    it("a mid-generation watcher refusal does not fall back either", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        let started = false;
        h.script(PRIMARY, async () => { started = true; await new Promise(resolve => setTimeout(resolve, 1_500)); return { ok: true, text: OUTPUT, doneReason: "stop" }; });
        h.omlx.listLoaded.mockImplementation(async () => new Set(started ? ["other-user-model"] : []));
        const result = await runInfer(ask(), h.deps).catch(error => error as Error);
        expect(h.detected()).toEqual([PRIMARY]);
        expect(h.generated()).toEqual([PRIMARY]);
        if (!(result instanceof Error)) expect(result.fallback_from).toBeUndefined();
    }, 10_000);
    it("the handler's free-memory gate is not a fallback trigger either", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.state.free = 1 * GIB;
        const result = await runInfer(ask(), h.deps).catch(error => error as Error);
        expect(h.detected()).toEqual([PRIMARY]);
        expect(h.generated()).toEqual([]);
        if (!(result instanceof Error)) expect(result.fallback_from).toBeUndefined();
    });
});

describe("an explicit local_model never falls back", () => {
    it.each([{ local_model: PRIMARY }, { local_model: PRIMARY, local_backend: undefined }])("%j", async overrides => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask(overrides as Partial<PrismInferArgs>), h.deps).catch(error => error as Error);
        expect(h.detected()).toEqual([PRIMARY]);
        expect(h.generated()).toEqual([]);
        expect(result).toBeInstanceOf(Error);
    });
    it("is labelled as an explicit selection when it serves", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        const result = await runInfer(ask({ local_model: PRIMARY }), h.deps);
        expect(result).toMatchObject({ model_picked: PRIMARY, selection: { source: "explicit", requested_model: PRIMARY, actual_model: PRIMARY } });
        const viaRole = await runInfer(ask({ local_backend: undefined }), (await walk({ fallbacks: [FALLBACK_ONE] })).deps);
        expect(viaRole.selection).toMatchObject({ source: "role_assignment" });
    });
});

describe("no candidate reaches generation without a clean classifier verdict", () => {
    it.each(["omlx_model_not_advertised", "omlx_ctx_insufficient"])("a reserved prompt after a primary refused for %s ends in layer1_reserved", async reason => {
        const h = await walk({ fallbacks: [FALLBACK_ONE],
            advertised: reason === "omlx_model_not_advertised" ? { [FALLBACK_ONE]: 65_536 } : { [PRIMARY]: 100, [FALLBACK_ONE]: 65_536 }, verdict: "OBVIOUS_RESERVED" });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" } });
        expect(h.requested).toEqual([]);
        expect(h.generated()).toEqual([]);
    });
    it("a classifier error after a primary refused ends in omlx_classifier_error", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE], advertised: { [FALLBACK_ONE]: 65_536 }, verdict: "ERROR" });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_error" } });
        expect(h.generated()).toEqual([]);
    });
    it("the verdict is read once and covers every candidate", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        h.reclaim(FALLBACK_ONE, "omlx_memory_pressure");
        await runInfer(ask(), h.deps);
        expect(vi.mocked(h.deps.callLayer1!)).toHaveBeenCalledTimes(1);
    });
});

describe("the reserve setting and the scoped generate wrapper", () => {
    it("the reserve reaches reclaim, and the handler's own memory gate, for every candidate", async () => {
        const raised = await walk({ fallbacks: [FALLBACK_ONE], tuning: { reserveBytes: 6 * GIB } });
        await runInfer(ask(), raised.deps);
        expect(raised.omlx.reclaim.mock.calls[0][4]).toMatchObject({ reserveBytes: 6 * GIB });
        const gated = await walk({ fallbacks: [FALLBACK_ONE], tuning: { reserveBytes: 40 * GIB } });
        const stopped = await runInfer(ask(), gated.deps);
        expect(stopped).toMatchObject({ backend: "refused", gate_outcome: { reason: "ram_insufficient" },
            fallback_attempts: [{ model: PRIMARY, reason: "ram_insufficient" }] });
        expect(gated.omlx.generate).not.toHaveBeenCalled();
        expect(gated.detected()).toEqual([PRIMARY]);
    });
    it("a result the wrapper rewrites keeps its started flag: an incomplete answer never falls back", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.deps.requireConfirmedLocalExhaustion = true;
        h.script(PRIMARY, { ok: true, text: OUTPUT, doneReason: "length" });
        const result = await runInfer(ask(), h.deps).catch(error => error as Error);
        expect(result).toBeInstanceOf(Error);
        expect(h.detected()).toEqual([PRIMARY]);
        expect(h.generated()).toEqual([PRIMARY]);
    });
    it("a refusal before any start still walks on in the same mode, through the same wrapper", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.deps.requireConfirmedLocalExhaustion = true;
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY, reason: "omlx_memory_pressure" } });
    });
});

describe("a corrupt stored fallback value, a truncated list and a corrupt tuning value", () => {
    it("proceeds without fallback and says so in the attempts", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.deps.localCodingFallbacks = async () => ({ fallbacks: {}, raw: "{broken", invalid: true });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps).catch(error => error as Error);
        expect(h.detected()).toEqual([PRIMARY]);
        expect(result).toBeInstanceOf(Error);
        expect(String((result as Error).message)).toContain("local_coding_fallbacks_invalid");
    });
    it("a served call reports the corrupt value", async () => {
        const h = await walk();
        h.deps.localCodingFallbacks = async () => ({ fallbacks: {}, raw: "{broken", invalid: true });
        const result = await runInfer(ask(), h.deps);
        expect(result.attempts).toContainEqual({ tier: "omlx", reason: "local_coding_fallbacks_invalid" });
        expect(result.model_picked).toBe(PRIMARY);
    });
    it("a list longer than the limit now in force is truncated at use, and the attempts say so", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], tuning: { maxFallbacks: 1, primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        h.reclaim(FALLBACK_ONE, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps).catch(error => error as Error);
        expect(h.detected()).toEqual([PRIMARY, FALLBACK_ONE]);
        expect(h.generated()).toEqual([]);
        expect(String(result instanceof Error ? result.message : JSON.stringify(result))).toContain("local_coding_fallbacks_truncated");
    });
    it("an entry equal to the primary is skipped at use", async () => {
        const h = await walk({ fallbacks: [PRIMARY, FALLBACK_ONE] });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps);
        expect(result.model_picked).toBe(FALLBACK_ONE);
        expect(h.detected()).toEqual([PRIMARY, FALLBACK_ONE]);
    });
    it("a corrupt tuning value is reported and the defaults apply", async () => {
        const h = await walk();
        h.deps.localCodingTuning = async () => ({ tuning: resolveLocalCodingTuning(), raw: "{broken", invalid: true });
        const result = await runInfer(ask(), h.deps);
        expect(result.attempts).toContainEqual({ tier: "omlx", reason: "local_coding_tuning_invalid" });
    });
});

describe("the minimum remaining budget", () => {
    it("a candidate is not tried with less than the minimum left, and the skip is reported", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0, minRemainingBudgetMs: 600_000 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask({ timeout_ms: 20_000 }), h.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_memory_pressure" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_memory_pressure" }, { model: FALLBACK_ONE, reason: "omlx_fallback_budget_exhausted" }] });
        expect(h.detected()).toEqual([PRIMARY]);
    });
    it("the primary's first try is exempt", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE], tuning: { minRemainingBudgetMs: 600_000 } });
        const result = await runInfer(ask({ timeout_ms: 20_000 }), h.deps);
        expect(result.model_picked).toBe(PRIMARY);
    });
});

describe("a primary that was retried and then started", () => {
    it("with a list, reports its own failure structurally instead of the stale refusal", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        h.script(PRIMARY, refusal("omlx_not_admitted"), refusal("omlx_failed", true));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { status: "refused", reason: "omlx_failed" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_not_admitted" }, { model: PRIMARY, reason: "omlx_failed" }] });
        expect(result.fallback_from).toBeUndefined();
        expect(h.requested.filter(model => model === PRIMARY)).toHaveLength(2);
        expect(h.detected()).toEqual([PRIMARY]);
    });
    it("without a list, behaves as before: the thrown text, with no walk fields", async () => {
        const h = await walk();
        h.script(PRIMARY, refusal("omlx_failed", true));
        await expect(runInfer(ask(), h.deps)).rejects.toThrow(/no backend produced output/);
    });
});

describe("a synthetic installer catalogue entry as the classifier", () => {
    const SYNTHETIC_CLASSIFIER = "synthetic-catalogue-classifier";
    afterEach(() => { vi.doUnmock("../../src/utils/omlxSetup.js"); vi.resetModules(); });
    it("is the only classifier ID the provider sees, next to the synthetic primary and fallback", async () => {
        // The catalogue is the one place a classifier ID lives; replace it for this fresh module graph.
        vi.resetModules();
        vi.doMock("../../src/utils/omlxSetup.js", async importOriginal => ({ ...await importOriginal<typeof import("../../src/utils/omlxSetup.js")>(),
            OMLX_CLASSIFIER_CATALOGUE: Object.freeze([{ id: SYNTHETIC_CLASSIFIER, role: "classifier" }]) }));
        const storage = await import("../../src/storage/configStorage.js");
        const original = await storage.getSetting("omlx_classifier_model_v1", "", { fresh: true });
        await storage.setSetting("omlx_classifier_model_v1", SYNTHETIC_CLASSIFIER);
        try {
            const harness = await import("./omlxFallbackHarness.js");
            const handler = await import("../../src/tools/prismInferHandler.js");
            const h = await harness.walk({ fallbacks: [harness.FALLBACK_ONE] });
            h.deps.callLayer1 = undefined;   // the real classifier, through the provider
            h.omlx.generate.mockImplementation(async (target: OmlxTarget) => {
                h.requested.push(target.model);
                return target.model === SYNTHETIC_CLASSIFIER ? { ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" } : { ok: true, text: OUTPUT, doneReason: "stop" };
            });
            h.reclaim(harness.PRIMARY, "omlx_memory_pressure");
            const result = await handler.runInfer(harness.ask(), h.deps);
            expect(result.model_picked).toBe(harness.FALLBACK_ONE);
            const seen = new Set([...h.omlx.detect.mock.calls.map(call => call[0]),
                ...h.omlx.generate.mock.calls.map(call => (call[0] as OmlxTarget).model),
                ...h.omlx.reclaim.mock.calls.map(call => (call[0] as OmlxTarget).model)]);
            expect([...seen].sort()).toEqual([harness.FALLBACK_ONE, harness.PRIMARY, SYNTHETIC_CLASSIFIER].sort());
            expect(seen.has(OMLX_CLASSIFIER_CATALOGUE[0].id)).toBe(false);
        } finally { await storage.setSetting("omlx_classifier_model_v1", original); }
    });
});
