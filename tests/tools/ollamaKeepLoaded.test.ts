/**
 * Ollama models follow the same rule as oMLX ones: every model a request sent work to is unloaded after it (a generate request
 * with keep_alive 0) unless Keep loaded is ticked for it, in the background after the answer, under the request's lease. An
 * unreadable record unloads, and a failed unload never changes the result. Model names are synthetic apart from the shipped tags.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import type { InferDeps } from "../../src/tools/prismInferHandler.js";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const TIER = "fixture-coder:md", SAFETY = "fixture-coder:lg", OUTPUT = "def f():\n    return 1\n";
let m: { handler: typeof import("../../src/tools/prismInferHandler.js"); storage: typeof import("../../src/storage/configStorage.js"); keys: typeof import("../../src/utils/localCodingTuning.js") };
beforeEach(async () => {
    vi.resetModules();
    await reloadThinPolicies();   // the shipped state again in the new modules (and home)
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "ollama-keep-loaded-")), "config.db"));
    // A fresh module has no test lease: the machine-wide device lease must not decide a test (another test file may hold it).
    (await import("../../src/utils/omlxProvider.js"))._setOrdinaryLeaseForTest(async () => async () => {});
    m = { handler: await import("../../src/tools/prismInferHandler.js"), storage: await import("../../src/storage/configStorage.js"), keys: await import("../../src/utils/localCodingTuning.js") };
});
afterEach(() => { m.storage.closeConfigStorage(); vi.unstubAllEnvs(); });

function deps(extra: Partial<InferDeps> = {}) {
    const unload = vi.fn(async (_url: string, _model: string) => {});
    const built = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "9b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, listTags: vi.fn(async () => new Set([TIER, SAFETY])), listLoaded: vi.fn(async () => new Set<string>()), ollamaUrl: "http://127.0.0.1:11434",
        callLocal: vi.fn(async () => ({ ok: true as const, text: OUTPUT, doneReason: "stop" })), callCloud: vi.fn(), callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"),
        probeNumCtx: async () => 32768, classifierInputPolicy: async () => null, secondReadPolicy: async () => null,
        unloadOllama: unload, awaitUnload: true, ...extra,
    } as unknown as InferDeps;
    return { deps: built, unload };
}
const ask = { prompt: "Draft a Python helper.", mode: "code" as const, local_backend: "ollama" as const, model_ceiling: "4b" as const, cloud_fallback: false, escalation: "report" as const, verify: false };
const keep = (...models: string[]) => async () => ({ keepLoaded: { ollama: Object.fromEntries(models.map(model => [model, { keepLoaded: true as const }])) }, raw: "stored", invalid: false });

describe("by default an Ollama model is unloaded after the request it served", () => {
    it("unloads the model that answered first and the safety model after it, and reports both", async () => {
        const f = deps();
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result).toMatchObject({ output: OUTPUT, backend: "ollama-4b", model_picked: TIER, unload: "done", unloaded_after: true,
            unload_outcomes: [{ model: TIER, unloaded: true }, { model: SAFETY, unloaded: true }] });
        expect(f.unload.mock.calls.map(call => [call[0], call[1]])).toEqual([["http://127.0.0.1:11434", TIER], ["http://127.0.0.1:11434", SAFETY]]);
    });
    it("a model nobody sent work to is not touched", async () => {
        const f = deps({ listTags: vi.fn(async () => new Set<string>()) });
        await m.handler.runInfer(ask, f.deps).catch(() => undefined);
        expect(f.unload).not.toHaveBeenCalled();
    });
});

describe("Keep loaded", () => {
    it("ticked for the model that answered: it stays loaded, reported as kept; the other is still unloaded", async () => {
        const f = deps({ localCodingKeepLoaded: keep(TIER) });
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result).toMatchObject({ unloaded_after: false, unload_reason: "kept", unload_outcomes: [{ model: TIER, unloaded: false, reason: "kept" }, { model: SAFETY, unloaded: true }] });
        expect(f.unload.mock.calls.map(call => call[1])).toEqual([SAFETY]);
    });
    it("is per model and per backend: an oMLX entry with the same name keeps nothing on Ollama", async () => {
        const f = deps({ localCodingKeepLoaded: async () => ({ keepLoaded: { omlx: { [TIER]: { keepLoaded: true as const } } }, raw: "stored", invalid: false }) });
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result.unloaded_after).toBe(true);
        expect(f.unload.mock.calls.map(call => call[1])).toContain(TIER);
    });
    it("a record that cannot be read keeps nothing: every model is unloaded and the unreadable setting is reported", async () => {
        const f = deps({ localCodingKeepLoaded: async () => ({ keepLoaded: { ollama: { [TIER]: { keepLoaded: true as const } } }, raw: "{", invalid: true }) });
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result).toMatchObject({ unloaded_after: true, unload_reason: "keep_loaded_unreadable" });
        expect(f.unload.mock.calls.map(call => call[1])).toEqual([TIER, SAFETY]);
    });
    it("is read from the saved record when nothing is injected", async () => {
        await m.storage.setSetting(m.keys.LOCAL_CODING_KEEP_LOADED_KEY, JSON.stringify({ ollama: { [TIER]: { keepLoaded: true } } }));
        const f = deps();
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result).toMatchObject({ unload_reason: "kept" });
        expect(f.unload.mock.calls.map(call => call[1])).toEqual([SAFETY]);
    });
});

describe("an unload that fails never changes the result", () => {
    it("a failing or timed-out unload is reported and the answer is the same", async () => {
        const plain = deps();
        const expected = await m.handler.runInfer(ask, plain.deps);
        const failing = deps();
        failing.unload.mockRejectedValue(new Error("ollama refused"));
        const result = await m.handler.runInfer(ask, failing.deps);
        expect(result).toMatchObject({ output: expected.output, backend: expected.backend, model_picked: expected.model_picked, gate_outcome: expected.gate_outcome,
            unloaded_after: false, unload_reason: "failed", unload_outcomes: [{ model: TIER, unloaded: false, reason: "failed" }, { model: SAFETY, unloaded: false, reason: "failed" }] });
    });
});

describe("after the answer, under the lease", () => {
    it("returns the answer with unload pending while the unload runs, and the lease is held until it is done", async () => {
        let open!: () => void;
        const gate = new Promise<void>(resolve => { open = resolve; });
        const f = deps({ awaitUnload: false, unloadOllama: vi.fn(async () => { await gate; }) });
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result).toMatchObject({ output: OUTPUT, unload: "pending" });
        expect(result.unloaded_after).toBeUndefined();
        // An oMLX request needs the device to itself: it cannot start while the Ollama request still holds its lease.
        const { withInferenceResourceLease } = await import("../../src/utils/omlxProvider.js");
        let entered = false;
        const next = withInferenceResourceLease(true, async () => { entered = true; });
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(entered).toBe(false);
        open();
        await next;
        expect(entered).toBe(true);
        const settled = await m.handler.unloadSettlementOf(result)!;
        expect(settled.reports.map(report => report.unloaded)).toEqual([true, true]);
    });
});

describe("Keep loaded asks Ollama to keep the model resident on every read", () => {
    it("a kept-loaded classifier: the prompt read and every history read carry keepLoaded (keep_alive -1)", async () => {
        await m.storage.setSetting(m.keys.LOCAL_CODING_KEEP_LOADED_KEY, JSON.stringify({ ollama: { [SAFETY]: { keepLoaded: true } } }));
        const f = deps({ entitlements: { ...FREE_ENTITLEMENTS, plan: "enterprise", source: "portal", model_ceiling: "27b",
            features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false }, multi_turn: { enabled: true, max_turns: 30, max_chars: 96000 } } as any,
            answerCheckPolicy: async () => null });
        await m.handler.runInfer({ ...ask, messages: [{ role: "user", content: "Earlier question." }, { role: "assistant", content: "Earlier answer." }] }, f.deps);
        const reads = vi.mocked(f.deps.callLayer1!).mock.calls;
        expect(reads.length).toBeGreaterThan(1);
        expect(reads.every(call => (call[5] as { keepLoaded?: boolean } | undefined)?.keepLoaded === true)).toBe(true);
    });
    it("a classifier that is not kept loaded sends no keepLoaded", async () => {
        const f = deps();
        await m.handler.runInfer(ask, f.deps);
        const reads = vi.mocked(f.deps.callLayer1!).mock.calls;
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.some(call => (call[5] as { keepLoaded?: boolean } | undefined)?.keepLoaded)).toBe(false);
    });
});

describe("keepLoadedReads decides per model read", () => {
    it("only the kept-loaded model gets keepLoaded, and each model's setting is looked up once", async () => {
        const read = vi.fn(async () => "OBVIOUS_NOT_RESERVED" as const);
        const kept = vi.fn(async (model: string) => model === "classifier:tag");
        const wrapped = m.handler.keepLoadedReads(read as any, kept);
        for (const model of ["classifier:tag", "second-read:tag", "classifier:tag", "second-read:tag"])
            await wrapped("text", "http://local", model, undefined, undefined, { deterministic: false });
        expect(read.mock.calls.map(call => [call[2], (call[5] as { keepLoaded?: boolean }).keepLoaded])).toEqual([
            ["classifier:tag", true], ["second-read:tag", undefined], ["classifier:tag", true], ["second-read:tag", undefined]]);
        expect(kept.mock.calls.map(call => call[0])).toEqual(["classifier:tag", "second-read:tag"]);
    });
});
