/**
 * The Layer 1 safety classifier on Ollama: the owner's choice among the installed models (any of them, flagged when the
 * installer's data does not qualify it), else the installed qualified model, else the shipped tag exactly as before. A
 * choice that is not installed is reported and never replaced; the one-time choice is compare-and-set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import type { InferDeps } from "../../src/tools/prismInferHandler.js";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const SHIPPED = "fixture-coder:lg";
const OTHER = "synthetic-owner-picked-7b";
let m: { storage: typeof import("../../src/storage/configStorage.js"); setting: typeof import("../../src/utils/ollamaClassifierSetting.js");
    keys: typeof import("../../src/utils/localCodingTuning.js"); handler: typeof import("../../src/tools/prismInferHandler.js");
    scope: typeof import("../../src/utils/approvedExecutionScope.js"); actions: typeof import("../../src/dashboard/localAiActions.js") };
beforeEach(async () => {
    vi.resetModules();
    await reloadThinPolicies();   // the shipped state again in the new modules (and home)
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "ollama-classifier-")), "config.db"));
    // A fresh module has no test lease: the machine-wide device lease must not decide a test (another test file may hold it).
    (await import("../../src/utils/omlxProvider.js"))._setOrdinaryLeaseForTest(async () => async () => {});
    m = { storage: await import("../../src/storage/configStorage.js"), setting: await import("../../src/utils/ollamaClassifierSetting.js"),
        keys: await import("../../src/utils/localCodingTuning.js"), handler: await import("../../src/tools/prismInferHandler.js"),
        scope: await import("../../src/utils/approvedExecutionScope.js"), actions: await import("../../src/dashboard/localAiActions.js") };
});
afterEach(() => { m.storage.closeConfigStorage(); vi.unstubAllEnvs(); });
const saved = () => m.storage.getSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, "<absent>", { fresh: true });
const set = (...names: string[]) => new Set(names);

describe("which model reads", () => {
    it("with nothing chosen: the installed shipped classifier, bare or namespaced, as before", async () => {
        expect(await m.setting.resolveOllamaClassifier(set(SHIPPED, "x-1b"))).toEqual({ model: SHIPPED, chosen: false, unavailable: false, qualified: true });
        expect((await m.setting.resolveOllamaClassifier(set("fixture-registry/fixture-coder:lg"))).model).toBe("fixture-registry/fixture-coder:lg");
        expect(await saved()).toBe("<absent>");
    });
    it("with nothing chosen and none installed: the shipped tag is named exactly as it always was, so the call proceeds as it did with the tag missing", async () => {
        expect(await m.setting.resolveOllamaClassifier(set("x-1b"))).toEqual({ model: SHIPPED, chosen: false, unavailable: false, qualified: true });
    });
    it("a chosen installed model is used; the shipped one is qualified, any other is flagged unqualified", async () => {
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, OTHER);
        expect(await m.setting.resolveOllamaClassifier(set(OTHER, SHIPPED))).toEqual({ model: OTHER, chosen: true, unavailable: false, qualified: false });
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, SHIPPED);
        expect(await m.setting.resolveOllamaClassifier(set(OTHER, "fixture-registry/fixture-coder:lg"))).toEqual({ model: "fixture-registry/fixture-coder:lg", chosen: true, unavailable: false, qualified: true });
    });
    it("a chosen model that is not installed is reported unavailable and never replaced, even with the shipped one installed", async () => {
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, OTHER);
        expect(await m.setting.resolveOllamaClassifier(set(SHIPPED))).toEqual({ model: OTHER, chosen: true, unavailable: true, qualified: false });
    });
    it("Prism's own, chosen under the name it is pulled by, is the same model as its local name; one from another registry is not", async () => {
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, "fixture-registry/fixture-coder:lg");
        expect(await m.setting.resolveOllamaClassifier(set(SHIPPED))).toEqual({ model: SHIPPED, chosen: true, unavailable: false, qualified: true });
        expect(await m.setting.resolveOllamaClassifier(set("someones-fork/fixture-coder:lg"))).toMatchObject({ model: "fixture-registry/fixture-coder:lg", unavailable: true });
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, "someones-fork/fixture-coder:lg");
        expect(await m.setting.resolveOllamaClassifier(set(SHIPPED))).toMatchObject({ model: "someones-fork/fixture-coder:lg", unavailable: true });
    });
    it("a malformed saved value is no choice", async () => {
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, "not a valid id");
        expect(await m.setting.resolveOllamaClassifier(set(SHIPPED))).toMatchObject({ model: SHIPPED, chosen: false });
    });
    it("qualification is the installer's data: the shipped tag, bare or namespaced, and nothing else", () => {
        expect(m.setting.isQualifiedOllamaClassifier(SHIPPED)).toBe(true);
        expect(m.setting.isQualifiedOllamaClassifier("fixture-registry/fixture-coder:lg")).toBe(true);
        expect(m.setting.isQualifiedOllamaClassifier("fixture-coder:md")).toBe(false);
        expect(m.setting.isQualifiedOllamaClassifier(OTHER)).toBe(false);
    });
});

describe("the one-time choice", () => {
    it("writes the installed qualified model once, compare-and-set, and never over a choice", async () => {
        expect(await m.setting.migrateOllamaClassifierSetting(async () => set("x-1b", "fixture-registry/fixture-coder:lg"))).toBe("fixture-registry/fixture-coder:lg");
        expect(await saved()).toBe("fixture-registry/fixture-coder:lg");
        expect(await m.setting.migrateOllamaClassifierSetting(async () => set(SHIPPED))).toBe("fixture-registry/fixture-coder:lg");
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, OTHER);
        expect(await m.setting.migrateOllamaClassifierSetting(async () => set(SHIPPED))).toBe(OTHER);
    });
    it("chooses nothing when no qualified model is installed or Ollama cannot be reached", async () => {
        expect(await m.setting.migrateOllamaClassifierSetting(async () => set("x-1b"))).toBeNull();
        expect(await m.setting.migrateOllamaClassifierSetting(async () => null)).toBeNull();
        expect(await m.setting.migrateOllamaClassifierSetting(async () => { throw new Error("offline"); })).toBeNull();
        expect(await saved()).toBe("<absent>");
    });
    it("never runs inside an approved execution", async () => {
        await m.scope.runInApprovedExecution(async () => { expect(await m.setting.migrateOllamaClassifierSetting(async () => set(SHIPPED))).toBeNull(); });
        expect(await saved()).toBe("<absent>");
    });
    it("is compare-and-set: a value written meanwhile survives", async () => {
        const cas = vi.spyOn(m.storage, "compareAndSetSetting").mockImplementationOnce(async key => { await m.storage.setSetting(key, OTHER); return false; });
        expect(await m.setting.migrateOllamaClassifierSetting(async () => set(SHIPPED))).toBe(OTHER);
        expect(cas).toHaveBeenCalledWith(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, SHIPPED, { [m.keys.OLLAMA_CLASSIFIER_MODEL_KEY]: null });
    });
});

describe("the dashboard save", () => {
    it("writes the key only when its value changes, so an unrelated save never moves a host task's binding", async () => {
        const inventory = [{ id: OTHER }, { id: SHIPPED }];
        let revision = (await m.actions.localAiSnapshot()).revisions.ollamaClassifier;
        await m.actions.saveLocalAiOllamaClassifier(OTHER, revision, inventory);
        const write = vi.spyOn(m.storage, "compareAndSetSetting");
        revision = (await m.actions.localAiSnapshot()).revisions.ollamaClassifier;
        await m.actions.saveLocalAiOllamaClassifier(OTHER, revision, inventory);
        expect(write).not.toHaveBeenCalled();
        await m.actions.saveLocalAiOllamaClassifier(SHIPPED, revision, inventory);
        expect(write).toHaveBeenCalledTimes(1);
        expect(await saved()).toBe(SHIPPED);
    });
    it("accepts any installed model and refuses one Ollama does not list", async () => {
        const inventory = [{ id: OTHER }, { id: SHIPPED }];
        let revision = (await m.actions.localAiSnapshot()).revisions.ollamaClassifier;
        await m.actions.saveLocalAiOllamaClassifier(OTHER, revision, inventory);
        expect(await saved()).toBe(OTHER);
        revision = (await m.actions.localAiSnapshot()).revisions.ollamaClassifier;
        for (const bad of ["synthetic-not-installed-1b", "bad id", "", 7, null]) await expect(m.actions.saveLocalAiOllamaClassifier(bad, revision, inventory)).rejects.toBeInstanceOf(m.actions.LocalAiInputError);
        expect(await saved()).toBe(OTHER);
        expect((await m.actions.localAiSnapshot()).ollamaClassifier).toBe(OTHER);
    });
});

describe("in a request", () => {
    const deps = (installed: string[], read: ReturnType<typeof vi.fn>) => ({
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, listTags: vi.fn(async () => new Set(installed)), listLoaded: vi.fn(async () => new Set<string>()), ollamaUrl: "http://127.0.0.1:11434",
        callLocal: vi.fn(async () => ({ ok: true as const, text: "def f():\n    return 1\n", doneReason: "stop" })), callCloud: vi.fn(), callLayer1: read,
        probeNumCtx: async () => 32768, classifierInputPolicy: async () => null, secondReadPolicy: async () => null,
    }) as unknown as InferDeps;
    const ask = { prompt: "Draft a Python helper.", mode: "code" as const, local_backend: "ollama" as const, cloud_fallback: false, escalation: "report" as const, verify: false };
    it("reads with the chosen model and flags an unqualified one; a qualified one carries no flag", async () => {
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, OTHER);
        const read = vi.fn(async () => "OBVIOUS_NOT_RESERVED");
        const result = await m.handler.runInfer(ask, deps([OTHER, SHIPPED, "fixture-coder:md"], read));
        expect(read.mock.calls[0][2]).toBe(OTHER);
        expect(result).toMatchObject({ classifier_qualified: false });
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, SHIPPED);
        const again = vi.fn(async () => "OBVIOUS_NOT_RESERVED");
        const clean = await m.handler.runInfer(ask, deps([OTHER, SHIPPED, "fixture-coder:md"], again));
        expect(again.mock.calls[0][2]).toBe(SHIPPED);
        expect(Object.keys(clean)).not.toContain("classifier_qualified");
    });
    it("a chosen model that is not installed is reported in the attempts, asked for by its own name, and nothing local answers", async () => {
        await m.storage.setSetting(m.keys.OLLAMA_CLASSIFIER_MODEL_KEY, OTHER);
        const read = vi.fn(async () => "ERROR");
        const result = await m.handler.runInfer(ask, deps([SHIPPED, "fixture-coder:md"], read)).catch(error => error as Error);
        const attempts = result instanceof Error ? result.message : JSON.stringify((result as { attempts: unknown }).attempts);
        expect(attempts).toContain("ollama_classifier_unavailable");
        expect(attempts).toContain("layer1_not_installed_refused");
        expect(read.mock.calls.every(call => call[2] === OTHER)).toBe(true);
    });
});
