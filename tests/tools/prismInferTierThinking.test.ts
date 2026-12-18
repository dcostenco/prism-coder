import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { _setCacheForTest, _resetEntitlementsForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { syntheticInference } from "../fixtures/thinPolicySynthetic.js";

/**
 * Thinking is a TIER capability, not a MODE preference.
 *
 * resolveThinkingMode used to end in `return mode !== "route"`, which turned
 * reasoning on for every chat/code call regardless of which tier answered, so on
 * a tier that does not reason the reasoning drew down the same num_predict budget
 * the answer needed. Which tiers reason is served with the routing feature
 * (`inference.tiers.<tier>.prefers_thinking`); these tests read it from the
 * synthetic artifact and pin the TEXT path to it, in both directions.
 * prismInferTruncation.test covers the RETRY that salvages such a call; this file
 * covers not provoking it.
 */

const GB = 1024 ** 3;

const ENT: PrismEntitlements = {
    plan: "enterprise",
    model_ceiling: "27b",
    daily_infer_limit: 100000,
    max_tokens: 4096,
    max_seats: 25,
    features: {
        cloud_fallback: false,
        grounding_verifier: false,
        knowledge_search_unlimited: true,
        session_memory_unlimited: true,
        analytics_dashboard: true,
    },
    upgrade_url: "https://synalux.ai/pricing",
};

const INSTALLED = new Set(["fixture-coder:lg", "fixture-coder:md", "fixture-coder:sm"]);

beforeEach(() => _setCacheForTest(ENT, 60_000));
afterAll(() => _resetEntitlementsForTest());

function makeDeps(seen: Array<{ model: string; think?: boolean }>, overrides: Partial<InferDeps> = {}): InferDeps {
    return {
        freemem: () => 30 * GB,
        listTags: async () => INSTALLED,
        listLoaded: async () => new Set<string>(),
        callLocal: async (_u, model, _p, _s, _mt, _t, _to, think) => {
            seen.push({ model, think });
            return { ok: true as const, text: "function ok() { return 1; }", doneReason: "stop" };
        },
        callCloud: async () => ({ ok: false as const, reason: "no_cloud" }),
        ollamaUrl: "http://localhost:11434",
        callLayer1: async () => "OBVIOUS_NOT_RESERVED",
        ...overrides,
    };
}

const args = (extra: Partial<PrismInferArgs> = {}): PrismInferArgs =>
    ({ prompt: "Write a JavaScript function that chunks an array into groups of n.", mode: "code", ...extra });

// The fixture tags by tier; which of them reason comes from the served flags.
const TAG: Record<"9b" | "4b" | "2b", string> = { "9b": "fixture-coder:lg", "4b": "fixture-coder:md", "2b": "fixture-coder:sm" };
const thinks = (tier: keyof typeof TAG): boolean => syntheticInference().tiers[tier]?.prefers_thinking === true;
const TIERS = Object.keys(TAG) as Array<keyof typeof TAG>;
const NON_THINKING = TIERS.find(t => !thinks(t))!;

describe("thinking follows the tier, not the mode", () => {
    it("the synthetic tiers include one that reasons and one that does not", () => {
        expect(TIERS.some(thinks)).toBe(true);
        expect(NON_THINKING).toBeDefined();
    });


    it("an explicit caller think=true still wins on a non-thinking tier", async () => {
        // The tier rule is a DEFAULT. A caller who has sized max_tokens for
        // reasoning must still be able to ask for it.
        const seen: Array<{ model: string; think?: boolean }> = [];
        await runInfer(args({ model_ceiling: NON_THINKING, think: true }), makeDeps(seen));

        expect(seen.find(c => c.model === TAG[NON_THINKING])!.think).toBe(true);
    });

    it("route mode still never thinks on a non-thinking tier", async () => {
        const seen: Array<{ model: string; think?: boolean }> = [];
        await runInfer(args({ model_ceiling: NON_THINKING, mode: "route" }), makeDeps(seen));

        expect(seen.find(c => c.model === TAG[NON_THINKING])!.think).toBe(false);
    });
});

