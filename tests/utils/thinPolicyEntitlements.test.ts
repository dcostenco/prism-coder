/**
 * Thin client, commit A: entitlements decide whether the warm routing-feature policy is kept. Every REAL entitlement answer is applied
 * (a downgrade or denial drops the feature); a transient failure (network error, 5xx, 429), which returns the last-known answer, is not
 * one, so the last-known policy stays.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { PORTAL, mockGetSynaluxJwt, mockApply } = vi.hoisted(() => ({
    PORTAL: "https://portal.test",
    mockGetSynaluxJwt: vi.fn<() => Promise<string | null>>(),
    mockApply: vi.fn(),
}));
vi.mock("../../src/config.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/config.js")>();
    return { ...actual, PRISM_SYNALUX_BASE_URL: PORTAL, SYNALUX_CONFIGURED: true };
});
vi.mock("../../src/utils/synaluxJwt.js", () => ({ getSynaluxJwt: mockGetSynaluxJwt, invalidateSynaluxJwt: vi.fn() }));
vi.mock("../../src/utils/inferencePolicy.js", () => ({ applyEntitlementsToPolicies: mockApply }));

import { getEntitlements, _resetEntitlementsForTest } from "../../src/utils/entitlements.js";

const answer = (multiTurn: boolean) => ({
    plan: "standard", model_ceiling: "9b", daily_infer_limit: 200, max_tokens: 1024, max_seats: 1,
    features: {}, upgrade_url: "https://synalux.ai/pricing", multi_turn: { enabled: multiTurn, max_turns: 12, max_chars: 64000 },
});

describe("entitlements → feature policy", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        _resetEntitlementsForTest();
        mockGetSynaluxJwt.mockResolvedValue("jwt");
    });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    it("applies every real answer, and not a transient failure's last-known answer", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(answer(true)), { status: 200 })));
        await getEntitlements();
        expect(mockApply).toHaveBeenCalledTimes(1);
        expect(mockApply.mock.calls[0][0].multi_turn.enabled).toBe(true);

        vi.advanceTimersByTime(6 * 60 * 1000);                                  // the 5-minute cache has expired
        for (const status of [503, 429]) {
            vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
            const ent = await getEntitlements();
            expect(ent.multi_turn?.enabled).toBe(true);                         // last-known answer
        }
        vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
        await getEntitlements();
        expect(mockApply).toHaveBeenCalledTimes(1);                             // no transient failure was applied

        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(answer(false)), { status: 200 })));
        await getEntitlements();
        expect(mockApply).toHaveBeenCalledTimes(2);                             // the downgrade is applied
        expect(mockApply.mock.calls[1][0].multi_turn.enabled).toBe(false);
    });
});
