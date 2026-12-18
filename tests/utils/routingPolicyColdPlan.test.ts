/**
 * A process that has not read the plan yet (a fresh CLI host-task run, a server's first call) reads it before deciding whether to load
 * the routing feature: an entitled account is not handed to the host for want of a cached plan (thin client, found by the private
 * differential's compiled host-task run).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const plan = vi.hoisted(() => ({ cached: null as unknown, fetched: null as unknown, fetches: 0 }));
const feature = vi.hoisted(() => ({ loads: 0, onDisk: null as unknown, planLoads: 0, inMemory: null as unknown, portal: false }));
vi.mock("../../src/utils/entitlements.js", async (original) => ({
    ...(await original<typeof import("../../src/utils/entitlements.js")>()),
    peekEntitlements: () => plan.cached,
    portalConfigured: () => feature.portal,
    getEntitlements: async () => { plan.fetches++; return plan.fetched; },
}));
vi.mock("../../src/utils/inferencePolicy.js", async (original) => {
    const actual = await original<typeof import("../../src/utils/inferencePolicy.js")>();
    return {
        ...actual,
        activePolicyScoped: () => false,
        capturePolicySnapshot: () => ({ ...actual.capturePolicySnapshot(), routing_feature: feature.inMemory }),
        getThinSafetyPolicy: async () => null,
        getRoutingFeaturePolicy: async (o?: { cacheOnly?: boolean }) => { if (o?.cacheOnly) return feature.onDisk; feature.loads++; return null; },   // a network load counts
        loadPlanPolicies: async () => { feature.planLoads++; },
    };
});
import { loadRoutingPolicies } from "../../src/utils/routingPolicy.js";

const entitled = { multi_turn: { enabled: true, max_turns: 12, max_chars: 64_000 }, permissions: { routing_feature: true, plan_policies: true } };
beforeEach(() => { plan.cached = null; plan.fetched = null; plan.fetches = 0; feature.loads = 0; feature.onDisk = null; feature.planLoads = 0; feature.inMemory = null; feature.portal = false; });

describe("the routing feature with no cached plan", () => {
    it("reads the plan first and loads the feature for an entitled account", async () => {
        plan.fetched = entitled;
        await loadRoutingPolicies();
        expect(plan.fetches).toBe(1);
        expect(feature.loads).toBe(1);
    });
    it("does not load it for an account without it, nor when the plan cannot be read", async () => {
        plan.fetched = { multi_turn: { enabled: false } };
        await loadRoutingPolicies();
        plan.fetched = null;
        await loadRoutingPolicies();
        expect(feature.loads).toBe(0);
    });
    it("with the feature on disk after a restart, still reads the plan and loads the plan policies", async () => {
        feature.onDisk = { synthetic: "held" };
        plan.fetched = entitled;
        await loadRoutingPolicies();
        expect(plan.fetches).toBe(1);
        expect(feature.planLoads).toBe(1);
        expect(feature.loads).toBe(0);                                                            // the held copy is not fetched again
    });
    it("held in memory with no plan read yet: asks for the plan only when a portal is configured", async () => {
        feature.inMemory = { synthetic: "held" };
        plan.fetched = entitled;
        await loadRoutingPolicies();                                                              // no portal: nothing to ask
        expect(plan.fetches).toBe(0);
        feature.portal = true;                                                                    // back online with an account
        await loadRoutingPolicies();
        expect(plan.fetches).toBe(1);
        expect(feature.planLoads).toBe(1);
    });
    it("uses a cached plan without reading it again", async () => {
        plan.cached = entitled;
        await loadRoutingPolicies();
        expect(plan.fetches).toBe(0);
        expect(feature.loads).toBe(1);
    });
});
