/**
 * The routing second opinion runs prism_infer inside the routing operation, which joins the routing snapshot instead of loading its
 * own policies. So the router loads the mandatory inference policies before it takes that snapshot; otherwise, in a process that has
 * served no inference yet, the nested inference finds no safety gate, hands back, and the route ends at the host.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/config.js", async (importOriginal) => {
    const actual = await importOriginal() as Record<string, unknown>;
    return { ...actual, PRISM_TASK_ROUTER_CONFIDENCE_THRESHOLD: () => 0.99, PRISM_TASK_ROUTER_MAX_CLAW_COMPLEXITY: () => 10, PRISM_LOCAL_LLM_ENABLED: true };
});

const order = vi.hoisted(() => [] as string[]);
vi.mock("../../src/utils/inferencePolicy.js", async (importOriginal) => {
    const actual = await importOriginal() as Record<string, (...a: unknown[]) => unknown>;
    const traced = (name: string) => (...a: unknown[]) => { order.push(name); return actual[name](...a); };
    return { ...actual, startSafetyPolicyLoads: traced("startSafetyPolicyLoads"), settleSafetyPolicyDiskReads: traced("settleSafetyPolicyDiskReads"),
        loadMandatoryPolicies: traced("loadMandatoryPolicies") };
});
const mockInferText = vi.fn();
vi.mock("../../src/tools/prismInferHandler.js", () => ({ inferText: (...a: unknown[]) => { order.push("inferText"); return mockInferText(...a); } }));
vi.mock("../../src/utils/executionRoles.js", () => ({ readExecutionAssignments: vi.fn(async () => ({})), configuredHostProfiles: vi.fn(async () => []) }));
vi.mock("../../src/storage/configStorage.js", () => ({ getSetting: vi.fn(async () => "true") }));
vi.mock("../../src/storage/index.js", () => ({ getStorage: vi.fn(async () => ({})) }));
vi.mock("../../src/utils/keywordExtractor.js", () => ({ toKeywordArray: vi.fn(() => []) }));
vi.mock("../../src/tools/routerExperience.js", () => ({ getExperienceBias: vi.fn(async () => ({ bias: 0, sampleCount: 0, rationale: "" })) }));

import { sessionTaskRouteHandler } from "../../src/tools/taskRouterHandler.js";

beforeEach(() => { order.length = 0; vi.clearAllMocks(); mockInferText.mockResolvedValue("claw"); });

describe("routing second opinion: inference policies", () => {
    it("loads the mandatory inference policies before the second opinion runs, and the vote is applied", async () => {
        const out = JSON.parse((await sessionTaskRouteHandler({ task_description: "synthetic-local: rename the variable x in one function." })).content[0].text);
        const at = (n: string) => order.indexOf(n);
        expect(at("inferText")).toBeGreaterThan(-1);
        expect(at("startSafetyPolicyLoads")).toBeGreaterThan(-1);
        expect(at("startSafetyPolicyLoads")).toBeLessThan(at("settleSafetyPolicyDiskReads"));
        expect(at("settleSafetyPolicyDiskReads")).toBeLessThan(at("loadMandatoryPolicies"));
        expect(at("loadMandatoryPolicies")).toBeLessThan(at("inferText"));
        expect(out.target).toBe("claw");
        expect(out.rationale).toContain("LLM voted \"claw\"");
    });
});
