/**
 * Ollama requests share the device: a request unloads a model only when it is the last request of this process using it; the
 * last user unloads it. Nothing is sent to Ollama on another machine. Which model's answer was served names the flat fields.
 * The device lease is a test lease (a module reset keeps it); synthetic ports and URLs only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import type { InferDeps } from "../../src/tools/prismInferHandler.js";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const BIG = "fixture-coder:xl", TIER = "fixture-coder:md", SAFETY = "fixture-coder:lg", OUTPUT = "def f():\n    return 1\n", URL_LOCAL = "http://127.0.0.1:11434";
let m: { handler: typeof import("../../src/tools/prismInferHandler.js"); storage: typeof import("../../src/storage/configStorage.js");
    keys: typeof import("../../src/utils/localCodingTuning.js"); usage: typeof import("../../src/utils/ollamaUnload.js") };
beforeEach(async () => {
    vi.resetModules();
    await reloadThinPolicies();   // the shipped state again in the new modules (and home)
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "ollama-sharing-")), "config.db"));
    m = { handler: await import("../../src/tools/prismInferHandler.js"), storage: await import("../../src/storage/configStorage.js"),
        keys: await import("../../src/utils/localCodingTuning.js"), usage: await import("../../src/utils/ollamaUnload.js") };
});
afterEach(() => { m.storage.closeConfigStorage(); vi.unstubAllEnvs(); });

type CallLocal = InferDeps["callLocal"];
function deps(extra: Partial<InferDeps> = {}, installed: string[] = [TIER, SAFETY]) {
    const events: string[] = [];
    const unload = vi.fn(async (_url: string, model: string) => { events.push("unload:" + model); });
    const built = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 60 * 1024 ** 3, listTags: vi.fn(async () => new Set(installed)), listLoaded: vi.fn(async () => new Set<string>()), ollamaUrl: URL_LOCAL,
        callLocal: vi.fn(async () => ({ ok: true as const, text: OUTPUT, doneReason: "stop" })), callCloud: vi.fn(), callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"),
        probeNumCtx: async () => 32768, classifierInputPolicy: async () => null, secondReadPolicy: async () => null,
        unloadOllama: unload, awaitUnload: true, ...extra,
    } as unknown as InferDeps;
    return { deps: built, unload, events };
}
const ask = { prompt: "Draft a Python helper.", mode: "code" as const, local_backend: "ollama" as const, model_ceiling: "4b" as const, cloud_fallback: false, escalation: "report" as const, verify: false };

describe("a model another request is still using is left to its last user", () => {
    it("A finishes while B still uses the same models: A unloads nothing and reports in_use; B, the last user, unloads after its own call", async () => {
        const events: string[] = [];
        let releaseB!: () => void;
        const gate = new Promise<void>(resolve => { releaseB = resolve; });
        let bStarted!: () => void;
        const started = new Promise<void>(resolve => { bStarted = resolve; });
        const unload = vi.fn(async (_url: string, model: string) => { events.push("unload:" + model); });
        const b = deps({ unloadOllama: unload, callLocal: vi.fn(async () => { events.push("b:call"); bStarted(); await gate; events.push("b:answered"); return { ok: true as const, text: OUTPUT, doneReason: "stop" }; }) as unknown as CallLocal });
        const a = deps({ unloadOllama: unload });
        const runB = m.handler.runInfer(ask, b.deps);
        await started;
        expect(m.usage.ollamaUsers(URL_LOCAL, TIER)).toBe(1);
        const resultA = await m.handler.runInfer(ask, a.deps);
        // A's call went out and A is done: it must not unload what B is still using.
        expect(resultA).toMatchObject({ output: OUTPUT, unload: "done", unloaded_after: false, unload_reason: "in_use",
            unload_outcomes: expect.arrayContaining([{ model: TIER, unloaded: false, reason: "in_use" }]) });
        expect(unload).not.toHaveBeenCalledWith(URL_LOCAL, TIER);
        releaseB();
        const resultB = await runB;
        expect(resultB).toMatchObject({ output: OUTPUT, unloaded_after: true, unload_outcomes: expect.arrayContaining([{ model: TIER, unloaded: true }]) });
        // B's own follow-up work was never cold: the unload came after B's call returned.
        expect(events.indexOf("unload:" + TIER)).toBeGreaterThan(events.indexOf("b:answered"));
        expect(events.filter(event => event === "unload:" + TIER)).toHaveLength(1);
        expect(m.usage.ollamaUsers(URL_LOCAL, TIER)).toBe(0);
    });
    it("a kept model is still released from use, and the last user keeps it", async () => {
        const keep = async () => ({ keepLoaded: { ollama: { [TIER]: { keepLoaded: true as const } } }, raw: "stored", invalid: false });
        const f = deps({ localCodingKeepLoaded: keep });
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result).toMatchObject({ unload_reason: "kept" });
        expect(m.usage.ollamaUsers(URL_LOCAL, TIER)).toBe(0);
    });
    it("a request that fails still ends its use of every model it began using", async () => {
        const f = deps({ callLocal: vi.fn(async () => { throw new Error("transport"); }) as unknown as CallLocal });
        await m.handler.runInfer(ask, f.deps).catch(() => undefined);
        expect(m.usage.ollamaUsers(URL_LOCAL, TIER)).toBe(0);
        expect(m.usage.ollamaUsers(URL_LOCAL, SAFETY)).toBe(0);
    });
});

describe("the usage rules", () => {
    it("counts users per model and URL, and a request that wants a model waits for an unload that is running", async () => {
        const { beginOllamaUse, endOllamaUse, ollamaUsers, unloadServedOllamaModels } = m.usage;
        await beginOllamaUse(URL_LOCAL, "synthetic-1b");
        await beginOllamaUse(URL_LOCAL, "synthetic-1b");
        expect(ollamaUsers(URL_LOCAL, "synthetic-1b")).toBe(2);
        expect(ollamaUsers("http://127.0.0.1:11435", "synthetic-1b")).toBe(0);
        expect(endOllamaUse(URL_LOCAL, "synthetic-1b")).toBe(1);
        // The last user unloads; a request arriving while that runs waits for it.
        let finishUnload!: () => void;
        const slow = vi.fn(async () => { await new Promise<void>(resolve => { finishUnload = resolve; }); });
        const unloading = unloadServedOllamaModels(URL_LOCAL, ["synthetic-1b"], undefined, slow);
        await vi.waitFor(() => expect(slow).toHaveBeenCalled());
        let began = false;
        const next = beginOllamaUse(URL_LOCAL, "synthetic-1b").then(() => { began = true; });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(began).toBe(false);
        finishUnload();
        expect(await unloading).toEqual([{ model: "synthetic-1b", unloaded: true }]);
        await next;
        expect(began).toBe(true);
        expect(endOllamaUse(URL_LOCAL, "synthetic-1b")).toBe(0);
    });
    it("a model that gains a user between the decision and the unload is left alone", async () => {
        const { beginOllamaUse, endOllamaUse, unloadServedOllamaModels } = m.usage;
        await beginOllamaUse(URL_LOCAL, "synthetic:a");
        await beginOllamaUse(URL_LOCAL, "synthetic:b");
        const unload = vi.fn(async (_url: string, model: string) => { if (model === "synthetic:a") await beginOllamaUse(URL_LOCAL, "synthetic:b"); });
        const reports = await unloadServedOllamaModels(URL_LOCAL, ["synthetic:a", "synthetic:b"], undefined, unload);
        expect(reports).toEqual([{ model: "synthetic:a", unloaded: true }, { model: "synthetic:b", unloaded: false, reason: "in_use" }]);
        expect(unload).toHaveBeenCalledTimes(1);
        endOllamaUse(URL_LOCAL, "synthetic:b");
    });
});

describe("one Ollama has one use-count key, however its URL is written", () => {
    it("case, localhost / 127.0.0.1 / ::1, a trailing slash and an explicit default port are all the same place", async () => {
        const { beginOllamaUse, endOllamaUse, ollamaUsers } = m.usage;
        const spellings = ["http://127.0.0.1:11434", "http://localhost:11434", "http://LOCALHOST:11434/", "http://[::1]:11434", "HTTP://127.0.0.1:11434//"];
        for (const url of spellings) await beginOllamaUse(url, "synthetic-1b");
        for (const url of spellings) expect(ollamaUsers(url, "synthetic-1b")).toBe(spellings.length);
        for (const url of spellings) endOllamaUse(url, "synthetic-1b");
        expect(ollamaUsers(URL_LOCAL, "synthetic-1b")).toBe(0);
    });
    it("a different port, a different host, or a different model is a different key", async () => {
        const { beginOllamaUse, endOllamaUse, ollamaUsers } = m.usage;
        await beginOllamaUse("http://127.0.0.1:11434", "synthetic-1b");
        expect(ollamaUsers("http://127.0.0.1:11435", "synthetic-1b")).toBe(0);
        expect(ollamaUsers("http://ollama.example.invalid:11434", "synthetic-1b")).toBe(0);
        expect(ollamaUsers("http://127.0.0.1:11434", "synthetic-2b")).toBe(0);
        expect(ollamaUsers("not a url", "synthetic-1b")).toBe(0);
        endOllamaUse("http://localhost:11434/", "synthetic-1b");
        expect(ollamaUsers("http://127.0.0.1:11434", "synthetic-1b")).toBe(0);
    });
});

describe("Ollama on another machine", () => {
    it("is never sent an unload: every model is reported remote and its use still ends", async () => {
        const f = deps({ ollamaUrl: "http://ollama.example.invalid:11434" });
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result).toMatchObject({ output: OUTPUT, unloaded_after: false, unload_reason: "remote", unload_outcomes: [{ model: TIER, unloaded: false, reason: "remote" }, { model: SAFETY, unloaded: false, reason: "remote" }] });
        expect(f.unload).not.toHaveBeenCalled();
        expect(m.usage.ollamaUsers("http://ollama.example.invalid:11434", TIER)).toBe(0);
    });
    it("loopback means this machine only: 127.0.0.1, localhost and ::1", () => {
        for (const url of ["http://127.0.0.1:11434", "http://localhost:11434", "http://[::1]:11434"]) expect(m.usage.isLoopbackOllama(url)).toBe(true);
        for (const url of ["http://192.168.1.5:11434", "https://127.0.0.1:11434", "http://user:pw@127.0.0.1:11434", "not a url", "http://ollama.example.invalid:11434"]) expect(m.usage.isLoopbackOllama(url)).toBe(false);
    });
});

describe("the flat fields name the model whose answer was served", () => {
    it("when a larger tier failed and a smaller one answered, they describe the one that answered", async () => {
        // A safety model of its own (chosen by hand), so the walk is the two generation tiers only.
        const GUARD = "synthetic-guard-1b";
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, GUARD);
        const callLocal = vi.fn(async (_url: string, model: string) => model === BIG ? { ok: false as const, reason: "timeout" } : { ok: true as const, text: OUTPUT, doneReason: "stop" });
        const keep = async () => ({ keepLoaded: { ollama: { [TIER]: { keepLoaded: true as const } } }, raw: "stored", invalid: false });
        const f = deps({ callLocal: callLocal as unknown as CallLocal, localCodingKeepLoaded: keep, model_ceiling: undefined } as Partial<InferDeps>, [BIG, TIER, GUARD]);
        const result = await m.handler.runInfer({ ...ask, model_ceiling: "27b" }, f.deps);
        expect(result).toMatchObject({ model_picked: TIER, unloaded_after: false, unload_reason: "kept" });
        expect(result.unload_outcomes).toEqual(expect.arrayContaining([{ model: BIG, unloaded: true }, { model: TIER, unloaded: false, reason: "kept" }]));
        expect(result.unload_outcomes![0].model).toBe(TIER);
    });
    it("when a generation started and failed, they describe the model whose failure is the result, not the safety model", async () => {
        // A safety model of its own (chosen by hand), so it is not also a generation tier.
        const GUARD = "synthetic-guard-1b";
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, GUARD);
        const keep = async () => ({ keepLoaded: { ollama: { [TIER]: { keepLoaded: true as const } } }, raw: "stored", invalid: false });
        const f = deps({ callLocal: vi.fn(async () => ({ ok: false as const, reason: "timeout" })) as unknown as CallLocal, localCodingKeepLoaded: keep }, [TIER, SAFETY, GUARD]);
        const outcome = await m.handler.runInfer(ask, f.deps).then(value => value, error => error as { unloaded_after?: boolean; unload_reason?: string; unload_outcomes: Array<{ model: string }> });
        // The last generation tried was on the smallest tier, which is kept: that is what the flat fields carry. The safety model was unloaded as usual.
        expect(outcome.unload_outcomes[0]).toEqual({ model: TIER, unloaded: false, reason: "kept" });
        expect(outcome).toMatchObject({ unloaded_after: false, unload_reason: "kept" });
        expect(outcome.unload_outcomes).toEqual(expect.arrayContaining([{ model: GUARD, unloaded: true }]));
    });
    it("a gate-failed local draft that is served after the cloud failed is named by its own tier", async () => {
        const keep = async () => ({ keepLoaded: { ollama: { [TIER]: { keepLoaded: true as const } } }, raw: "stored", invalid: false });
        const cut = vi.fn(async () => ({ ok: true as const, text: "an answer that got cut off mid-", doneReason: "length" }));
        const f = deps({ callLocal: cut as unknown as CallLocal, localCodingKeepLoaded: keep, callCloud: vi.fn(async () => ({ ok: false, reason: "http_500" })) as unknown as InferDeps["callCloud"],
            entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } } as InferDeps["entitlements"] });
        const result = await m.handler.runInfer({ ...ask, cloud_fallback: true }, f.deps);
        expect(result).toMatchObject({ quality_gate_failed: true, unloaded_after: false, unload_reason: "kept" });
        expect(result.unload_outcomes![0]).toEqual({ model: TIER, unloaded: false, reason: "kept" });
    });
    it("when nothing generated, they describe the safety model", async () => {
        const f = deps({ callLayer1: vi.fn(async () => "OBVIOUS_RESERVED") as unknown as InferDeps["callLayer1"] });
        const result = await m.handler.runInfer(ask, f.deps);
        expect(result.backend).toBe("refused");
        expect(result).toMatchObject({ unloaded_after: true, unload_outcomes: [{ model: SAFETY, unloaded: true }] });
    });
});

describe("a settings store that cannot be read", () => {
    it("is no choice for the Ollama safety model: the request goes on, and the failure is logged", async () => {
        const setting = await import("../../src/utils/ollamaClassifierSetting.js");
        const failing = vi.spyOn(m.storage, "getSetting").mockRejectedValue(new Error("storage unavailable"));
        const choice = await setting.resolveOllamaClassifier(new Set([SAFETY]));
        expect(choice).toEqual({ model: SAFETY, chosen: false, unavailable: false, qualified: true });
        expect(failing).toHaveBeenCalled();
    });
});
