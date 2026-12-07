/**
 * Host-approved tasks pin their fallback models at preparation. Real settings
 * storage (a temporary file), the real host-task record and binding, synthetic model IDs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";

const PRIMARY = "synthetic-host-primary";
const FALLBACK_ONE = "synthetic-host-fallback-one";
const FALLBACK_TWO = "synthetic-host-fallback-two";
const OUTPUT = "def identity(value):\n    return value\n";
vi.mock("../../src/utils/executionRoles.js", () => ({ readExecutionAssignments: async () => ({}), configuredHostProfiles: async () => [] }));
vi.mock("../../src/utils/localCodingSettings.js", async importOriginal => ({ ...await importOriginal<any>(),
    readLocalCodingSettings: async () => ({ backend: "omlx", source: "existing", models: { omlx: { coder: PRIMARY, reviewer: PRIMARY } } }) }));
vi.mock("../../src/utils/localImageSettings.js", async importOriginal => ({ ...await importOriginal<any>(), readLocalImageSettings: async () => ({}) }));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));
vi.mock("../../src/utils/inferenceMetrics.js", async importOriginal => ({ ...await importOriginal<any>(), recordInference: vi.fn(), formatInferenceMetrics: () => "" }));
vi.mock("../../src/utils/omlxProvider.js", async importOriginal => ({ ...await importOriginal<any>(),
    withInferenceResourceLease: async (_uses: boolean, work: () => Promise<unknown>) => work(),
    withOllamaResourceLease: async (work: () => Promise<unknown>) => work() }));
let temp: string;
beforeEach(() => {
    vi.clearAllMocks(); vi.resetModules();
    temp = mkdtempSync(join(tmpdir(), "prism-fallback-host-"));
    // An empty home: this machine's own oMLX server must never decide a test.
    vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "prism-fallback-host-home-")));
    vi.stubEnv("PRISM_HOST_TASKS", "required"); vi.stubEnv("PRISM_DATA_DIR", temp); vi.stubEnv("PRISM_CONFIG_PATH", join(temp, "config.db"));
});
afterEach(async () => {
    (await import("../../src/storage/configStorage.js")).closeConfigStorage();
    vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(temp, { recursive: true, force: true });
});
const ask = (): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code", local_role: "coder", cloud_fallback: false, escalation: "report", verify: false });
const body = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0]!.text);

async function fixture() {
    const storage = await import("../../src/storage/configStorage.js");
    const keys = await import("../../src/utils/localCodingTuning.js");
    const { createOmlxTarget, OmlxError } = await import("../../src/utils/omlxProvider.js");
    const { OMLX_CLASSIFIER_CATALOGUE } = await import("../../src/utils/omlxSetup.js");
    const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
    const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
    // A configured oMLX server with the classifier downloaded: the local files that decide the migration.
    mkdirSync(join(process.env.HOME!, ".omlx", "models", OMLX_CLASSIFIER_CATALOGUE[0].id), { recursive: true });
    writeFileSync(join(process.env.HOME!, ".omlx", "settings.json"), JSON.stringify({ auth: { api_key: "test-key" } }));
    await storage.setSetting(keys.LOCAL_CODING_FALLBACKS_KEY, JSON.stringify({ omlx: { coder: [FALLBACK_ONE, FALLBACK_TWO] } }));
    await storage.setSetting(keys.LOCAL_CODING_TUNING_KEY, JSON.stringify({ primaryRetryWaitMs: 0, minRemainingBudgetMs: 0 }));
    const generated: string[] = [];
    const refuse = new Set<string>([PRIMARY]);
    const omlx = {
        detect: vi.fn(async (model?: string) => createOmlxTarget("http://127.0.0.1:18000/v1", model!, 65_536, "synthetic-host-test-key")),
        acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}),
        listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
        reclaim: vi.fn(async (target: { model: string }) => { if (refuse.has(target.model)) throw new OmlxError("omlx_memory_pressure"); }),
        generate: vi.fn(async (target: { model: string }) => { generated.push(target.model); return { ok: true as const, text: OUTPUT, doneReason: "stop" as const }; }),
    };
    const deps = { entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
        features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } }, freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: vi.fn(), listLoaded: vi.fn(), callLocal: vi.fn(), callCloud: vi.fn(), omlx,
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"), classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
    const prepare = async () => body(await prismInferHandler(ask(), deps));
    const execute = (packet: unknown) => executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
    return { storage, keys, deps, omlx, generated, refuse, prepare, execute, prismInferHandler, catalogue: OMLX_CLASSIFIER_CATALOGUE[0].id };
}

describe("host-approved tasks", () => {
    it("pins the ordered candidate list at preparation and falls back only inside it", async () => {
        const f = await fixture();
        const packet = await f.prepare();
        expect(packet.host_task.execution).toMatchObject({ local_backend: "omlx", local_model: PRIMARY, local_fallback_models: [FALLBACK_ONE, FALLBACK_TWO] });
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: "omlx", model_picked: FALLBACK_ONE,
            fallback_from: { model: PRIMARY, reason: "omlx_memory_pressure" } });
        expect(f.generated).toEqual([FALLBACK_ONE]);
    });
    it("never falls beyond the pinned list: when every pinned candidate is refused the task is refused", async () => {
        const f = await fixture();
        f.refuse.add(FALLBACK_ONE); f.refuse.add(FALLBACK_TWO);
        const packet = await f.prepare();
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_memory_pressure" },
            fallback_attempts: [{ model: PRIMARY }, { model: FALLBACK_ONE }, { model: FALLBACK_TWO }] });
        expect(f.generated).toEqual([]);
    });
    it("never refits project memory for a fallback: a pinned fallback whose window is too small is refused", async () => {
        const f = await fixture();
        const { createOmlxTarget } = await import("../../src/utils/omlxProvider.js");
        f.omlx.detect.mockImplementation(async (model?: string) => createOmlxTarget("http://127.0.0.1:18000/v1", model!, model === PRIMARY ? 65_536 : 1_500, "synthetic-host-test-key"));
        const packet = await f.prepare();
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_memory_pressure" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_memory_pressure" }, { model: FALLBACK_ONE, reason: "omlx_ctx_insufficient" },
                { model: FALLBACK_TWO, reason: "omlx_ctx_insufficient" }] });
        expect(f.generated).toEqual([]);
    });
    it.each(["fallback list", "tuning", "classifier"])("changing the %s between prepare and execute refuses with host_task_binding_changed", async which => {
        const f = await fixture();
        const packet = await f.prepare();
        if (which === "fallback list") await f.storage.setSetting(f.keys.LOCAL_CODING_FALLBACKS_KEY, JSON.stringify({ omlx: { coder: [FALLBACK_TWO] } }));
        else if (which === "tuning") await f.storage.setSetting(f.keys.LOCAL_CODING_TUNING_KEY, JSON.stringify({ primaryRetryWaitMs: 1 }));
        else await f.storage.setSetting(f.keys.OMLX_CLASSIFIER_MODEL_KEY, "");
        await expect(f.execute(packet)).rejects.toThrow("host_task_binding_changed");
        expect(f.generated).toEqual([]);
    });
    it("the keep-loaded record is not part of the approval binding: it cannot change the output, and is read fresh when used", async () => {
        const f = await fixture();
        const packet = await f.prepare();
        await f.storage.setSetting(f.keys.LOCAL_CODING_KEEP_LOADED_KEY, JSON.stringify({ omlx: { [FALLBACK_ONE]: { keepLoaded: true } } }));
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: "omlx", model_picked: FALLBACK_ONE });
    });
    it("a tool caller cannot supply the list, in a request or in an approved execution", async () => {
        const f = await fixture();
        const { isPrismInferArgs, isPreparedInferArgs } = await import("../../src/tools/prismInferHandler.js");
        expect(isPrismInferArgs({ ...ask(), local_fallback_models: [FALLBACK_TWO] })).toBe(false);
        expect(isPreparedInferArgs({ ...ask(), local_model: PRIMARY, local_fallback_models: [FALLBACK_TWO] })).toBe(true);
        expect(isPreparedInferArgs({ ...ask(), local_fallback_models: [FALLBACK_TWO] })).toBe(false);
        expect(isPreparedInferArgs({ ...ask(), local_model: PRIMARY, local_fallback_models: [PRIMARY] })).toBe(false);
        await expect(f.prismInferHandler({ ...ask(), local_fallback_models: ["synthetic-injected"] }, f.deps)).rejects.toThrow("Invalid arguments");
        const packet = await f.prepare();
        expect(packet.host_task.execution.local_fallback_models).toEqual([FALLBACK_ONE, FALLBACK_TWO]);
        expect(JSON.stringify(packet.host_task.request)).not.toContain("local_fallback_models");
    });
    it("is absent from the public tool schema", async () => {
        const { PRISM_INFER_TOOL } = await import("../../src/tools/prismInferHandler.js");
        expect(JSON.stringify(PRISM_INFER_TOOL.inputSchema)).not.toContain("local_fallback_models");
    });
    it("changing the environment classifier override between prepare and execute refuses with host_task_binding_changed", async () => {
        const f = await fixture();
        const packet = await f.prepare();
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_MODEL", "synthetic-env-classifier");
        vi.resetModules();
        const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
        await expect(executeApprovedHostTask(packet, async () => "ran")).rejects.toThrow("host_task_binding_changed");
    });
    it("reports an unreadable stored list, a truncated list and unreadable tuning from the frozen packet", async () => {
        const f = await fixture();
        await f.storage.setSetting(f.keys.LOCAL_CODING_TUNING_KEY, JSON.stringify({ primaryRetryWaitMs: 0, minRemainingBudgetMs: 0, maxFallbacks: 1 }));
        const truncated = await f.prepare();
        expect(truncated.host_task.metadata.fallbackNotes).toEqual([{ tier: "omlx", reason: "local_coding_fallbacks_truncated" }]);
        expect(truncated.host_task.execution.local_fallback_models).toEqual([FALLBACK_ONE]);
        expect((await f.execute(truncated)).structuredContent?.attempts).toContainEqual({ tier: "omlx", reason: "local_coding_fallbacks_truncated" });
        await f.storage.setSetting(f.keys.LOCAL_CODING_FALLBACKS_KEY, "{broken");
        await f.storage.setSetting(f.keys.LOCAL_CODING_TUNING_KEY, "{broken");
        f.refuse.clear();
        const unreadable = await f.prepare();
        expect(unreadable.host_task.execution.local_fallback_models).toBeUndefined();
        const attempts = (await f.execute(unreadable)).structuredContent?.attempts;
        expect(attempts).toContainEqual({ tier: "omlx", reason: "local_coding_fallbacks_invalid" });
        expect(attempts).toContainEqual({ tier: "omlx", reason: "local_coding_tuning_invalid" });
    });
    it("an explicit model in the request pins no list", async () => {
        const f = await fixture();
        const packet = body(await f.prismInferHandler({ ...ask(), local_backend: "omlx", local_model: PRIMARY }, f.deps));
        expect(packet.host_task.execution.local_fallback_models).toBeUndefined();
    });
    it("with the classifier key absent, prepare then execute classifies with the catalogue classifier", async () => {
        const f = await fixture();

        expect(await f.storage.getSetting(f.keys.OMLX_CLASSIFIER_MODEL_KEY, "", { fresh: true })).toBe("");
        const packet = await f.prepare();
        expect(await f.storage.getSetting(f.keys.OMLX_CLASSIFIER_MODEL_KEY, "", { fresh: true })).toBe(f.catalogue);
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: "omlx", model_picked: FALLBACK_ONE });
        expect(vi.mocked(f.deps.callLayer1!).mock.calls[0][2]).toBe(f.catalogue);
    });
});
