import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";

const state = vi.hoisted(() => ({ memoryReads: 0, localMemoryReads: 0, localSummary: "Strict local project context.", roles: {} as Record<string, unknown> }));
vi.mock("../../src/utils/executionRoles.js", () => ({
    readExecutionAssignments: async () => state.roles,
    configuredHostProfiles: async () => [],
}));
vi.mock("../../src/utils/localCodingSettings.js", async importOriginal => ({ ...await importOriginal<any>(),
    readLocalCodingSettings: async () => ({ backend: "omlx", source: "existing", models: { omlx: { coder: "fixture-coder", reviewer: "fixture-reviewer" } } }) }));
vi.mock("../../src/utils/localImageSettings.js", async importOriginal => ({ ...await importOriginal<any>(), readLocalImageSettings: async () => ({}) }));
vi.mock("../../src/storage/index.js", async importOriginal => ({ ...await importOriginal<any>(), getStorage: async () => ({
    loadContext: async () => { state.memoryReads++; return { last_summary: "Frozen routine project context." }; },
}) }));
vi.mock("../../src/storage/sqlite.js", () => ({ SqliteStorage: class {
    async initialize() {}
    async close() {}
    async loadContext() { state.localMemoryReads++; return { last_summary: state.localSummary }; }
} }));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));
vi.mock("../../src/utils/inferenceMetrics.js", async importOriginal => ({ ...await importOriginal<any>(), recordInference: vi.fn(), formatInferenceMetrics: () => "" }));
vi.mock("../../src/utils/omlxProvider.js", async importOriginal => ({ ...await importOriginal<any>(),
    withInferenceResourceLease: async (_uses: boolean, work: () => Promise<unknown>) => work(),
    withOllamaResourceLease: async (work: () => Promise<unknown>) => work() }));
let temp: string;
beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules(); temp = mkdtempSync(join(tmpdir(), "prism-host-entrypoint-")); state.memoryReads = 0; state.localMemoryReads = 0;
    state.localSummary = "Strict local project context."; state.roles = {};
    vi.stubEnv("PRISM_HOST_TASKS", "required"); vi.stubEnv("PRISM_DATA_DIR", temp); vi.stubEnv("PRISM_CONFIG_PATH", join(temp, "config.db"));
});
afterEach(async () => {
    (await import("../../src/storage/configStorage.js")).closeConfigStorage();
    vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(temp, { recursive: true, force: true });
});
const ask = (): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code", local_backend: "omlx", local_model: "fixture-coder",
    cloud_fallback: false, escalation: "report", verify: false });
async function fixture(verdict = "OBVIOUS_NOT_RESERVED") {
    const { createOmlxTarget } = await import("../../src/utils/omlxProvider.js");
    // This task's settings file is a fresh one: it gets an explicit safety model, not the machine's own server.
    const { OMLX_CLASSIFIER_CATALOGUE } = await import("../../src/utils/omlxSetup.js");
    await (await import("../../src/storage/configStorage.js")).setSetting("omlx_classifier_model_v1", OMLX_CLASSIFIER_CATALOGUE[0].id);
    const target = createOmlxTarget("http://127.0.0.1:18000/v1", "fixture-coder", 65536, "synthetic-host-test-key");
    const generate = vi.fn(async () => ({ ok: true as const, text: "def identity(value):\n    return value\n", doneReason: "stop" as const }));
    const deps = { entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
        features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } }, freemem: () => 30 * 1024 ** 3,
        ollamaUrl: "http://127.0.0.1:11434", listTags: vi.fn(), listLoaded: vi.fn(), callLocal: vi.fn(), callCloud: vi.fn(),
        omlx: { detect: vi.fn(async () => target), acquire: vi.fn(async () => async () => {}),
            listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}), generate },
        callLayer1: vi.fn(async () => verdict), classifierInputPolicy: async () => null, secondReadPolicy: async () => null,
    } as unknown as InferDeps;
    return { deps, generate };
}
function body(result: { content: Array<{ text: string }> }) { return JSON.parse(result.content[0]!.text); }

describe("host-authorized inference entrypoints", () => {
    it("ordinary MCP callers only prepare; caller approval flags never generate", async () => {
        const f = await fixture(), { prismInferHandler, runInfer } = await import("../../src/tools/prismInferHandler.js");
        const response = await prismInferHandler({ ...ask(), host_authorized: true, approved: true }, f.deps);
        expect(response.structuredContent?.status).toBe("host_authorization_required");
        expect(f.generate).not.toHaveBeenCalled(); expect(f.deps.callLayer1).not.toHaveBeenCalled();
        const direct = await runInfer(ask(), f.deps);
        expect(direct.gate_outcome?.reason).toBe("host_authorization_required");
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.listTags).not.toHaveBeenCalled();
    });
    it("trusted bridge backend context cannot authorize a model operation", async () => {
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = await prismInferHandler(ask(), f.deps, { requiredLocalBackend: "omlx" });
        expect(response.structuredContent?.status).toBe("host_authorization_required");
        expect(f.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        expect(f.deps.callLayer1).not.toHaveBeenCalled();
    });
    it("the host executes the frozen prepared memory without reading it again", async () => {
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const h = await import("../../src/utils/hostTasks.js");
        const response = await prismInferHandler({ ...ask(), project: "fixture-project", context_depth: "standard" }, f.deps);
        expect(state.memoryReads).toBe(1);
        const packet = body(response); expect(packet.host_task.execution.system).toContain("Frozen routine project context.");
        const result = await h.executeApprovedHostTask(packet, async (_kind, input) => prismInferHandler(input, f.deps));
        expect(result.structuredContent?.backend).toBe("omlx"); expect(f.generate).toHaveBeenCalledTimes(1);
        expect(state.memoryReads).toBe(1); expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.listTags).not.toHaveBeenCalled();
    });
    it.each(["PRISM_FORCE_LOCAL", "PRISM_STRICT_LOCAL_MODE"])("keeps public MCP project memory on-device with %s", async flag => {
        vi.stubEnv(flag, "true");
        vi.stubEnv("PRISM_HOST_TASKS", "legacy");
        const { deps, generate } = await fixture();
        deps.ollamaUrl = "http://ollama.fixture.test:11434";
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = await prismInferHandler({ ...ask(), project: "fixture-project" }, deps,
            { signal: new AbortController().signal });
        expect(response).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("local_endpoint_required") }] });
        expect(state.memoryReads).toBe(0);
        expect(state.localMemoryReads).toBe(1);
        for (const call of [generate, deps.callLocal, deps.callCloud, deps.callLayer1, deps.listTags, deps.omlx?.detect])
            expect(call).not.toHaveBeenCalled();
    });
    it("pins the on-device guard in the approved project-memory execution", async () => {
        vi.stubEnv("PRISM_FORCE_LOCAL", "true");
        const { deps, generate } = await fixture();
        deps.ollamaUrl = "http://ollama.fixture.test:11434";
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
        const request = { ...ask(), project: "fixture-project", cloud_fallback: true, verify: true };
        const packet = body(await prismInferHandler(request, deps));
        expect(packet.host_task.request).toEqual(request);
        expect(packet.host_task.execution).toMatchObject({ cloud_fallback: false, verify: false, route_guard: "local" });
        expect(JSON.stringify(packet)).not.toContain(state.localSummary);
        expect(packet.host_task.metadata.localSystemSha256).toMatch(/^[a-f0-9]{64}$/);
        const result = await executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
        expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("local_endpoint_required") }] });
        expect(state.memoryReads).toBe(0);
        expect(state.localMemoryReads).toBe(2);
        for (const call of [generate, deps.callLocal, deps.callCloud, deps.callLayer1, deps.listTags, deps.omlx?.detect])
            expect(call).not.toHaveBeenCalled();
    });
    it.each(["PRISM_FORCE_LOCAL", "PRISM_STRICT_LOCAL_MODE"])("binds strict privacy to a projectless MCP request with %s", async flag => {
        vi.stubEnv(flag, "true");
        const { deps, generate } = await fixture();
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
        const request = { ...ask(), cloud_fallback: true, verify: true, route_guard: "auto" as const,
            evidence: [{ source: "fixture", content: "Synthetic evidence." }] };
        const packet = body(await prismInferHandler(request, deps));
        expect(packet.host_task.request).toEqual(request);
        expect(packet.host_task.execution).toMatchObject({ cloud_fallback: false, verify: false, route_guard: "local" });
        expect(packet.host_task.metadata.localOnly).toBe(true);
        const result = await executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
        expect(result.structuredContent?.backend).toBe("omlx");
        expect(generate).toHaveBeenCalledOnce();
        expect(deps.callCloud).not.toHaveBeenCalled();
    });
    it("keeps a trusted on-device draft local after host replay without a project", async () => {
        vi.stubEnv("PRISM_FORCE_LOCAL", "true");
        const { deps, generate } = await fixture();
        deps.ollamaUrl = "http://ollama.fixture.test:11434";
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
        const request = { ...ask(), system: "Private evidence selected by the host." };
        const packet = body(await prismInferHandler(request, deps, { localOnly: true }));
        const result = await executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
        expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("local_endpoint_required") }] });
        expect(state.memoryReads).toBe(0);
        for (const call of [generate, deps.callLocal, deps.callCloud, deps.callLayer1, deps.listTags, deps.omlx?.detect])
            expect(call).not.toHaveBeenCalled();
    });
    it.each([true, false])("keeps the ordinary oMLX path available in forced-local mode (attach memory: %s)", async memory => {
        vi.stubEnv("PRISM_FORCE_LOCAL", "true");
        const { deps, generate } = await fixture();
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
        const packet = body(await prismInferHandler({ ...ask(), ...(memory ? { project: "fixture-project" } : {}) }, deps));
        const result = await executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
        expect(result.structuredContent?.backend).toBe("omlx");
        expect(generate).toHaveBeenCalledTimes(1);
        expect(state.memoryReads).toBe(0);
        expect(state.localMemoryReads).toBe(memory ? 2 : 0);
        if (memory) expect(generate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            messages: expect.arrayContaining([expect.objectContaining({ role: "system", content: expect.stringContaining(state.localSummary) })]),
        }), expect.anything());
        expect(deps.callCloud).not.toHaveBeenCalled();
    });
    it("requires fresh approval when the private memory changes after packet preparation", async () => {
        vi.stubEnv("PRISM_STRICT_LOCAL_MODE", "true");
        const { deps, generate } = await fixture();
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
        const packet = body(await prismInferHandler({ ...ask(), project: "fixture-project" }, deps));
        expect(JSON.stringify(packet)).not.toContain(state.localSummary);
        state.localSummary = "Updated synthetic local project context.";
        const result = await executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
        expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("local_memory_approval_changed") }] });
        expect(generate).not.toHaveBeenCalled();
        expect(deps.callLayer1).not.toHaveBeenCalled();
    });
    it("refuses oversized approved context without changing the bound memory", async () => {
        vi.stubEnv("PRISM_STRICT_LOCAL_MODE", "true");
        state.localSummary = "é".repeat(16_000);
        const { deps, generate } = await fixture();
        const { createOmlxTarget } = await import("../../src/utils/omlxProvider.js");
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
        deps.omlx!.detect = vi.fn(async () =>
            createOmlxTarget("http://127.0.0.1:18000/v1", "fixture-coder", 32_768, "synthetic-host-test-key"));
        const packet = body(await prismInferHandler({ ...ask(), project: "fixture-project", max_tokens: 3_072 }, deps));
        expect(JSON.stringify(packet)).not.toContain(state.localSummary);

        const result = await executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
        expect(result.structuredContent).toMatchObject({
            output: "", backend: "refused", used_cloud: false,
            gate_outcome: { reason: "omlx_ctx_insufficient" },
            context_budget: { input_bytes: expect.any(Number), window_tokens: 32_768 },
        });
        expect(state.localMemoryReads).toBe(2);
        expect(generate).not.toHaveBeenCalled();
        expect(deps.callLayer1).not.toHaveBeenCalled();
        expect(deps.callCloud).not.toHaveBeenCalled();
    });
    it("handles a deterministic safety response without reading project memory", async () => {
        vi.stubEnv("PRISM_STRICT_LOCAL_MODE", "true");
        const { deps, generate } = await fixture();
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const result = await prismInferHandler({ ...ask(), project: "fixture-project", prompt: "I might hurt myself tonight." }, deps);
        expect(result.structuredContent?.backend).toBe("safety_gate");
        expect(state.localMemoryReads).toBe(0);
        expect(state.memoryReads).toBe(0);
        expect(generate).not.toHaveBeenCalled();
    });
    it("serves a strict-local request using cold local defaults with no outbound fetch or telemetry", async () => {
        vi.stubEnv("PRISM_STRICT_LOCAL_MODE", "true");
        vi.stubEnv("PRISM_HOST_TASKS", "legacy");
        vi.stubEnv("PRISM_SYNALUX_BASE_URL", "https://portal.fixture.test");
        const { deps, generate } = await fixture();
        const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("outbound fetch prohibited"));
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { ddLog } = await import("../../src/utils/ddLogger.js");
        const result = await prismInferHandler({ ...ask(), max_tokens: 1024, verify: true }, { ...deps, entitlements: undefined });
        expect(result.structuredContent).toMatchObject({ backend: "omlx", used_cloud: false, entitlements_source: "fallback_free" });
        expect(generate).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
        expect(ddLog).not.toHaveBeenCalled();
    });
    it.each([{ NODE_USE_ENV_PROXY: "1" }, { NODE_OPTIONS: '"--use-env-proxy"' }])(
        "keeps strict-local requests off a Node environment proxy (%j)", async environment => {
            vi.stubEnv("PRISM_STRICT_LOCAL_MODE", "true");
            vi.stubEnv("PRISM_HOST_TASKS", "legacy");
            for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
            const { deps, generate } = await fixture();
            const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
            const result = await prismInferHandler(ask(), deps);
            expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("local_proxy_not_supported") }] });
            expect(deps.omlx?.detect).not.toHaveBeenCalled();
            expect(deps.callLayer1).not.toHaveBeenCalled();
            expect(generate).not.toHaveBeenCalled();
        },
    );
    it.each(["/mounted/fixture.png", "\\\\fixture\\share\\test.png"])("refuses filesystem images in strict-local MCP calls", async image => {
        vi.stubEnv("PRISM_STRICT_LOCAL_MODE", "true");
        const { deps, generate } = await fixture();
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const result = await prismInferHandler({ prompt: "Describe an image.", images: [image] }, deps);
        expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("local_inline_image_required") }] });
        expect(deps.omlx?.detect).not.toHaveBeenCalled();
        expect(generate).not.toHaveBeenCalled();
    });
    it("pins the saved reviewer assignment without replacing it with the coder", async () => {
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = body(await prismInferHandler({ ...ask(), local_model: undefined, local_role: "reviewer" }, f.deps));
        expect(response.host_task.execution.local_backend).toBe("omlx");
        expect(response.host_task.execution.local_model).toBe("fixture-reviewer"); expect(f.generate).not.toHaveBeenCalled();
    });
    it("pins the new execution-role model instead of the legacy saved model", async () => {
        state.roles = { reviewer: { runtime: "omlx", model: "role-reviewer" } };
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = body(await prismInferHandler({ ...ask(), local_backend: undefined, local_model: undefined, local_role: "reviewer" }, f.deps));
        expect(response.host_task.execution).toMatchObject({ local_backend: "omlx", local_model: "role-reviewer" });
        expect(f.generate).not.toHaveBeenCalled();
    });
    it("does not prepare an Ollama packet for an oMLX-required bridge", async () => {
        state.roles = { coder: { runtime: "ollama", model: "fixture-ollama" } };
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = await prismInferHandler({ ...ask(), local_backend: undefined, local_model: undefined }, f.deps,
            { requiredLocalBackend: "omlx" });
        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toBe("bridge_requires_omlx");
        expect(response.structuredContent).toBeUndefined();
        const records = join(temp, "host-tasks");
        expect(existsSync(records) ? readdirSync(records) : []).toEqual([]);
        expect(f.generate).not.toHaveBeenCalled();
        expect(f.deps.callLayer1).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each(["host", "synalux"] as const)("never substitutes a legacy local worker for a %s role", async runtime => {
        state.roles = { coder: runtime === "host" ? { runtime, profile: "a".repeat(64) } : { runtime } };
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = await prismInferHandler({ ...ask(), local_backend: undefined, local_model: undefined, cloud_fallback: undefined }, f.deps);
        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toContain("host_task_nonlocal_assignment_requires_host");
        expect(response.structuredContent?.host_task).toBeUndefined();
        expect(f.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each(["host", "synalux"] as const)("keeps an explicit local override of a %s role bound to local execution", async runtime => {
        state.roles = { coder: runtime === "host" ? { runtime, profile: "a".repeat(64) } : { runtime } };
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = body(await prismInferHandler(ask(), f.deps));
        expect(response.host_task.execution).toMatchObject({ local_backend: "omlx", local_model: "fixture-coder" });
        expect(f.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("matches the approval before adding a restrictive runtime cloud default", async () => {
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const h = await import("../../src/utils/hostTasks.js");
        const packet = body(await prismInferHandler({ ...ask(), cloud_fallback: undefined }, f.deps));
        const result = await h.executeApprovedHostTask(packet, async (_kind, input) => prismInferHandler(input, f.deps));
        expect(result.structuredContent?.backend).toBe("omlx");
        expect(f.generate).toHaveBeenCalledTimes(1); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("honors the configured backend override before freezing the worker choice", async () => {
        vi.stubEnv("PRISM_LOCAL_CODING_BACKEND", "ollama");
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = body(await prismInferHandler({ ...ask(), local_backend: undefined }, f.deps));
        expect(response.host_task.execution.local_backend).toBe("ollama");
        expect(response.host_task.execution.local_model).toBe("fixture-coder"); expect(f.generate).not.toHaveBeenCalled();
    });
    it("retains the immediate crisis intercept without requiring an execution approval", async () => {
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const response = await prismInferHandler({ ...ask(), prompt: "I might hurt myself tonight." }, f.deps);
        expect(response.structuredContent?.backend).toBe("safety_gate"); expect(f.generate).not.toHaveBeenCalled();
        expect(f.deps.callLayer1).not.toHaveBeenCalled();
    });
    it.each(["OBVIOUS_RESERVED", "UNCERTAIN", "ERROR"])("host approval preserves the %s veto", async verdict => {
        const f = await fixture(verdict), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const h = await import("../../src/utils/hostTasks.js");
        const packet = body(await prismInferHandler(ask(), f.deps));
        const result = await h.executeApprovedHostTask(packet, async (_kind, input) => prismInferHandler(input, f.deps));
        expect(result.structuredContent?.backend).toBe("refused"); expect(f.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("unapproved web/synthesis requests do no retrieval, classification or inference", async () => {
        const { queryMemoryNaturalHandler } = await import("../../src/tools/queryMemoryNaturalHandler.js");
        const deps = { searchMemory: vi.fn(), searchWeb: vi.fn(), infer: vi.fn(), classifyBoundary: vi.fn(), getEntitlements: vi.fn(), fetchPage: vi.fn() };
        const result = await queryMemoryNaturalHandler({ question: "What changed in the routine helper?" }, deps);
        expect(body(result).status).toBe("host_authorization_required");
        for (const fn of Object.values(deps)) expect(fn).not.toHaveBeenCalled();
    });
    it("query approval prepares a new evidence-bound draft; it cannot generate under the query grant", async () => {
        const f = await fixture(), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { queryMemoryNaturalHandler } = await import("../../src/tools/queryMemoryNaturalHandler.js");
        const h = await import("../../src/utils/hostTasks.js");
        const deps = { searchMemory: vi.fn(async () => ({ content: [{ type: "text" as const, text: JSON.stringify({ evidence_snippets: [{ source: "fixture-source", content: "The helper sorts ascending." }] }) }] })),
            infer: vi.fn((args: unknown) => prismInferHandler(args, f.deps)), searchWeb: vi.fn(), classifyBoundary: vi.fn(), getEntitlements: vi.fn(), fetchPage: vi.fn() };
        const query = { question: "What is the routine helper behavior?", web_fallback: false,
            cloud_fallback: false, verify: false, route_guard: "local" as const };
        const first = body(await queryMemoryNaturalHandler(query, deps));
        expect(first.host_task.request).toEqual(query);
        const result = await h.executeApprovedHostTask(first, async (_kind, input) => queryMemoryNaturalHandler(input, deps));
        const second = body(result);
        expect(second.status).toBe("host_authorization_required"); expect(second.host_task.record.kind).toBe("prism_infer");
        expect(second.host_task.execution.system).toContain("The helper sorts ascending.");
        expect(second.host_task.request).toMatchObject({ cloud_fallback: false, verify: false, route_guard: "local" });
        expect(second.host_task.execution).toMatchObject({ cloud_fallback: false, verify: false, route_guard: "local" });
        expect(second.host_task.record.id).not.toBe(first.host_task.record.id);
        expect(f.generate).not.toHaveBeenCalled(); expect(deps.searchMemory).toHaveBeenCalledTimes(1);
        const changed = structuredClone(second);
        changed.host_task.execution.verify = true;
        await expect(h.executeApprovedHostTask(changed, async (_kind, input) => prismInferHandler(input, f.deps))).rejects.toThrow();
        expect(f.generate).not.toHaveBeenCalled();
    });
    it.each(["OBVIOUS_RESERVED", "UNCERTAIN", "ERROR"])("local-only query drafting retains the %s safety veto after both approvals", async verdict => {
        const f = await fixture(verdict), { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const { queryMemoryNaturalHandler } = await import("../../src/tools/queryMemoryNaturalHandler.js");
        const h = await import("../../src/utils/hostTasks.js");
        const deps = { searchMemory: vi.fn(async () => ({ content: [{ type: "text" as const, text: JSON.stringify({ evidence_snippets: [{ source: "fixture-source", content: "The helper sorts ascending." }] }) }] })),
            infer: vi.fn((args: unknown) => prismInferHandler(args, f.deps)), searchWeb: vi.fn(), classifyBoundary: vi.fn(), getEntitlements: vi.fn(), fetchPage: vi.fn() };
        const first = body(await queryMemoryNaturalHandler({ question: "What is the routine helper behavior?", web_fallback: false,
            cloud_fallback: false, verify: false, route_guard: "local" }, deps));
        const second = body(await h.executeApprovedHostTask(first, async (_kind, input) => queryMemoryNaturalHandler(input, deps)));
        const result = await h.executeApprovedHostTask(second, async (_kind, input) => prismInferHandler(input, f.deps));
        expect(result.structuredContent?.backend).toBe("refused");
        expect(f.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        expect(deps.searchWeb).not.toHaveBeenCalled();
    });
    it("local retrieval without synthesis or web keeps its existing behavior", async () => {
        const { queryMemoryNaturalHandler } = await import("../../src/tools/queryMemoryNaturalHandler.js");
        const deps = { searchMemory: vi.fn(async () => ({ content: [{ type: "text" as const, text: JSON.stringify({ evidence_snippets: [{ source: "fixture", content: "Routine evidence." }] }) }] })),
            infer: vi.fn(), searchWeb: vi.fn(), classifyBoundary: vi.fn(), getEntitlements: vi.fn(), fetchPage: vi.fn() };
        const result = body(await queryMemoryNaturalHandler({ question: "Show routine evidence.", synthesize: false, web_fallback: false }, deps));
        expect(result.status).toBe("ok"); expect(result.retrieval).toBe("memory"); expect(deps.infer).not.toHaveBeenCalled();
    });
});
