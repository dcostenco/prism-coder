/**
 * The oMLX safety classifier setting. The owner can choose any model the server has registered (and a hand-chosen one that
 * is not qualified as a classifier in data is flagged); unset or malformed refuses at every entry point before any
 * generation request; a saved model the server no longer lists is reported unavailable and never replaced; the automatic
 * choice fails closed: made once, compare-and-set, only for a model that is both registered and qualified in data, never
 * by size; the environment override is fixed and never saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { loadDefaultThinPolicies, reloadThinPolicies, syntheticScreen } from "../fixtures/thinPolicySynthetic.js";

const ENV = "PRISM_OMLX_CLASSIFIER_MODEL";
const WORKER = "synthetic-classifier-worker";
const MALFORMED = "not a valid model id";
const GIB = 1024 ** 3;
// Models the synthetic server lists. None of them is qualified as a classifier (none is an installer classifier entry).
const REGISTERED = [
    { id: "synthetic-registered-large", weightBytes: 16 * GIB, contextTokens: 65_536 },
    { id: "synthetic-registered-small", weightBytes: 4 * GIB, contextTokens: 32_768 },
    { id: "synthetic-registered-unsized", contextTokens: 32_768 },
];
type Modules = { storage: typeof import("../../src/storage/configStorage.js"); setting: typeof import("../../src/utils/omlxClassifierSetting.js");
    keys: typeof import("../../src/utils/localCodingTuning.js"); layer1: typeof import("../../src/utils/omlxLayer1.js");
    handler: typeof import("../../src/tools/prismInferHandler.js"); provider: typeof import("../../src/utils/omlxProvider.js");
    scope: typeof import("../../src/utils/approvedExecutionScope.js"); setup: typeof import("../../src/utils/omlxSetup.js");
    settings: typeof import("../../src/utils/localCodingSettings.js"); actions: typeof import("../../src/dashboard/localAiActions.js") };
const entitlements = { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } } as InferDeps["entitlements"];
let m: Modules;
/** What the synthetic server lists, or an error when it cannot be reached. */
const server: { models: ReadonlyArray<{ id: string; weightBytes?: number; contextTokens?: number }> | Error } = { models: REGISTERED };
async function load(env?: string): Promise<Modules> {
    if (m) m.storage.closeConfigStorage();
    vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "omlx-classifier-setting-")), "config.db"));
    // An empty home: the machine's own oMLX server must never decide a test.
    vi.stubEnv("HOME", await mkdtemp(join(tmpdir(), "omlx-classifier-home-")));
    await reloadThinPolicies();   // the shipped state again in the new modules (and home)
    vi.stubEnv(ENV, env);
    // The server key and endpoint of the machine running the tests must never reach a test.
    vi.stubEnv("OMLX_API_KEY", undefined); vi.stubEnv("OMLX_BASE_URL", undefined); vi.stubEnv("OMLX_MODEL", undefined);
    vi.doMock("../../src/utils/omlxProvider.js", async importOriginal => ({ ...await importOriginal<typeof import("../../src/utils/omlxProvider.js")>(),
        inspectOmlxCodingModels: async () => { if (server.models instanceof Error) throw server.models; return server.models; } }));
    m = { storage: await import("../../src/storage/configStorage.js"), setting: await import("../../src/utils/omlxClassifierSetting.js"),
        keys: await import("../../src/utils/localCodingTuning.js"), layer1: await import("../../src/utils/omlxLayer1.js"),
        handler: await import("../../src/tools/prismInferHandler.js"), provider: await import("../../src/utils/omlxProvider.js"),
        scope: await import("../../src/utils/approvedExecutionScope.js"), setup: await import("../../src/utils/omlxSetup.js"),
        settings: await import("../../src/utils/localCodingSettings.js"), actions: await import("../../src/dashboard/localAiActions.js") };
    return m;
}
beforeEach(async () => { server.models = REGISTERED; await load(); });
afterEach(() => { m.storage.closeConfigStorage(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.doUnmock("../../src/utils/omlxProvider.js"); });
const saved = () => m.storage.getSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, "<absent>", { fresh: true });

describe("what counts as configured", () => {
    it.each([["absent", undefined], ["empty", ""], ["malformed", MALFORMED]])("%s: refuses with omlx_classifier_not_configured", async (_name, value) => {
        server.models = new Error("no server");
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe(value ?? "<absent>");
    });
    it("a saved registered model that is no installer-catalogue entry resolves: the catalogue decides no role", async () => {
        const choice = REGISTERED[0].id;
        expect(m.setup.OMLX_CLASSIFIER_CATALOGUE().map(model => model.id)).not.toContain(choice);
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, choice);
        expect(await m.setting.resolveOmlxClassifierModel()).toBe(choice);
    });
    it("with no qualified model registered nothing is chosen, however small a registered model is", async () => {
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe("<absent>");
    });
    it("a registered model the installer data qualifies as a classifier is chosen, even beside smaller unqualified ones", async () => {
        const qualified = m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id;
        server.models = [{ id: qualified, weightBytes: 20 * GIB, contextTokens: 32_768 }, ...REGISTERED];
        expect(await m.setting.resolveOmlxClassifierModel()).toBe(qualified);
        expect(await saved()).toBe(qualified);
    });
});

describe("choosing the classifier from the registered models", () => {
    // The fill expects the classifier absent and the coding records it discovered against unchanged (here both absent).
    const keyed = () => ({ [m.keys.OMLX_CLASSIFIER_MODEL_KEY]: null, local_coding_config_v2: null, local_coding_config: null });
    it("the dashboard writes the oMLX safety model only when its value changes", async () => {
        const inventory = [{ id: "synthetic-registered-large", loaded: false }, { id: "synthetic-registered-small", loaded: false }];
        let revision = (await m.actions.localAiSnapshot()).revisions.classifier;
        await m.actions.saveLocalAiClassifier("synthetic-registered-large", revision, async () => inventory);
        const write = vi.spyOn(m.storage, "compareAndSetSetting");
        revision = (await m.actions.localAiSnapshot()).revisions.classifier;
        await m.actions.saveLocalAiClassifier("synthetic-registered-large", revision, async () => inventory);
        expect(write).not.toHaveBeenCalled();
        await m.actions.saveLocalAiClassifier("synthetic-registered-small", revision, async () => inventory);
        expect(write).toHaveBeenCalledTimes(1);
    });
    it("the dashboard saves any model the server lists, and refuses one it does not", async () => {
        const inventory = [{ id: "synthetic-registered-large", loaded: false }, { id: "synthetic-registered-small", loaded: false }];
        let revision = (await m.actions.localAiSnapshot()).revisions.classifier;
        await m.actions.saveLocalAiClassifier("synthetic-registered-large", revision, async () => inventory);
        expect(await saved()).toBe("synthetic-registered-large");
        revision = (await m.actions.localAiSnapshot()).revisions.classifier;
        for (const bad of ["synthetic-never-registered", MALFORMED, "", 7, null]) {
            await expect(m.actions.saveLocalAiClassifier(bad, revision, async () => inventory)).rejects.toBeInstanceOf(m.actions.LocalAiInputError);
        }
        expect(await saved()).toBe("synthetic-registered-large");
        await expect(m.actions.saveLocalAiClassifier("synthetic-registered-small", revision, async () => [])).rejects.toBeInstanceOf(m.actions.LocalAiInputError);
    });
    it("the automatic choice takes only a registered model that is qualified in data: size and name play no part", () => {
        const qualified = ["synthetic-qualified"];
        const tiny = { id: "synthetic-tiny-general", weightBytes: 1 * GIB, contextTokens: 8192 };
        expect(m.setting.chooseRegisteredOmlxClassifier([tiny, ...REGISTERED], qualified)).toBeNull();
        expect(m.setting.chooseRegisteredOmlxClassifier([tiny, { id: "synthetic-qualified" }], qualified)).toBe("synthetic-qualified");
        expect(m.setting.chooseRegisteredOmlxClassifier([], qualified)).toBeNull();
        // Qualified in data but not registered: not chosen.
        expect(m.setting.chooseRegisteredOmlxClassifier(REGISTERED, qualified)).toBeNull();
        expect(m.setting.chooseRegisteredOmlxClassifier(REGISTERED, [])).toBeNull();
    });
    it("the data that qualifies is the installer's classifier entries, and nothing else", () => {
        expect(m.setting.qualifiedOmlxClassifierIds()).toEqual(m.setup.OMLX_CLASSIFIER_CATALOGUE().map(model => model.id));
        expect(m.setting.isQualifiedOmlxClassifier(m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id)).toBe(true);
        expect(m.setting.isQualifiedOmlxClassifier(REGISTERED[1].id)).toBe(false);
        expect(m.setting.isQualifiedOmlxClassifier(undefined)).toBe(false);
    });
    it("ties between qualified models are broken by model ID, whatever order the server lists them in", () => {
        const a = { id: "synthetic-tie-a", weightBytes: 9 * GIB }, b = { id: "synthetic-tie-b", weightBytes: 1 * GIB };
        expect(m.setting.chooseRegisteredOmlxClassifier([b, a], ["synthetic-tie-a", "synthetic-tie-b"])).toBe("synthetic-tie-a");
        expect(m.setting.chooseRegisteredOmlxClassifier([a, b], ["synthetic-tie-b", "synthetic-tie-a"])).toBe("synthetic-tie-a");
    });
    it("the installer's own model is chosen only when the server lists it", async () => {
        expect(await m.setting.migrateOmlxClassifierSetting()).toBeNull();
        server.models = [...REGISTERED, { id: m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id }];
        expect(await m.setting.migrateOmlxClassifierSetting()).toBe(m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id);
    });
    it("is made once: a later change of the list never replaces it", async () => {
        const first = m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id;
        server.models = [{ id: first }, ...REGISTERED];
        await m.setting.resolveOmlxClassifierModel();
        server.models = REGISTERED;
        expect(await m.setting.resolveOmlxClassifierModel()).toBe(first);
    });
    it("chooses nothing and refuses when the server cannot be reached or lists no qualified model", async () => {
        server.models = new Error("offline");
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        server.models = REGISTERED;
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe("<absent>");
    });
    it("uses the list it is given, so a caller with its own inventory (the dashboard) decides from that one", async () => {
        const qualified = m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id;
        expect(await m.setting.migrateOmlxClassifierSetting({ registered: async () => [{ id: "synthetic-from-caller", weightBytes: 2 * GIB }, { id: qualified }] })).toBe(qualified);
    });
    it("a connection switch while the dashboard's choice is checked refuses it and stores nothing", async () => {
        const revision = (await m.actions.localAiSnapshot()).revisions.classifier;
        const during = async () => { await m.storage.setSetting("local_coding_config_v2", JSON.stringify({ backend: "omlx", source: "managed" })); return [{ id: "synthetic-registered-large", loaded: false }]; };
        await expect(m.actions.saveLocalAiClassifier("synthetic-registered-large", revision, during)).rejects.toBeInstanceOf(m.actions.LocalAiConflict);
        expect(await saved()).toBe("<absent>");
    });
    it("never overwrites a chosen value, even an empty or unusable one", async () => {
        for (const chosen of ["", MALFORMED]) {
            await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, chosen);
            expect(await m.setting.migrateOmlxClassifierSetting()).toBe(chosen);
            expect(await saved()).toBe(chosen);
        }
    });
    it("is compare-and-set: a value written meanwhile survives", async () => {
        server.models = [{ id: m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id }, ...REGISTERED];
        const cas = vi.spyOn(m.storage, "compareAndSetSetting").mockImplementationOnce(async key => {
            await m.storage.setSetting(key, "synthetic-concurrent-choice");
            return false;
        });
        expect(await m.setting.migrateOmlxClassifierSetting()).toBe("synthetic-concurrent-choice");
        expect(cas).toHaveBeenCalledWith(m.keys.OMLX_CLASSIFIER_MODEL_KEY, m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id, keyed());
        expect(await saved()).toBe("synthetic-concurrent-choice");
    });
    it("discovers against the saved connection source, and a source switch during discovery stores nothing", async () => {
        const qualified = m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id, seen: unknown[] = [];
        const switching = async (options: unknown) => {
            seen.push(options);
            await m.storage.setSetting("local_coding_config_v2", JSON.stringify({ backend: "omlx", source: "managed" }));
            return [{ id: qualified }];
        };
        expect(await m.setting.migrateOmlxClassifierSetting({ registered: switching })).toBeNull();
        expect(await saved()).toBe("<absent>");
        expect(String((seen[0] as { basePath: string }).basePath)).toMatch(/[/\\]\.omlx$/);
        // The next fill runs against the new source and may choose.
        expect(await m.setting.migrateOmlxClassifierSetting({ registered: async options => { seen.push(options); return [{ id: qualified }]; } })).toBe(qualified);
        expect(String((seen[1] as { basePath: string }).basePath)).toMatch(/omlx[/\\]server$/);
    });
    it("never runs inside an approved execution", async () => {
        server.models = [{ id: m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id }, ...REGISTERED];
        await m.scope.runInApprovedExecution(async () => {
            expect(await m.setting.migrateOmlxClassifierSetting()).toBeNull();
            await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        });
        expect(await saved()).toBe("<absent>");
    });
});

describe("the managed server, stopped, with nothing chosen", () => {
    const answer = "def f():\n    return 1\n";
    const setUp = async (start: () => void) => {
        await m.storage.setSetting(m.settings.LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "omlx", source: "managed" }));
        const order: string[] = [];
        const target = (model: string) => m.provider.createOmlxTarget("http://127.0.0.1:8000/v1", model, 65_536, "synthetic-key");
        const omlx = {
            // Detection is where the managed server is started.
            detect: vi.fn(async (model?: string) => { order.push("detect"); start(); return target(model ?? WORKER); }),
            acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}), listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
            generate: vi.fn(async (t: { model: string }) => { order.push("generate:" + t.model);
                return { ok: true as const, text: m.setup.OMLX_CLASSIFIER_CATALOGUE().some(entry => entry.id === t.model) ? "OBVIOUS_NOT_RESERVED" : answer, doneReason: "stop" }; }) };
        const deps = { omlx, entitlements, freemem: () => 30 * 1024 ** 3, listTags: vi.fn(), listLoaded: vi.fn(), ollamaUrl: "http://127.0.0.1:11434",
            callLocal: vi.fn(), callCloud: vi.fn(), classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
        const ask = { prompt: "Draft a Python identity helper.", mode: "code" as const, local_backend: "omlx" as const, local_model: WORKER, cloud_fallback: false, escalation: "report" as const, verify: false };
        return { omlx, deps, order, ask };
    };
    beforeEach(() => { server.models = new Error("the managed server is stopped"); });
    it("starts the server first, then chooses the qualified classifier from what it lists, and the request goes on", async () => {
        const qualified = m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id;
        const f = await setUp(() => { server.models = [...REGISTERED, { id: qualified }]; });
        const result = await m.handler.runInfer(f.ask, f.deps);
        expect(result).toMatchObject({ backend: "omlx", output: answer, gate_outcome: { status: "success" } });
        expect(Object.keys(result)).not.toContain("classifier_qualified");
        expect(await saved()).toBe(qualified);
        expect(f.order[0]).toBe("detect");
        expect(f.order.indexOf("generate:" + qualified)).toBeGreaterThan(0);
        expect(f.order.indexOf("generate:" + WORKER)).toBeGreaterThan(f.order.indexOf("generate:" + qualified));
    });
    it("fails closed when the started server lists no qualified model: refused before anything generates, with nothing chosen", async () => {
        const f = await setUp(() => { server.models = REGISTERED; });
        const result = await m.handler.runInfer(f.ask, f.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_not_configured" }, next_step: expect.stringContaining("Choose a safety model in Settings") });
        expect(f.omlx.detect).toHaveBeenCalled();
        expect(f.omlx.generate).not.toHaveBeenCalled();
        expect(await saved()).toBe("<absent>");
    });
    it("says to start the server when it still cannot be reached after the attempt", async () => {
        const f = await setUp(() => {});
        const result = await m.handler.runInfer(f.ask, f.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_not_configured" }, next_step: expect.stringContaining("Start it (prism local start)") });
        expect(f.omlx.generate).not.toHaveBeenCalled();
    });
    it("a server that is not the managed one still refuses before any provider is contacted", async () => {
        await m.storage.setSetting(m.settings.LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "omlx", source: "existing" }));
        const f = await setUp(() => { server.models = [...REGISTERED, { id: m.setup.OMLX_CLASSIFIER_CATALOGUE()[0].id }]; });
        await m.storage.setSetting(m.settings.LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "omlx", source: "existing" }));
        const result = await m.handler.runInfer(f.ask, f.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_not_configured" } });
        expect(f.omlx.detect).not.toHaveBeenCalled();
    });
});

describe("a saved model the server no longer lists", () => {
    const UNLISTED = "synthetic-saved-but-unregistered";
    it("is reported unavailable by the dashboard and never replaced by another model", async () => {
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, UNLISTED);
        const { handleLocalCodingRoutes } = await import("../../src/dashboard/localCodingRouter.js");
        const { createServer } = await import("node:http");
        const snapshot = await m.actions.localAiSnapshot();
        const http = createServer((req, res) => { void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
            settings: async () => ({ backend: "omlx", source: "existing" }), snapshot: async () => snapshot, omlxModels: async () => REGISTERED.map(model => ({ ...model, loaded: false })),
            ollamaModels: async () => [], hostProfiles: async () => [], cloudStatus: async () => "unknown", availableMemory: () => 20 * GIB,
            setup: { status: async () => ({ supported: true, installed: false, models: [], job: null, server: { connected: false, models: [] } }) } as never,
            inspect: async () => { throw new Error("offline"); }, preference: async () => ({ saved: "omlx", effective: "omlx", envOverride: null, configured: true }) } as never); });
        await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
        try {
            const page = await (await fetch("http://127.0.0.1:" + (http.address() as { port: number }).port + "/api/local-coding")).json() as any;
            expect(page.classifier).toMatchObject({ saved: UNLISTED, unavailable: true, registered: REGISTERED.map(model => model.id) });
            expect(await saved()).toBe(UNLISTED);
        } finally { await new Promise<void>(resolve => http.close(() => resolve())); }
    });
    it("is not unavailable while it is listed", async () => {
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, REGISTERED[0].id);
        const { handleLocalCodingRoutes } = await import("../../src/dashboard/localCodingRouter.js");
        const { createServer } = await import("node:http");
        const snapshot = await m.actions.localAiSnapshot();
        const http = createServer((req, res) => { void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
            settings: async () => ({ backend: "omlx", source: "existing" }), snapshot: async () => snapshot, omlxModels: async () => REGISTERED.map(model => ({ ...model, loaded: false })),
            ollamaModels: async () => [], hostProfiles: async () => [], cloudStatus: async () => "unknown", availableMemory: () => 20 * GIB,
            setup: { status: async () => ({ supported: true, installed: false, models: [], job: null, server: { connected: false, models: [] } }) } as never,
            inspect: async () => { throw new Error("offline"); }, preference: async () => ({ saved: "omlx", effective: "omlx", envOverride: null, configured: true }) } as never); });
        await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
        try {
            const page = await (await fetch("http://127.0.0.1:" + (http.address() as { port: number }).port + "/api/local-coding")).json() as any;
            expect(page.classifier).toMatchObject({ saved: REGISTERED[0].id, unavailable: false });
        } finally { await new Promise<void>(resolve => http.close(() => resolve())); }
    });
    it("a request refuses with the classifier's own reason and no model generates in its place", async () => {
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, UNLISTED);
        const target = (model: string) => m.provider.createOmlxTarget("http://127.0.0.1:8000/v1", model, 65_536, "synthetic-key");
        const omlx = { detect: vi.fn(async (model?: string) => { if (model === UNLISTED) throw new m.provider.OmlxError("omlx_model_not_advertised"); return target(model ?? WORKER); }),
            acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}), listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
            // The server does not know the saved safety model: its read is refused, whatever else the server lists.
            generate: vi.fn(async (t: { model: string }) => t.model === UNLISTED ? { ok: false as const, reason: "omlx_model_not_advertised", generationStarted: false }
                : { ok: true as const, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }) };
        const deps = { omlx, entitlements, freemem: () => 30 * 1024 ** 3, listTags: vi.fn(), listLoaded: vi.fn(), ollamaUrl: "http://127.0.0.1:11434",
            callLocal: vi.fn(), callCloud: vi.fn(), classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
        const result = await m.handler.runInfer({ prompt: "Draft a Python identity helper.", mode: "code", local_backend: "omlx", local_model: WORKER,
            cloud_fallback: false, escalation: "report", verify: false }, deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { status: "refused", reason: "omlx_classifier_not_advertised" } });
        expect(omlx.generate.mock.calls.map(call => (call[0] as { model: string }).model).every(model => model === UNLISTED)).toBe(true);
        expect(omlx.detect.mock.calls.map(call => call[0])).not.toContain(REGISTERED[1].id);
    });
});

describe("the environment override", () => {
    it("is fixed at process start, wins over a saved choice, and is never persisted", async () => {
        await load("synthetic-env-classifier");
        expect(await m.setting.resolveOmlxClassifierModel()).toBe("synthetic-env-classifier");
        expect(await m.setting.migrateOmlxClassifierSetting()).toBeNull();
        expect(await saved()).toBe("<absent>");
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, REGISTERED[0].id);
        expect(await m.setting.resolveOmlxClassifierModel()).toBe("synthetic-env-classifier");
        expect(m.setting.omlxClassifierChange()).toEqual({ allowed: false, reason: "environment" });
        expect(m.setting.omlxClassifierEnvironmentOverride()).toEqual({ set: true, model: "synthetic-env-classifier", valid: true });
    });
    it.each(["bad value", " lead", ""])("an invalid override %j refuses and never drops to the saved value", async value => {
        await load(value);
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, REGISTERED[0].id);
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_model_invalid");
        expect(m.setting.omlxClassifierEnvironmentOverride()).toEqual({ set: true, valid: false });
    });
});

describe("refusal at every entry point, with zero generation requests", () => {
    // Nothing is saved and the server lists nothing usable: the automatic choice has nothing to pick from.
    beforeEach(() => { server.models = new Error("offline"); });
    const runtime = () => {
        const target = (model?: string) => m.provider.createOmlxTarget("http://127.0.0.1:8000/v1", model ?? WORKER, 65_536, "synthetic-key");
        return { detect: vi.fn(async (model?: string) => target(model)), acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}),
            listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
            generate: vi.fn(async () => ({ ok: true as const, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" })) };
    };
    const ask = (): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code", local_backend: "omlx", local_model: WORKER, cloud_fallback: false, escalation: "report", verify: false });
    it.each([["absent", undefined], ["empty", ""], ["malformed", MALFORMED]])("inference with a classifier that is %s", async (_name, value) => {
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        const omlx = runtime();
        const deps = { omlx, entitlements, freemem: () => 30 * 1024 ** 3, listTags: vi.fn(), listLoaded: vi.fn(), ollamaUrl: "http://127.0.0.1:11434",
            callLocal: vi.fn(), callCloud: vi.fn(), callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED") } as unknown as InferDeps;
        const result = await m.handler.runInfer(ask(), deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_not_configured" }, next_step: expect.stringContaining(value === undefined ? "Start it (prism local start)" : "Choose a safety model in Settings") });
        await expect(m.handler.runInfer({ ...ask(), escalation: undefined }, deps)).rejects.toThrow("omlx_classifier_not_configured");
        await expect(m.handler.runInfer({ ...ask(), escalation: undefined }, deps)).rejects.toThrow(value === undefined ? /Start it \(prism local start\), then choose a safety model in Settings/ : /Choose a safety model in Settings/);
        for (const call of [omlx.detect, omlx.acquire, omlx.generate, deps.callLayer1, deps.callLocal, deps.callCloud]) expect(call).not.toHaveBeenCalled();
    });
    it.each([["absent", undefined], ["malformed", MALFORMED]])("the natural-language memory boundary with a classifier that is %s", async (_name, value) => {
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        const omlx = runtime();
        const verdict = await m.layer1.classifyOmlxBoundary("What could explain this change in behavior?", omlx as never, () => 30 * 1024 ** 3);
        expect(verdict).toBe("ERROR");
        for (const call of [omlx.detect, omlx.acquire, omlx.generate]) expect(call).not.toHaveBeenCalled();
    });
    it.each([["absent", undefined], ["empty", ""], ["malformed", MALFORMED]])("the dashboard test with a classifier that is %s", async (_name, value) => {
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        const { handleLocalCodingRoutes } = await import("../../src/dashboard/localCodingRouter.js");
        const { createServer } = await import("node:http");
        const infer = vi.fn();
        const server = createServer((req, res) => { void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
            settings: async () => ({ backend: "omlx", source: "existing", models: { omlx: { coder: WORKER } } }), imageSettings: async () => ({}),
            inspect: async () => ({ advertised_models: [WORKER, REGISTERED[0].id] }) as never, infer }); });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
        try {
            const response = await fetch(base + "/api/local-coding/test", { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ backend: "omlx", purpose: "coder" }) });
            expect(await response.json()).toMatchObject({ status: "blocked", reason: "omlx_classifier_not_configured" });
            expect(infer).not.toHaveBeenCalled();
        } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    });
});

describe("the classifier read timeout", () => {
    it("ends the oMLX read earlier with a refusal and zero worker generations", async () => {
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, REGISTERED[0].id);
        await m.storage.setSetting(m.keys.LOCAL_CODING_TUNING_KEY, JSON.stringify({ classifierReadTimeoutMs: 1_000, classifierLoadTimeoutMs: 0 }));
        const requests: Array<{ model: string; timeoutMs: number }> = [];
        const target = (model: string) => m.provider.createOmlxTarget("http://127.0.0.1:8000/v1", model, 65_536, "synthetic-key");
        const omlx = { detect: vi.fn(async (model?: string) => target(model ?? WORKER)), acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}),
            listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
            generate: vi.fn(async (t: { model: string }, request: { timeoutMs: number }, signal: AbortSignal) => {
                requests.push({ model: t.model, timeoutMs: request.timeoutMs });
                return new Promise<{ ok: false; reason: string }>(resolve => signal.addEventListener("abort", () => resolve({ ok: false, reason: "timeout" })));
            }) };
        const deps = { omlx, entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b" }, freemem: () => 30 * 1024 ** 3,
            listTags: vi.fn(), listLoaded: vi.fn(), ollamaUrl: "http://127.0.0.1:11434", callLocal: vi.fn(), callCloud: vi.fn(),
            classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
        const started = Date.now();
        const result = await m.handler.runInfer({ prompt: "Draft a Python identity helper.", mode: "code", local_backend: "omlx", local_model: WORKER,
            cloud_fallback: false, escalation: "report", verify: false, timeout_ms: 300_000 }, deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { status: "refused" } });
        expect(Date.now() - started).toBeLessThan(15_000);
        expect(requests.length).toBeGreaterThan(0);
        expect(requests.every(request => request.model === REGISTERED[0].id && request.timeoutMs <= 1_000)).toBe(true);
    }, 30_000);
    it("is bounded by the call budget as well, and the adapter takes the smaller of the two", async () => {
        const generate = vi.fn(async () => ({ ok: true as const, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        const messages = [{ role: "user", content: "Classify this synthetic request." }];
        const call = (remaining: number, readTimeout: number) => m.layer1.omlxLayer1Fetch(generate, () => remaining, readTimeout)("http://x/api/chat",
            { method: "POST", body: JSON.stringify({ messages, options: { num_predict: syntheticScreen().classifier_output_tokens } }) });
        await call(60_000, 5_000); await call(2_000, 5_000);
        expect(generate.mock.calls.map(c => (c as unknown as [{ timeoutMs: number }])[0].timeoutMs)).toEqual([5_000, 2_000]);
    });
    it("is not read for an Ollama request: it governs only the oMLX classifier", async () => {
        const tuning = vi.fn(async () => ({ tuning: m.keys.resolveLocalCodingTuning({ classifierReadTimeoutMs: 1_000 }), raw: "", invalid: false }));
        const deps = { entitlements, freemem: () => 30 * 1024 ** 3, listTags: vi.fn(async () => new Set(["fixture-coder:md"])), listLoaded: vi.fn(async () => new Set<string>()),
            ollamaUrl: "http://127.0.0.1:11434", callLocal: vi.fn(async () => ({ ok: true as const, text: "def f():\n    return 1\n", doneReason: "stop" })),
            callCloud: vi.fn(), callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"), localCodingTuning: tuning, probeNumCtx: async () => 32768,
            classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
        const result = await m.handler.runInfer({ prompt: "Draft a Python helper.", mode: "code", local_backend: "ollama", cloud_fallback: false, escalation: "report", verify: false }, deps);
        expect(result.backend).toMatch(/^ollama-/);
        expect(tuning).not.toHaveBeenCalled();
    });
});
