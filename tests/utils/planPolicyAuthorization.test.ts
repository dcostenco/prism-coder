/**
 * The plan policies (routing feature, second read, answer check, classifier input) stay authorised only while the plan includes them.
 * Review of the 20.23.0 candidate: with the routing feature held, an expired plan cache was never read again, so a downgrade went unseen;
 * and a 403 from the portal for one plan policy left the others held.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/config.js", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    get SYNALUX_CONFIGURED() { return true; },
    PRISM_SYNALUX_BASE_URL: "https://portal.test",
}));
vi.mock("../../src/utils/synaluxJwt.js", () => ({ getSynaluxJwt: vi.fn(async () => "test-jwt") }));

import { FREE_ENTITLEMENTS, _resetEntitlementsForTest, _setCacheForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { _resetSecondReadPolicyForTest, _routingFeatureLoadForTest, getSecondReadPolicy } from "../../src/utils/inferencePolicy.js";
import { loadRoutingPolicies } from "../../src/utils/routingPolicy.js";
import { loadRoutingFeature } from "../fixtures/thinPolicySynthetic.js";

const PAID: PrismEntitlements = { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", permissions: { routing_feature: true, plan_policies: true }, multi_turn: { enabled: true, max_turns: 12, max_chars: 32_000 } };
const FREE_BODY = { ...FREE_ENTITLEMENTS, plan: "free", multi_turn: { enabled: false, max_turns: 0, max_chars: 0 } };
const PAID_BODY = { ...PAID };
const featureHeld = () => (_routingFeatureLoadForTest() as { peek(): unknown }).peek() !== null;

/** The portal: the entitlements endpoint answers `plan`; any policy hash answers `policyStatus`. Records the paths asked for. */
function portal(plan: unknown, policyStatus = 404) {
    const asked: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        asked.push(path);
        if (path.endsWith("/entitlements")) return new Response(JSON.stringify(plan), { status: 200 });
        return new Response("{}", { status: policyStatus });
    });
    return { asked, spy };
}

beforeEach(async () => { _resetEntitlementsForTest(); _resetSecondReadPolicyForTest(); expect(await loadRoutingFeature()).toBe(true); });
afterEach(() => { vi.restoreAllMocks(); });

describe("a held routing feature is re-authorised once the plan cache has expired", () => {
    it("drops the feature when the refreshed plan no longer includes it", async () => {
        _setCacheForTest(PAID, -1);   // read earlier, now expired
        const { asked } = portal(FREE_BODY);
        await loadRoutingPolicies();
        expect(asked.some(p => p.endsWith("/entitlements"))).toBe(true);
        expect(featureHeld()).toBe(false);
    });
    it("keeps the feature when the refreshed plan still includes it", async () => {
        _setCacheForTest(PAID, -1);
        const { asked } = portal(PAID_BODY);
        await loadRoutingPolicies();
        expect(asked.some(p => p.endsWith("/entitlements"))).toBe(true);
        expect(featureHeld()).toBe(true);
    });
    it("with none read yet (the feature came from disk while offline), asks for the plan once the portal is configured", async () => {
        const { asked } = portal(FREE_BODY);
        await loadRoutingPolicies();
        expect(asked.filter(p => p.endsWith("/entitlements"))).toHaveLength(1);
        expect(featureHeld()).toBe(false);                    // no longer permitted: dropped before this operation's snapshot
    });
});

describe("a 403 for one plan policy drops all of them", () => {
    it("the routing feature goes when the portal refuses the second-read policy", async () => {
        portal(PAID_BODY, 403);
        expect(await getSecondReadPolicy()).toBeNull();
        expect(featureHeld()).toBe(false);
    });
    it("another failure (404, 500) leaves the held policies alone", async () => {
        for (const status of [404, 500]) {
            vi.restoreAllMocks();
            _resetSecondReadPolicyForTest();
            expect(await loadRoutingFeature()).toBe(true);
            const { asked } = portal(PAID_BODY, status);
            expect(await getSecondReadPolicy()).toBeNull();
            expect(asked.length, `${status}: the policy was asked for`).toBeGreaterThan(0);
            expect(featureHeld(), String(status)).toBe(true);
        }
    });
});
