/**
 * A host-approved Ollama coder task freezes the saved thinking choice at preparation. A later save of the setting
 * (stored directly, or saved through the dashboard's HTTP route) neither re-applies to the prepared task nor breaks its
 * approval binding, and a packet prepared inside another approved task freezes it too.
 * Real settings storage (a temporary file), the real host-task record and binding, synthetic model IDs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";
import { passingAnswerCheck } from "../fixtures/answerCheckPolicy.js";

const CODER = "synthetic-host-ollama-coder:latest";
const OUTPUT = "def identity(value):\n    return value\n";
vi.mock("../../src/utils/executionRoles.js", async importOriginal => ({ ...await importOriginal<any>(),
    readExecutionAssignments: async () => ({}), configuredHostProfiles: async () => [] }));
vi.mock("../../src/utils/localCodingSettings.js", async importOriginal => ({ ...await importOriginal<any>(),
    readLocalCodingSettings: async () => ({ backend: "ollama", source: "existing", models: { ollama: { coder: CODER } } }) }));
vi.mock("../../src/utils/localImageSettings.js", async importOriginal => ({ ...await importOriginal<any>(), readLocalImageSettings: async () => ({}) }));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));
vi.mock("../../src/utils/inferenceMetrics.js", async importOriginal => ({ ...await importOriginal<any>(), recordInference: vi.fn(), formatInferenceMetrics: () => "" }));
vi.mock("../../src/utils/omlxProvider.js", async importOriginal => ({ ...await importOriginal<any>(),
    withInferenceResourceLease: async (_uses: boolean, work: () => Promise<unknown>) => work(),
    withOllamaResourceLease: async (work: () => Promise<unknown>) => work() }));
let temp: string;
beforeEach(async () => {
    vi.clearAllMocks(); vi.resetModules();
    temp = mkdtempSync(join(tmpdir(), "prism-thinking-host-"));
    vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "prism-thinking-host-home-")));
    await reloadThinPolicies();
    vi.stubEnv("PRISM_HOST_TASKS", "required"); vi.stubEnv("PRISM_DATA_DIR", temp); vi.stubEnv("PRISM_CONFIG_PATH", join(temp, "config.db"));
});
afterEach(async () => {
    (await import("../../src/storage/configStorage.js")).closeConfigStorage();
    vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(temp, { recursive: true, force: true });
});
const ask = (): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code", local_role: "coder", cloud_fallback: false, escalation: "report", verify: false });
const body = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0]!.text);

const KEY = "local_coding_thinking_v1";
const SHIPPED = "fixture-coder:lg";   // an Ollama classifier the installer data qualifies: the dashboard's classifier fill would pick it

async function fixture() {
    const storage = await import("../../src/storage/configStorage.js");
    const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
    const { executeApprovedHostTask } = await import("../../src/utils/hostTasks.js");
    const { runInApprovedExecution } = await import("../../src/utils/approvedExecutionScope.js");
    const thinkFlags: boolean[] = [];
    const deps = { entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b" },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: vi.fn(async () => new Set([CODER])), listLoaded: vi.fn(async () => new Set<string>()),
        callLocal: vi.fn(async (...a: unknown[]) => { thinkFlags.push(a[7] as boolean); return { ok: true as const, text: OUTPUT, doneReason: "stop" }; }),
        callCloud: vi.fn(), probeTemplateOverhead: async () => 64,
        selectedOllamaModel: async (_url: string, id: string) => ({ tag: id, ctxTokens: 32_768, weightsGb: 1, minFreeGb: 3 }),
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED"), classifierInputPolicy: async () => null, secondReadPolicy: async () => null,
        ...passingAnswerCheck } as unknown as InferDeps;
    const prepare = async () => body(await prismInferHandler(ask(), deps));
    const execute = (packet: unknown) => executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
    /** The stored choice, written directly (the record any save produces). */
    const store = (coder: "auto" | "on" | "off") => storage.setSetting(KEY, JSON.stringify({ coder }));
    /** A save through the dashboard's HTTP route, as the page does, with a qualified Ollama classifier installed. */
    const saveThroughDashboard = async (coder: "auto" | "on" | "off") => {
        const { handleLocalCodingRoutes } = await import("../../src/dashboard/localCodingRouter.js");
        const server = createServer((req, res) => {
            void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
                omlxModels: async () => [] as never, ollamaModels: async () => [{ id: SHIPPED, loaded: false }] as never, availableMemory: () => 20 * 1024 ** 3,
                hostProfiles: async () => [], cloudStatus: async () => "unknown", inspect: async () => { throw new Error("offline"); },
            } as never).then(handled => { if (!handled) { res.writeHead(404); res.end(); } });
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        try {
            const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
            const revision = (await (await fetch(base + "/api/local-coding")).json() as { revisions: { thinking: string } }).revisions.thinking;
            const res = await fetch(base + "/api/local-coding/thinking-preferences", { method: "POST",
                headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ thinking: { coder }, revision }) });
            return res.status;
        } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    };
    return { storage, thinkFlags, prepare, execute, store, saveThroughDashboard, runInApprovedExecution };
}

describe("host-approved Ollama coder tasks and the saved thinking choice", () => {
    it("freezes Off at preparation; a later change to On does not apply to the prepared task", async () => {
        const f = await fixture();
        await f.store("off");
        const packet = await f.prepare();
        expect(packet.host_task.execution).toMatchObject({ local_backend: "ollama", local_model: CODER, think: false });
        await f.store("on");
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: `ollama-${CODER}`, used_cloud: false });
        expect(f.thinkFlags[0]).toBe(false);
    });
    it("freezes Auto too: a task prepared on Auto is not given a choice saved after preparation", async () => {
        const f = await fixture();
        const packet = await f.prepare();
        expect(packet.host_task.execution).not.toHaveProperty("think");
        await f.store("off");
        await f.execute(packet);
        expect(f.thinkFlags[0], "Auto in the test decision module thinks in code mode").toBe(true);
    });
    it("a packet prepared inside another approved task (a nested inference) still freezes the choice", async () => {
        const f = await fixture();
        await f.store("off");
        const packet = await f.runInApprovedExecution(() => f.prepare());
        expect(packet.host_task.execution).toMatchObject({ think: false });
        await f.execute(packet);
        expect(f.thinkFlags[0]).toBe(false);
    });
    it("a save through the dashboard between preparation and execution does not break the approval", async () => {
        const f = await fixture();
        await f.store("off");
        const packet = await f.prepare();
        expect(await f.saveThroughDashboard("on")).toBe(200);
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: `ollama-${CODER}`, used_cloud: false });
        expect(f.thinkFlags[0]).toBe(false);
    });
});
