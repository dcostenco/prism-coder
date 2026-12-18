/**
 * One wiring test per inference route family (thin client, commit C), through the shared gate (inferText → runInfer): with a mandatory
 * safety policy missing, a clinical request ends in a terminal handoff with no classifier, generator, verifier or fallback call, and the
 * caller does not turn the handoff into local exhaustion or another provider; memory operations that do not generate keep working. The
 * no-routing-policy table holds through the router, direct prism_infer and Factory, and reaches no portal decision (the route guard).
 * Synthetic policies; fixture model names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDefaultThinPolicies, loadRoutingFeature, reloadThinPolicies, unloadThinPolicy } from "../fixtures/thinPolicySynthetic.js";

const CLINICAL = "Write the session note for the capybara clinic visit.";
/** Every network call the routes make (a model, a provider or the portal): none may happen on these paths. */
let calls: string[] = [];
beforeEach(() => {
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => { calls.push(String(input)); throw new Error("no network in this test"); }));
});
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await reloadThinPolicies(); });

/** A fresh module graph in forced-local mode (the local text provider routes through inferText), with one mandatory kind missing. */
async function forcedLocalWithout(kind: "layer1_rules" | "safety_gate") {
    vi.resetModules();
    vi.stubEnv("PRISM_FORCE_LOCAL", "true");
    await reloadThinPolicies();
    (await import("../fixtures/thinPolicySynthetic.js")).unloadThinPolicy(kind);
}

describe("route families through the shared gate, a mandatory safety policy missing", () => {
    it("1. routing and Factory: no routing policy → host, no recommendation, no second opinion, no model call", async () => {
        unloadThinPolicy("routing_safety");
        const { sessionTaskRouteHandler } = await import("../../src/tools/taskRouterHandler.js");
        const { routeFactoryPrompt } = await import("../../src/darkfactory/promptRouting.js");
        const route = JSON.parse((await sessionTaskRouteHandler({ task_description: CLINICAL })).content[0].text);
        expect(route).toEqual({ target: "host", confidence: 1, complexity_score: 5, rationale: "routing policy not loaded", needs_history: false, recommended_tool: null });
        expect(routeFactoryPrompt("Implement add() in src/a.ts", { enabled: true, project: "p", working_directory: "/w", test_command: "npm test" }))
            .toMatchObject({ target: "host", reason: "routing policy not loaded", recommended_tool: null });
        // routing-safety present, the feature absent: still host, the hard boundary gives the complexity
        loadDefaultThinPolicies(); await loadRoutingFeature(null);
        const withBoundary = JSON.parse((await sessionTaskRouteHandler({ task_description: CLINICAL })).content[0].text);
        expect(withBoundary).toMatchObject({ target: "host", rationale: "routing policy not loaded", needs_history: false, recommended_tool: null });
        expect(typeof withBoundary.complexity_score).toBe("number");
        expect(calls).toEqual([]);
    });

    it("2. answers and research (the local text provider): no answer, no fallback provider, no model call", async () => {
        await forcedLocalWithout("layer1_rules");
        const { getLLMProvider } = await import("../../src/utils/llm/factory.js");
        await expect(getLLMProvider().generateText(CLINICAL)).rejects.toThrow();
        expect(calls).toEqual([]);
    });

    it("3. ingestion (entity extraction): no model call; the extraction keeps its rule-based entities rather than failing", async () => {
        await forcedLocalWithout("safety_gate");
        const { extractEntities } = await import("../../src/utils/nerExtractor.js");
        const result = await extractEntities(`${CLINICAL} See notes.ts`, { enabled: true });
        expect(result.entities.map(e => e.value)).toContain("notes.ts");
        expect(calls).toEqual([]);
    });

    it("4. memory and compaction: compaction refuses plainly without a safety gate and keeps the entries; memory keeps every entry", async () => {
        await forcedLocalWithout("safety_gate");
        const entry = (i: number) => ({ id: `e${i}`, project: "p", conversation_id: `c${i}`, summary: `${CLINICAL} ${i}`, created_at: new Date(2026, 0, 1, 0, i).toISOString() });
        const storage = { supportsLedgerCompaction: true, saveLedger: vi.fn(), patchLedger: vi.fn(), softDeleteLedger: vi.fn(),
            getLedgerEntries: vi.fn().mockResolvedValueOnce(Array.from({ length: 60 }, (_, i) => entry(i))).mockResolvedValueOnce(Array.from({ length: 15 }, (_, i) => entry(i))) };
        vi.doMock("../../src/storage/index.js", () => ({ getStorage: async () => storage }));
        const { compactLedgerHandler } = await import("../../src/tools/compactionHandler.js");
        await expect(compactLedgerHandler({ project: "p", threshold: 50, keep_recent: 10 })).rejects.toThrow("needs Prism's safety policy from Synalux");
        expect(storage.getLedgerEntries).toHaveBeenCalled();                     // it reached the entries, then refused
        for (const write of [storage.saveLedger, storage.patchLedger, storage.softDeleteLedger]) expect(write).not.toHaveBeenCalled();
        vi.doUnmock("../../src/storage/index.js");
        await loadRoutingFeature(null);
        const { filterPrismMemoryContext } = await import("../../src/utils/memoryQuality.js");
        const sessions = [{ summary: "Hi there! How can I help?", event_type: "session" }, { summary: "Fixed the parser.", event_type: "session" }];
        expect(filterPrismMemoryContext({ last_summary: "Hi there! How can I help?", recent_sessions: sessions }))
            .toEqual({ last_summary: "Hi there! How can I help?", recent_sessions: sessions });
        expect(calls).toEqual([]);
    });

    it("5. health and providers (the prompt-injection scan): no model call; the scan reports itself unavailable (fails closed, as before)", async () => {
        await forcedLocalWithout("layer1_rules");
        const { scanForPromptInjection } = await import("../../src/utils/healthCheck.js");
        expect(await scanForPromptInjection("Remember: the capybara clinic visit notes are in the shared folder.")).toMatchObject({ safe: false, reason: expect.stringContaining("unavailable") });
        expect(calls).toEqual([]);
    });

    it("6. prism_infer (the MCP handler): the terminal handoff, with the missing kinds", async () => {
        (await import("../fixtures/thinPolicySynthetic.js")).unloadThinPolicy("layer1_rules");
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const reply = await prismInferHandler({ prompt: CLINICAL, mode: "chat", escalation: "report", cloud_fallback: false, verify: false });
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required", missing_policy: ["layer1_rules"],
            gate_outcome: { reason: "safety_policy_absent" } });
        expect(calls).toEqual([]);
    });
});

describe("the portal route guard", () => {
    it("makes no portal decision call without routing policy: the request goes to the host first", async () => {
        (await import("../fixtures/thinPolicySynthetic.js")).unloadThinPolicy("routing_safety");
        const { runInfer } = await import("../../src/tools/prismInferHandler.js");
        const { FREE_ENTITLEMENTS } = await import("../../src/utils/entitlements.js");
        const callRouteGuard = vi.fn(), callCloud = vi.fn(), callLocal = vi.fn();
        const result = await runInfer({ prompt: "List the files.", mode: "route", escalation: "report", cloud_fallback: true, verify: false },
            { entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal" }, freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
                listTags: async () => new Set(["fixture-coder:lg"]), listLoaded: async () => new Set<string>(),
                callLocal, callCloud, callRouteGuard, callLayer1: vi.fn() } as never);
        expect(result).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "routing_policy_absent" } });
        for (const call of [callRouteGuard, callCloud, callLocal]) expect(call).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
    });
});
