/**
 * A model that served an oMLX request is unloaded after it, through the server's idle-unload route, under the
 * device lease the request still holds: whatever its role (saved model, fallback, or the safety model's read),
 * unless its keep-loaded setting is on. A pinned model is never unloaded. Nothing here changes the request's result.
 * Model IDs are synthetic; nothing names a real model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInfer, prismInferHandler, noteUnload, unloadNoteOf, unloadSettlementOf, _resetLayer1HistoryCacheForTest } from "../../src/tools/prismInferHandler.js";
import { acquireOmlxLease, createOmlxTarget, unloadIdleOmlxModel, withInferenceResourceLease, type OmlxTarget, type OmlxUnloadOutcome } from "../../src/utils/omlxProvider.js";
import { ask, CLASSIFIER, FALLBACK_ONE, FALLBACK_TWO, OUTPUT, PRIMARY, refusal, walk } from "./omlxFallbackHarness.js";

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("after a request a served model is unloaded unless it is kept loaded", () => {
    it("unloads the saved model that served, once, before the lease is released, and reports it", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE] });
        let leaseHeldDuringUnload: boolean | undefined;
        h.omlx.unloadIdle.mockImplementation(async (target: OmlxTarget) => {
            h.events.push("unload:" + target.model);
            leaseHeldDuringUnload = await acquireOmlxLease(h.port, { stateDirectory: h.stateDirectory, deadlineMs: Date.now() + 40 }).then(() => false, () => true);
            return { unloaded: true };
        });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: PRIMARY, output: OUTPUT, unloaded_after: true,
            unload_outcomes: [{ model: PRIMARY, unloaded: true }] });
        expect(result.unload_reason).toBeUndefined();
        expect(h.unloaded()).toEqual([PRIMARY]);
        expect(leaseHeldDuringUnload).toBe(true);
        expect(h.events.indexOf("unload:" + PRIMARY)).toBeGreaterThan(h.events.indexOf("generate:" + PRIMARY));
        expect(h.events.indexOf("unload:" + PRIMARY)).toBeLessThan(h.events.indexOf("release"));
    });
    it("a fallback that served is unloaded, and only that model", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY }, unloaded_after: true,
            unload_outcomes: [{ model: FALLBACK_ONE, unloaded: true }] });
        expect(h.unloaded()).toEqual([FALLBACK_ONE]);
        expect(h.events.indexOf("unload:" + FALLBACK_ONE)).toBeLessThan(h.events.indexOf("release"));
    });
    it("a model refused before generation never started is not unloaded", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        await runInfer(ask(), h.deps);
        expect(h.unloaded()).not.toContain(PRIMARY);
    });
    it("the safety model's read is a use like any other: unset means it is unloaded too", async () => {
        const h = await walk({ unloadable: true });
        h.deps.callLayer1 = undefined;
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: PRIMARY, output: OUTPUT, unloaded_after: true,
            unload_outcomes: [{ model: PRIMARY, unloaded: true }, { model: CLASSIFIER, unloaded: true }] });
        // The model that answered goes first; the safety model, which a slow unload must not hold up the answering one for, goes last.
        expect(h.unloaded()).toEqual([PRIMARY, CLASSIFIER]);
    });
    it("a model that served in two roles is unloaded once", async () => {
        const h = await walk({ unloadable: true, advertised: { [PRIMARY]: 65_536, [CLASSIFIER]: 65_536 }, fallbacks: [CLASSIFIER] });
        h.deps.callLayer1 = undefined;
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: CLASSIFIER, unloaded_after: true });
        expect(h.unloaded()).toEqual([CLASSIFIER]);
    });
});

describe("keep loaded", () => {
    it("on: the saved model stays loaded, reported as kept", async () => {
        const h = await walk({ unloadable: true, keepLoaded: [PRIMARY] });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: PRIMARY, output: OUTPUT, unloaded_after: false, unload_reason: "kept",
            unload_outcomes: [{ model: PRIMARY, unloaded: false, reason: "kept" }] });
        expect(h.omlx.unloadIdle).not.toHaveBeenCalled();
    });
    it("on for a fallback: no unload; on for another model does not keep this one", async () => {
        const kept = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], keepLoaded: [FALLBACK_ONE] });
        kept.reclaim(PRIMARY, "omlx_memory_pressure");
        expect(await runInfer(ask(), kept.deps)).toMatchObject({ model_picked: FALLBACK_ONE, unloaded_after: false, unload_reason: "kept" });
        expect(kept.unloaded()).toEqual([]);
        const other = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], keepLoaded: [PRIMARY] });
        other.reclaim(PRIMARY, "omlx_memory_pressure");
        expect(await runInfer(ask(), other.deps)).toMatchObject({ model_picked: FALLBACK_ONE, unloaded_after: true });
        expect(other.unloaded()).toEqual([FALLBACK_ONE]);
    });
    it("the setting follows the model, not the role: the same model kept as safety model and as fallback", async () => {
        const h = await walk({ unloadable: true, advertised: { [PRIMARY]: 65_536, [CLASSIFIER]: 65_536 }, fallbacks: [CLASSIFIER], keepLoaded: [CLASSIFIER] });
        h.deps.callLayer1 = undefined;
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: CLASSIFIER, unloaded_after: false, unload_reason: "kept" });
        expect(h.unloaded()).toEqual([]);
    });
    it("a stored record that cannot be read enables nothing: the model is unloaded, and the unreadable setting is reported", async () => {
        const h = await walk({ unloadable: true, keepLoaded: [PRIMARY] });
        h.deps.localCodingKeepLoaded = async () => ({ keepLoaded: { omlx: { [PRIMARY]: { keepLoaded: true as const } } }, raw: "{", invalid: true });
        expect(await runInfer(ask(), h.deps)).toMatchObject({ output: OUTPUT, unloaded_after: true, unload_reason: "keep_loaded_unreadable",
            unload_outcomes: [{ model: PRIMARY, unloaded: true, reason: "keep_loaded_unreadable" }] });
        expect(h.unloaded()).toEqual([PRIMARY]);
        const failing = await walk({ unloadable: true });
        failing.deps.localCodingKeepLoaded = async () => { throw new Error("storage unavailable"); };
        expect(await runInfer(ask(), failing.deps)).toMatchObject({ output: OUTPUT, unloaded_after: true, unload_reason: "keep_loaded_unreadable" });
        expect(failing.unloaded()).toEqual([PRIMARY]);
    });
    it("an unreadable record never overrides the server's pin: a pinned model is still left alone", async () => {
        const h = await walk({ unloadable: true });
        h.deps.localCodingKeepLoaded = async () => ({ keepLoaded: {}, raw: "{", invalid: true });
        h.unload(PRIMARY, { unloaded: false, reason: "pinned" });
        expect(await runInfer(ask(), h.deps)).toMatchObject({ output: OUTPUT, unloaded_after: false, unload_reason: "pinned" });
    });
});

describe("an unload that does not happen never changes the request", () => {
    const refusals: Array<[string, OmlxUnloadOutcome]> = [["busy", { unloaded: false, reason: "busy" }], ["route_missing", { unloaded: false, reason: "route_missing" }],
        ["timeout", { unloaded: false, reason: "timeout" }], ["pinned", { unloaded: false, reason: "pinned" }]];
    it.each(refusals)("%s: the answer is served unchanged and the reason is reported", async (reason, outcome) => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE] });
        h.reclaim(PRIMARY, "omlx_memory_pressure");
        h.unload(FALLBACK_ONE, outcome);
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, output: OUTPUT, gate_outcome: { status: "success" },
            fallback_from: { model: PRIMARY, reason: "omlx_memory_pressure" }, unloaded_after: false, unload_reason: reason });
        expect(h.unloaded()).toEqual([FALLBACK_ONE]);
    });
    it("an unload that throws is reported as failed and changes nothing", async () => {
        const h = await walk({ unloadable: true });
        h.omlx.unloadIdle.mockRejectedValue(new Error("boom"));
        expect(await runInfer(ask(), h.deps)).toMatchObject({ output: OUTPUT, gate_outcome: { status: "success" }, unloaded_after: false, unload_reason: "failed" });
    });
    it("a runtime without the idle-unload capability reports nothing and serves as before", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE] });
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ output: OUTPUT });
        expect(Object.keys(result)).not.toContain("unloaded_after");
        expect(Object.keys(result)).not.toContain("unload_outcomes");
    });
});

describe("a model that was never admitted is never unloaded", () => {
    it("the saved model not admitted, a fallback serving: only the fallback is unloaded", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE] });
        h.script(PRIMARY, refusal("omlx_not_admitted"), refusal("omlx_not_admitted"));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY, reason: "omlx_not_admitted" },
            unloaded_after: true, unload_outcomes: [{ model: FALLBACK_ONE, unloaded: true }] });
        expect(h.requested.filter(model => model === PRIMARY).length).toBeGreaterThan(0);
        expect(h.unloaded()).toEqual([FALLBACK_ONE]);
    });
    it("every candidate not admitted: nothing is unloaded at all", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.script(PRIMARY, refusal("omlx_not_admitted"));
        h.script(FALLBACK_ONE, refusal("omlx_not_admitted"));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused" });
        expect(h.unloaded()).toEqual([]);
        expect(Object.keys(result)).not.toContain("unload_outcomes");
    });
    it("a generation that failed after starting still counts as served", async () => {
        const h = await walk({ unloadable: true });
        h.script(PRIMARY, refusal("omlx_failed", true));
        await runInfer(ask(), h.deps).catch(() => undefined);
        expect(h.unloaded()).toEqual([PRIMARY]);
    });
});

describe("the answer is returned before the unloads, which finish under the lease", () => {
    function blocked(h: Awaited<ReturnType<typeof walk>>) {
        let open!: () => void;
        const gate = new Promise<void>(resolve => { open = resolve; });
        h.omlx.unloadIdle.mockImplementation(async (target: OmlxTarget) => { h.events.push("unload:" + target.model); await gate; h.events.push("unloaded:" + target.model); return { unloaded: true }; });
        return open;
    }
    const lease = (h: Awaited<ReturnType<typeof walk>>) => acquireOmlxLease(h.port, { stateDirectory: h.stateDirectory, deadlineMs: Date.now() + 60 })
        .then(async release => { await release(); return "free"; }, () => "held");
    it("returns the answer with unload pending while the unload is still running, and the device stays held until it is done", async () => {
        const h = await walk({ unloadable: true, backgroundUnload: true });
        const open = blocked(h);
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ output: OUTPUT, model_picked: PRIMARY, gate_outcome: { status: "success" }, unload: "pending" });
        expect(result.unloaded_after).toBeUndefined();
        expect(h.events).toContain("unload:" + PRIMARY);
        expect(h.events).not.toContain("unloaded:" + PRIMARY);
        expect(h.events).not.toContain("release");
        expect(await lease(h)).toBe("held");
        open();
        const settled = await unloadSettlementOf(result)!;
        expect(settled.reports).toEqual([{ model: PRIMARY, unloaded: true }]);
        expect(h.events.indexOf("unloaded:" + PRIMARY)).toBeLessThan(h.events.indexOf("release"));
        expect(await lease(h)).toBe("free");
    });
    it("answers within its own latency, however long the unload takes", async () => {
        const h = await walk({ unloadable: true, backgroundUnload: true });
        const open = blocked(h);
        const started = Date.now();
        const result = await runInfer(ask(), h.deps);
        await new Promise(resolve => setTimeout(resolve, 150));
        expect(result.latency_ms).toBeLessThan(150);
        expect(Date.now() - started).toBeGreaterThanOrEqual(150);
        open();
        await unloadSettlementOf(result);
    });
    it("a cancelled caller does not cancel the unload", async () => {
        const h = await walk({ unloadable: true, backgroundUnload: true });
        const controller = new AbortController();
        const result = await runInfer(ask(), h.deps, { signal: controller.signal });
        controller.abort();
        const settled = await unloadSettlementOf(result)!;
        expect(settled.reports).toEqual([{ model: PRIMARY, unloaded: true }]);
        expect(h.unloaded()).toEqual([PRIMARY]);
    });
    it("the header, the structured result and the settlement say pending, then what happened", async () => {
        const h = await walk({ unloadable: true, backgroundUnload: true });
        h.unload(PRIMARY, { unloaded: false, reason: "busy" });
        const reply = await prismInferHandler(ask(), h.deps);
        expect(reply.structuredContent).toMatchObject({ unload: "pending" });
        expect(reply.content[0].text).toContain("unload=pending");
        await vi.waitFor(() => expect(h.events).toContain("release"));
    });
    it("a runtime that cannot unload releases the device before answering, as before", async () => {
        const h = await walk({ backgroundUnload: true });
        const result = await runInfer(ask(), h.deps);
        expect(result.unload).toBeUndefined();
        expect(h.events).toContain("release");
        expect(unloadSettlementOf(result)).toBeUndefined();
    });
    it("a failing unload still releases the device, and the answer is untouched", async () => {
        const h = await walk({ unloadable: true, backgroundUnload: true });
        h.omlx.unloadIdle.mockRejectedValue(new Error("boom"));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ output: OUTPUT, gate_outcome: { status: "success" } });
        const settled = await unloadSettlementOf(result)!;
        expect(settled.reports).toEqual([{ model: PRIMARY, unloaded: false, reason: "failed" }]);
        expect(h.events).toContain("release");
    });
    it("a fallback that failed after starting is still unloaded in the background, and the failure is the result", async () => {
        const h = await walk({ unloadable: true, backgroundUnload: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_not_admitted");
        h.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_failed" }, unload: "pending" });
        await unloadSettlementOf(result);
        expect(h.unloaded()).toEqual([FALLBACK_ONE]);
    });
});

describe("a serve-mode failure after generation started", () => {
    it("keeps its message prefix, says what became of the unload, and is recorded", async () => {
        const waiting = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        waiting.reclaim(PRIMARY, "omlx_not_admitted");
        waiting.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const error = await runInfer(ask({ escalation: undefined }), waiting.deps).catch(caught => caught as Error);
        expect(error.message).toMatch(/^prism_infer: no backend produced output\. attempts=/);
        expect(error.message).not.toContain("[unload:");
        expect(unloadNoteOf(error)).toBe("[unload: unloaded]");
        const pending = await walk({ unloadable: true, backgroundUnload: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        pending.reclaim(PRIMARY, "omlx_not_admitted");
        pending.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const failure = await runInfer(ask({ escalation: undefined }), pending.deps).catch(caught => caught as Error);
        expect(failure.message).not.toContain("[unload:");
        expect(unloadNoteOf(failure)).toBe("[unload: pending]");
        expect((await unloadSettlementOf(failure)!).reports).toEqual([{ model: FALLBACK_ONE, unloaded: true }]);
    });
    it("the tool reply carries the original text with the note, and the ledger gets a row for it", async () => {
        const h = await walk({ unloadable: true, backgroundUnload: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_not_admitted");
        h.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const reply = await prismInferHandler(ask({ escalation: undefined, local_backend: undefined }), h.deps);
        expect(reply.isError).toBe(true);
        expect(reply.content[0].text).toMatch(/^prism_infer: no backend produced output\./);
        expect(reply.content[0].text).toMatch(/\[unload: pending\]$/);
    });
});

describe("the unload after an answer is registered for shutdown", () => {
    it("is a registered background task while it runs, so shutdown waits for it within the registry's bound, and leaves the registry when done", async () => {
        const { BackgroundTaskRegistry } = await import("../../src/utils/backgroundTasks.js");
        const h = await walk({ unloadable: true, backgroundUnload: true });
        let open!: () => void;
        const gate = new Promise<void>(resolve => { open = resolve; });
        h.omlx.unloadIdle.mockImplementation(async () => { await gate; return { unloaded: true }; });
        const before = BackgroundTaskRegistry.tasks.size;
        const result = await runInfer(ask(), h.deps);
        expect(BackgroundTaskRegistry.tasks.size).toBe(before + 1);
        let waited = false;
        const waiting = BackgroundTaskRegistry.awaitAll(5_000).then(() => { waited = true; });
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(waited).toBe(false);
        open();
        await waiting;
        expect(waited).toBe(true);
        expect((await unloadSettlementOf(result)!).reports).toEqual([{ model: PRIMARY, unloaded: true }]);
        await vi.waitFor(() => expect(BackgroundTaskRegistry.tasks.size).toBe(before));
    });
});

describe("a failure whose message cannot be changed", () => {
    it("keeps its message, carries the note beside it, and is recorded", () => {
        const frozen = Object.freeze(new Error("synthetic read-only failure"));
        expect(() => noteUnload(frozen, { reports: [{ model: PRIMARY, unloaded: false, reason: "busy" }], unloadMs: 3, classifier: undefined })).not.toThrow();
        expect(frozen.message).toBe("synthetic read-only failure");
        expect(unloadNoteOf(frozen)).toBe("[unload: busy]");
        expect(unloadNoteOf(new Error("other"))).toBeUndefined();
        expect(unloadNoteOf("not an object")).toBeUndefined();
    });
    it("an ordinary failure also carries the note as a property", () => {
        const error = new Error("synthetic failure");
        noteUnload(error, undefined);
        expect(error.message).toBe("synthetic failure");
        expect((error as Error & { unload_note?: string }).unload_note).toBe("[unload: pending]");
    });
});

describe("the unload order and budget", () => {
    it("the model that answered is unloaded first and the safety model last, whatever order they were served in", async () => {
        const h = await walk({ unloadable: true });
        h.deps.callLayer1 = undefined;
        await runInfer(ask(), h.deps);
        expect(h.unloaded()).toEqual([PRIMARY, CLASSIFIER]);
    });
    it("a safety model whose unload never answers does not stop the answering model from being unloaded", async () => {
        const h = await walk({ unloadable: true });
        h.deps.callLayer1 = undefined;
        h.omlx.unloadIdle.mockImplementation(async (target: OmlxTarget, deadline: number) => {
            h.events.push("unload:" + target.model);
            if (target.model === CLASSIFIER) { await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(deadline - Date.now(), 200)))); return { unloaded: false, reason: "timeout" }; }
            return { unloaded: true };
        });
        const result = await runInfer(ask(), h.deps);
        expect(result.unload_outcomes).toEqual([{ model: PRIMARY, unloaded: true }, { model: CLASSIFIER, unloaded: false, reason: "timeout" }]);
    });
});

describe("a fallback that started and failed", () => {
    it("is still unloaded, and its own failure is the result", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE, FALLBACK_TWO], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_not_admitted");
        h.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ backend: "refused", output: "", gate_outcome: { status: "refused", reason: "omlx_failed" },
            fallback_from: { model: PRIMARY }, unloaded_after: true, unload_outcomes: [{ model: FALLBACK_ONE, unloaded: true }] });
        expect(h.unloaded()).toEqual([FALLBACK_ONE]);
    });
    it("a failed unload leaves that failure exactly as it was", async () => {
        const plain = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        plain.reclaim(PRIMARY, "omlx_not_admitted");
        plain.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const before = await runInfer(ask(), plain.deps);
        const failing = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        failing.reclaim(PRIMARY, "omlx_not_admitted");
        failing.script(FALLBACK_ONE, refusal("omlx_failed", true));
        failing.unload(FALLBACK_ONE, { unloaded: false, reason: "busy" });
        const after = await runInfer(ask(), failing.deps);
        const { unloaded_after: _a, unload_reason: _r, unload_outcomes: _o, latency_ms: _l1, ...rest } = after;
        const { unloaded_after: _a2, unload_reason: _r2, unload_outcomes: _o2, latency_ms: _l2, ...expected } = before;
        expect(rest).toEqual(expected);
        expect(after).toMatchObject({ unloaded_after: false, unload_reason: "busy" });
    });
    it("serve mode keeps the thrown failure, still unloads, and carries the outcome on the error", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_not_admitted");
        h.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const error = await runInfer(ask({ escalation: undefined }), h.deps).catch(caught => caught as Error & { unloaded_after?: boolean });
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/no backend produced output/);
        expect(h.unloaded()).toEqual([FALLBACK_ONE]);
        expect((error as { unloaded_after?: boolean }).unloaded_after).toBe(true);
    });
    it("a timeout after start still unloads, after the owned job has settled, under the lease", async () => {
        const h = await walk({ unloadable: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_not_admitted");
        h.script(FALLBACK_ONE, signal => new Promise(resolve => signal.addEventListener("abort", () => resolve({ ok: false, reason: "timeout" }))));
        const result = await runInfer(ask({ timeout_ms: 400 }), h.deps).catch(error => error as Error);
        expect(h.unloaded()).toEqual([FALLBACK_ONE]);
        expect(h.events.indexOf("unload:" + FALLBACK_ONE)).toBeLessThan(h.events.indexOf("release"));
        if (!(result instanceof Error)) expect(result.gate_outcome?.reason).toBe("timeout");
    });
});

describe("a pinned model is never unloaded", () => {
    const KEY = "synthetic-unload-provider-key";
    const row = (id: string, overrides = {}) => ({ id, loaded: true, is_loading: false, pinned: false, resident_estimated_size: 1, last_access: 0, ...overrides });
    function server(rows: unknown[], unload: () => Response = () => new Response(JSON.stringify({ status: "ok", model_id: PRIMARY }))) {
        const posts: string[] = [];
        const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/models/status")) return new Response(JSON.stringify({ models: rows }));
            posts.push(init?.method + ":" + decodeURIComponent(path));
            return unload();
        }) as unknown as typeof fetch;
        return { posts, fetchImpl };
    }
    it("through the whole request: the server reports the saved model pinned, so no unload is requested and it is reported", async () => {
        const f = server([row(PRIMARY, { pinned: true })]);
        const h = await walk({ unloadable: true });
        h.omlx.unloadIdle.mockImplementation((target: OmlxTarget, deadlineMs: number) => unloadIdleOmlxModel(createOmlxTarget(target.url, target.model, target.contextTokens, KEY), f.fetchImpl, deadlineMs));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: PRIMARY, output: OUTPUT, unloaded_after: false, unload_reason: "pinned" });
        expect(f.posts).toEqual([]);
    });
    it("a pinned model is never unloaded even when its setting is off, and an unpinned one is unloaded by the idle route only", async () => {
        const pinned = server([row(PRIMARY, { pinned: true })]);
        await expect(withInferenceResourceLease(true, () => unloadIdleOmlxModel(createOmlxTarget("http://127.0.0.1:8000/v1", PRIMARY, 8192, KEY), pinned.fetchImpl)))
            .resolves.toEqual({ unloaded: false, reason: "pinned" });
        expect(pinned.posts).toEqual([]);
        const open = server([row(PRIMARY)]);
        await expect(withInferenceResourceLease(true, () => unloadIdleOmlxModel(createOmlxTarget("http://127.0.0.1:8000/v1", PRIMARY, 8192, KEY), open.fetchImpl)))
            .resolves.toEqual({ unloaded: true });
        expect(open.posts).toEqual([`POST:/v1/models/${PRIMARY}/unload-idle`]);
    });
});
