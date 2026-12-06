/**
 * The oMLX safety classifier setting. Unset, empty or outside the installer's
 * catalogue refuses at every entry point before any generation request; migration is
 * compare-and-set and catalogue-only and decided from local files; the environment
 * override is fixed and never saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";

const ENV = "PRISM_OMLX_CLASSIFIER_MODEL";
const WORKER = "synthetic-classifier-worker";
const OUTSIDE = "synthetic-not-in-the-catalogue";
type Modules = { storage: typeof import("../../src/storage/configStorage.js"); setting: typeof import("../../src/utils/omlxClassifierSetting.js");
    keys: typeof import("../../src/utils/localCodingTuning.js"); layer1: typeof import("../../src/utils/omlxLayer1.js");
    handler: typeof import("../../src/tools/prismInferHandler.js"); provider: typeof import("../../src/utils/omlxProvider.js");
    scope: typeof import("../../src/utils/approvedExecutionScope.js"); setup: typeof import("../../src/utils/omlxSetup.js");
    settings: typeof import("../../src/utils/localCodingSettings.js") };
const entitlements = { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } } as InferDeps["entitlements"];
let m: Modules;
async function load(env?: string, syntheticCatalogue?: string): Promise<Modules> {
    if (m) m.storage.closeConfigStorage();
    vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "omlx-classifier-setting-")), "config.db"));
    // An empty home: the machine's own oMLX server must never decide a test.
    vi.stubEnv("HOME", await mkdtemp(join(tmpdir(), "omlx-classifier-home-")));
    vi.stubEnv(ENV, env);
    // The server key and endpoint of the machine running the tests must never reach a test.
    vi.stubEnv("OMLX_API_KEY", undefined); vi.stubEnv("OMLX_BASE_URL", undefined); vi.stubEnv("OMLX_MODEL", undefined);
    vi.doUnmock("../../src/utils/omlxSetup.js");
    // A synthetic installer catalogue: the one place a classifier ID may live is replaced for this load.
    if (syntheticCatalogue) vi.doMock("../../src/utils/omlxSetup.js", async importOriginal => ({ ...await importOriginal<typeof import("../../src/utils/omlxSetup.js")>(),
        OMLX_CLASSIFIER_CATALOGUE: Object.freeze([{ id: syntheticCatalogue, role: "classifier" }]) }));
    m = { storage: await import("../../src/storage/configStorage.js"), setting: await import("../../src/utils/omlxClassifierSetting.js"),
        keys: await import("../../src/utils/localCodingTuning.js"), layer1: await import("../../src/utils/omlxLayer1.js"),
        handler: await import("../../src/tools/prismInferHandler.js"), provider: await import("../../src/utils/omlxProvider.js"),
        scope: await import("../../src/utils/approvedExecutionScope.js"), setup: await import("../../src/utils/omlxSetup.js"),
        settings: await import("../../src/utils/localCodingSettings.js") };
    return m;
}
beforeEach(async () => { await load(); });
afterEach(() => { m.storage.closeConfigStorage(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const saved = () => m.storage.getSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, "<absent>", { fresh: true });
const catalogue = () => m.setup.OMLX_CLASSIFIER_CATALOGUE[0].id;
/** A home with an oMLX server's local files: where the settings are, and how the classifier is present. */
async function serverHome(options: { where?: "existing" | "managed"; key?: string | null; settings?: boolean; classifier?: "folder" | "profile" | "model_dir" | "none" } = {}) {
    const home = await mkdtemp(join(tmpdir(), "omlx-classifier-server-"));
    const directory = options.where === "managed" ? join(home, ".prism-mcp", "omlx", "server") : join(home, ".omlx");
    await mkdir(directory, { recursive: true });
    const extra = join(home, "elsewhere");
    if (options.settings !== false) await writeFile(join(directory, "settings.json"), JSON.stringify({ ...(options.key === null ? {} : { auth: { api_key: options.key ?? "synthetic-key" } }),
        ...(options.classifier === "model_dir" ? { model: { model_dirs: [extra] } } : {}) }));
    const kind = options.classifier ?? "folder";
    if (kind === "folder") await mkdir(join(directory, "models", catalogue()), { recursive: true });
    if (kind === "model_dir") await mkdir(join(extra, catalogue()), { recursive: true });
    if (kind === "profile") await writeFile(join(directory, "model_settings.json"), JSON.stringify({ version: 1, models: { [catalogue()]: {} } }));
    return home;
}

describe("what counts as configured", () => {
    it.each([["absent", undefined], ["empty", ""], ["outside the catalogue", OUTSIDE]])("%s: refuses with omlx_classifier_not_configured", async (_name, value) => {
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe(value ?? "<absent>");
    });
    it("a catalogue entry resolves, and nothing else does", async () => {
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, catalogue());
        expect(await m.setting.resolveOmlxClassifierModel()).toBe(catalogue());
        expect(m.setting.isOmlxClassifierCatalogueId(catalogue())).toBe(true);
        expect(m.setting.isOmlxClassifierCatalogueId(OUTSIDE)).toBe(false);
        expect(m.setup.OMLX_CLASSIFIER_CATALOGUE.every(model => model.role === "classifier")).toBe(true);
    });
    it("a synthetic catalogue entry is honoured, so no real ID is needed to configure it", async () => {
        await load(undefined, WORKER);
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, WORKER);
        expect(await m.setting.resolveOmlxClassifierModel()).toBe(WORKER);
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, "prism-coder-9b-mlx-8bit");
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
    });
});

describe("migration", () => {
    it.each([["an existing server's model folder", { where: "existing", classifier: "folder" }], ["an existing server's profiles", { where: "existing", classifier: "profile" }],
        ["a model folder named in its settings", { where: "existing", classifier: "model_dir" }], ["the managed server's model folder", { where: "managed", classifier: "folder" }]] as const)(
        "writes the catalogue classifier once for a hand setup with no saved record: %s", async (_name, options) => {
            vi.stubEnv("HOME", await serverHome(options));
            expect(await saved()).toBe("<absent>");
            expect(await m.setting.resolveOmlxClassifierModel()).toBe(catalogue());
            expect(await saved()).toBe(catalogue());
        });
    it("also covers a setup whose saved record is Ollama-only and which calls oMLX explicitly", async () => {
        vi.stubEnv("HOME", await serverHome());
        await m.storage.setSetting(m.settings.LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "ollama", source: "existing" }));
        expect(await m.setting.resolveOmlxClassifierModel()).toBe(catalogue());
    });
    it("leaves the key unset with no oMLX server configured, and refuses", async () => {
        await m.storage.setSetting(m.settings.LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "omlx", source: "existing" }));
        expect(await m.setting.migrateOmlxClassifierSetting()).toBeNull();
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe("<absent>");
    });
    it("leaves the key unset when the classifier is not downloaded, and refuses", async () => {
        vi.stubEnv("HOME", await serverHome({ classifier: "none" }));
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe("<absent>");
    });
    it("takes the existing server's key from OMLX_API_KEY too, as the client does: the variable alone plus a downloaded classifier migrates", async () => {
        vi.stubEnv("HOME", await serverHome({ settings: false }));
        vi.stubEnv("OMLX_API_KEY", "synthetic-env-key");
        expect(await m.setting.resolveOmlxClassifierModel()).toBe(catalogue());
        expect(await saved()).toBe(catalogue());
    });
    it.each([["empty", ""], ["blank", "   "]])("an %s OMLX_API_KEY does not count as a configured server", async (_name, value) => {
        vi.stubEnv("HOME", await serverHome({ settings: false }));
        vi.stubEnv("OMLX_API_KEY", value);
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
    });
    it("OMLX_API_KEY alone is not enough without the classifier downloaded, and does not configure the managed server", async () => {
        vi.stubEnv("OMLX_API_KEY", "synthetic-env-key");
        vi.stubEnv("HOME", await serverHome({ settings: false, classifier: "none" }));
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        vi.stubEnv("HOME", await serverHome({ where: "managed", key: null }));
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe("<absent>");
    });
    it("leaves the key unset when the server's settings carry no API key", async () => {
        vi.stubEnv("HOME", await serverHome({ key: null }));
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe("<absent>");
    });
    it("decides from local files only: it never calls the network", async () => {
        vi.stubEnv("HOME", await serverHome());
        const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
        expect(await m.setting.migrateOmlxClassifierSetting()).toBe(catalogue());
        expect(network).not.toHaveBeenCalled();
    });
    it("a read-only caller (the dashboard page) never writes", async () => {
        vi.stubEnv("HOME", await serverHome());
        await expect(m.setting.resolveOmlxClassifierModel({ migrate: false })).rejects.toThrow("omlx_classifier_not_configured");
        expect(await saved()).toBe("<absent>");
    });
    it("never overwrites a chosen value, even an empty or unusable one", async () => {
        vi.stubEnv("HOME", await serverHome());
        for (const chosen of ["", OUTSIDE]) {
            await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, chosen);
            expect(await m.setting.migrateOmlxClassifierSetting()).toBe(chosen);
            expect(await saved()).toBe(chosen);
        }
    });
    it("is compare-and-set: a value written meanwhile survives", async () => {
        vi.stubEnv("HOME", await serverHome());
        const cas = vi.spyOn(m.storage, "compareAndSetSetting").mockImplementationOnce(async key => {
            await m.storage.setSetting(key, "synthetic-concurrent-choice");
            return false;
        });
        expect(await m.setting.migrateOmlxClassifierSetting()).toBe("synthetic-concurrent-choice");
        expect(cas).toHaveBeenCalledWith(m.keys.OMLX_CLASSIFIER_MODEL_KEY, catalogue(), { [m.keys.OMLX_CLASSIFIER_MODEL_KEY]: null });
        expect(await saved()).toBe("synthetic-concurrent-choice");
    });
    it("never runs inside an approved execution", async () => {
        vi.stubEnv("HOME", await serverHome());
        await m.scope.runInApprovedExecution(async () => {
            expect(await m.setting.migrateOmlxClassifierSetting()).toBeNull();
            await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_not_configured");
        });
        expect(await saved()).toBe("<absent>");
    });
});

describe("the environment override", () => {
    it("is fixed at process start, wins over a saved choice, and is never persisted", async () => {
        await load("synthetic-env-classifier");
        vi.stubEnv("HOME", await serverHome());
        expect(await m.setting.resolveOmlxClassifierModel()).toBe("synthetic-env-classifier");
        expect(await m.setting.migrateOmlxClassifierSetting()).toBeNull();
        expect(await saved()).toBe("<absent>");
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, catalogue());
        expect(await m.setting.resolveOmlxClassifierModel()).toBe("synthetic-env-classifier");
        expect(m.setting.omlxClassifierChange()).toEqual({ allowed: false, reason: "environment" });
        expect(m.setting.omlxClassifierEnvironmentOverride()).toEqual({ set: true, model: "synthetic-env-classifier", valid: true });
    });
    it.each(["bad value", " lead", ""])("an invalid override %j refuses and never drops to the saved value", async value => {
        await load(value);
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, catalogue());
        await expect(m.setting.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_model_invalid");
        expect(m.setting.omlxClassifierEnvironmentOverride()).toEqual({ set: true, valid: false });
    });
});

describe("refusal at every entry point, with zero generation requests", () => {
    const runtime = () => {
        const target = (model?: string) => m.provider.createOmlxTarget("http://127.0.0.1:8000/v1", model ?? WORKER, 65_536, "synthetic-key");
        return { detect: vi.fn(async (model?: string) => target(model)), acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}),
            listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
            generate: vi.fn(async () => ({ ok: true as const, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" })) };
    };
    const ask = (): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code", local_backend: "omlx", local_model: WORKER, cloud_fallback: false, escalation: "report", verify: false });
    it.each([["absent", undefined], ["empty", ""], ["outside the catalogue", OUTSIDE]])("inference with a classifier that is %s", async (_name, value) => {
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        const omlx = runtime();
        const deps = { omlx, entitlements, freemem: () => 30 * 1024 ** 3, listTags: vi.fn(), listLoaded: vi.fn(), ollamaUrl: "http://127.0.0.1:11434",
            callLocal: vi.fn(), callCloud: vi.fn(), callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED") } as unknown as InferDeps;
        const result = await m.handler.runInfer(ask(), deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_not_configured" } });
        await expect(m.handler.runInfer({ ...ask(), escalation: undefined }, deps)).rejects.toThrow("omlx_classifier_not_configured");
        for (const call of [omlx.detect, omlx.acquire, omlx.generate, deps.callLayer1, deps.callLocal, deps.callCloud]) expect(call).not.toHaveBeenCalled();
    });
    it.each([["absent", undefined], ["outside the catalogue", OUTSIDE]])("the natural-language memory boundary with a classifier that is %s", async (_name, value) => {
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        const omlx = runtime();
        const verdict = await m.layer1.classifyOmlxBoundary("What could explain this change in behavior?", omlx as never, () => 30 * 1024 ** 3);
        expect(verdict).toBe("ERROR");
        for (const call of [omlx.detect, omlx.acquire, omlx.generate]) expect(call).not.toHaveBeenCalled();
    });
    it.each([["absent", undefined], ["empty", ""], ["outside the catalogue", OUTSIDE]])("the dashboard test with a classifier that is %s", async (_name, value) => {
        if (value !== undefined) await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, value);
        const { handleLocalCodingRoutes } = await import("../../src/dashboard/localCodingRouter.js");
        const { createServer } = await import("node:http");
        const infer = vi.fn();
        const server = createServer((req, res) => { void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
            settings: async () => ({ backend: "omlx", source: "existing", models: { omlx: { coder: WORKER } } }), imageSettings: async () => ({}),
            inspect: async () => ({ advertised_models: [WORKER, catalogue()] }) as never, infer }); });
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
        await m.storage.setSetting(m.keys.OMLX_CLASSIFIER_MODEL_KEY, catalogue());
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
        expect(requests.every(request => request.model === catalogue() && request.timeoutMs <= 1_000)).toBe(true);
    }, 30_000);
    it("is bounded by the call budget as well, and the adapter takes the smaller of the two", async () => {
        const generate = vi.fn(async () => ({ ok: true as const, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        const messages = [{ role: "user", content: "Classify this synthetic request." }];
        const call = (remaining: number, readTimeout: number) => m.layer1.omlxLayer1Fetch(generate, () => remaining, readTimeout)("http://x/api/chat",
            { method: "POST", body: JSON.stringify({ messages, options: { num_predict: 16 } }) });
        await call(60_000, 5_000); await call(2_000, 5_000);
        expect(generate.mock.calls.map(c => (c as unknown as [{ timeoutMs: number }])[0].timeoutMs)).toEqual([5_000, 2_000]);
    });
    it("is not read for an Ollama request: it governs only the oMLX classifier", async () => {
        const tuning = vi.fn(async () => ({ tuning: m.keys.resolveLocalCodingTuning({ classifierReadTimeoutMs: 1_000 }), raw: "", invalid: false }));
        const deps = { entitlements, freemem: () => 30 * 1024 ** 3, listTags: vi.fn(async () => new Set(["prism-coder:4b"])), listLoaded: vi.fn(async () => new Set<string>()),
            ollamaUrl: "http://127.0.0.1:11434", callLocal: vi.fn(async () => ({ ok: true as const, text: "def f():\n    return 1\n", doneReason: "stop" })),
            callCloud: vi.fn(), callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"), localCodingTuning: tuning, probeNumCtx: async () => 32768,
            classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
        const result = await m.handler.runInfer({ prompt: "Draft a Python helper.", mode: "code", local_backend: "ollama", cloud_fallback: false, escalation: "report", verify: false }, deps);
        expect(result.backend).toMatch(/^ollama-/);
        expect(tuning).not.toHaveBeenCalled();
    });
});
