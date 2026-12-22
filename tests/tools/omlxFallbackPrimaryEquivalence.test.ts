/**
 * The dashboard's validation primary (omlxFallbackPrimary) against the primary inference actually selects and skips.
 * Equivalent for saved-role requests that name no backend or model; a deliberate divergence for an explicit backend.
 * Real settings storage (a temporary file), synthetic model IDs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import type { ExecutionAssignments } from "../../src/utils/executionRoles.js";
import type { LocalCodingSettings } from "../../src/utils/localCodingSettings.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";
import { omlxFallbackPrimary } from "../../src/utils/omlxFallbackPrimary.js";

const A = "synthetic-saved-coding-a";
const X = "synthetic-assigned-x";
const OUTPUT = "def identity(value):\n    return value\n";
const state = vi.hoisted(() => ({ settings: {} as LocalCodingSettings, assignments: {} as ExecutionAssignments }));
vi.mock("../../src/utils/executionRoles.js", async importOriginal => ({ ...await importOriginal<any>(),
    readExecutionAssignments: async () => state.assignments, configuredHostProfiles: async () => [] }));
vi.mock("../../src/utils/localCodingSettings.js", async importOriginal => ({ ...await importOriginal<any>(), readLocalCodingSettings: async () => state.settings }));
vi.mock("../../src/utils/localImageSettings.js", async importOriginal => ({ ...await importOriginal<any>(), readLocalImageSettings: async () => ({}) }));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));
vi.mock("../../src/utils/inferenceMetrics.js", async importOriginal => ({ ...await importOriginal<any>(), recordInference: vi.fn(), formatInferenceMetrics: () => "" }));
const REGISTERED = [{ id: OMLX_CLASSIFIER_CATALOGUE()[0].id, weightBytes: 20 * 1024 ** 3, contextTokens: 32_768 },
    { id: A, weightBytes: 9 * 1024 ** 3, contextTokens: 65_536 }, { id: X, weightBytes: 9 * 1024 ** 3, contextTokens: 65_536 }];
vi.mock("../../src/utils/omlxProvider.js", async importOriginal => ({ ...await importOriginal<any>(),
    inspectOmlxCodingModels: async () => REGISTERED, configuredOmlxModel: async (model?: string) => model,
    withInferenceResourceLease: async (_uses: boolean, work: () => Promise<unknown>) => work(),
    withOllamaResourceLease: async (work: () => Promise<unknown>) => work() }));
let temp: string;
beforeEach(async () => {
    vi.clearAllMocks(); vi.resetModules();
    vi.stubEnv("PRISM_HOST_TASKS", "required");
    temp = mkdtempSync(join(tmpdir(), "prism-fallback-primary-"));
    vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "prism-fallback-primary-home-")));
    await reloadThinPolicies();
    vi.stubEnv("PRISM_DATA_DIR", temp); vi.stubEnv("PRISM_CONFIG_PATH", join(temp, "config.db"));
    state.settings = { backend: "omlx", source: "existing", models: { omlx: { coder: A } } };
    state.assignments = { coder: { runtime: "omlx", model: X } };
});
afterEach(async () => {
    (await import("../../src/storage/configStorage.js")).closeConfigStorage();
    vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(temp, { recursive: true, force: true });
});
const ask = (extra: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code", local_role: "coder",
    cloud_fallback: false, escalation: "report", verify: false, ...extra });
const body = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0]!.text);

async function fixture() {
    const storage = await import("../../src/storage/configStorage.js");
    const keys = await import("../../src/utils/localCodingTuning.js");
    const { createOmlxTarget, OmlxError } = await import("../../src/utils/omlxProvider.js");
    const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
    const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
    await storage.setSetting(keys.LOCAL_CODING_FALLBACKS_KEY, JSON.stringify({ omlx: { coder: [A] } }));
    await storage.setSetting(keys.LOCAL_CODING_TUNING_KEY, JSON.stringify({ primaryRetryWaitMs: 0, minRemainingBudgetMs: 0 }));
    const generated: string[] = [], refuse = new Set<string>();
    const omlx = {
        detect: vi.fn(async (model?: string) => createOmlxTarget("http://127.0.0.1:18000/v1", model!, 65_536, "synthetic-key")),
        acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}),
        listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
        reclaim: vi.fn(async (target: { model: string }) => { if (refuse.has(target.model)) throw new OmlxError("omlx_memory_pressure"); }),
        generate: vi.fn(async (target: { model: string }) => { generated.push(target.model); return { ok: true as const, text: OUTPUT, doneReason: "stop" as const }; }),
    };
    const deps = { entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
        features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } }, freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: vi.fn(), listLoaded: vi.fn(), callLocal: vi.fn(), callCloud: vi.fn(), omlx,
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"), classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
    const execute = (packet: unknown) => executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
    return { deps, generated, refuse, prismInferHandler, execute };
}
const helper = () => omlxFallbackPrimary(state.settings, state.assignments, "coder");

describe("equivalence for saved-role requests that name no backend or model", () => {
    it("assigned oMLX: inference's primary is the helper's, and the list is used without it", async () => {
        const f = await fixture();
        const packet = body(await f.prismInferHandler(ask(), f.deps));
        expect(packet.host_task.execution).toMatchObject({ local_backend: "omlx", local_model: helper(), local_fallback_models: [A] });
        expect(helper()).toBe(X);
    });
    it("assigned oMLX, executed: the refused primary is the helper's and the fallback is tried", async () => {
        const f = await fixture();
        f.refuse.add(X);
        const result = await f.execute(body(await f.prismInferHandler(ask(), f.deps)));
        expect(result.structuredContent).toMatchObject({ backend: "omlx", model_picked: A, fallback_from: { model: helper() } });
        expect(f.generated).toEqual([A]);
    });
    it("Auto assignment with oMLX preferred: the saved coding model is both primaries, and it is skipped", async () => {
        state.assignments = { coder: { runtime: "auto" } };
        state.settings = { backend: "omlx", source: "existing", models: { omlx: { coder: A } } };
        const f = await fixture();
        const packet = body(await f.prismInferHandler(ask(), f.deps));
        expect(packet.host_task.execution).toMatchObject({ local_backend: "omlx", local_model: helper() });
        expect(packet.host_task.execution.local_fallback_models).toBeUndefined();
        expect(helper()).toBe(A);
    });
    it("an explicit model gets no fallbacks, and an Auto-selected backend is never pinned", async () => {
        const f = await fixture();
        const explicit = body(await f.prismInferHandler(ask({ local_backend: "omlx", local_model: X }), f.deps));
        expect(explicit.host_task.execution.local_fallback_models).toBeUndefined();
        state.assignments = {};
        state.settings = { backend: "auto", source: "existing", models: { omlx: { coder: X } } };
        const auto = await f.prismInferHandler(ask(), f.deps);
        expect(JSON.stringify(auto)).toContain("host_task_explicit_backend_required");
    });
});

describe("the deliberate divergence: an explicit backend ignores the assignment", () => {
    it("saved A, assigned X, list [A]: an ordinary request has primary X and fallbacks [A]; explicit oMLX has primary A and no fallbacks", async () => {
        const f = await fixture();
        const ordinary = body(await f.prismInferHandler(ask(), f.deps));
        expect(ordinary.host_task.execution).toMatchObject({ local_model: X, local_fallback_models: [A] });
        const explicit = body(await f.prismInferHandler(ask({ local_backend: "omlx" }), f.deps));
        expect(explicit.host_task.execution).toMatchObject({ local_backend: "omlx", local_model: A });
        expect(explicit.host_task.execution.local_fallback_models).toBeUndefined();
        // The dashboard validates against the ordinary request's primary.
        expect(helper()).toBe(X);
    });
    it("executed: explicit oMLX refuses A and never tries a fallback", async () => {
        const f = await fixture();
        f.refuse.add(A);
        const result = await f.execute(body(await f.prismInferHandler(ask({ local_backend: "omlx" }), f.deps)));
        expect(f.generated).toEqual([]);
        const reply = JSON.stringify(result);
        expect(reply).toContain("omlx_memory_pressure");
        expect(reply).not.toContain("fallback_from");
    });
});
