import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { runInfer, ReservedRefusalError, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { reservedCategory } from "../../src/utils/layer1.js";
import { _setCacheForTest, _resetEntitlementsForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";

/**
 * A refusal has to tell the caller what to do next.
 *
 * A refusal such as
 *
 *   backend=refused gate=refused:layer1_reserved
 *   attempts=[{"tier":"layer1","reason":"layer1_obvious_reserved"}]
 *
 * that says only "Layer 1 verdict=OBVIOUS_RESERVED, reserved content refused"
 * leaves out three things a caller needs: which rule fired, whether it was
 * clinical or operational, and that escalation exists at all.
 *
 * The gap matters most in the configuration that produces it. allowCloud is
 * `args.cloud_fallback === true && ent.features.cloud_fallback`, and hosts
 * following the local-first instruction pass cloud_fallback: false. Reserved
 * content is never answered locally, so that pairing can only ever refuse — the
 * absence of a synalux entry in the attempts trace above is the proof that cloud
 * was never even tried. Correct, but a dead end unless the refusal says so.
 */

const GB = 1024 ** 3;

const ENT: PrismEntitlements = {
    plan: "enterprise",
    model_ceiling: "27b",
    daily_infer_limit: 100000,
    max_tokens: 4096,
    max_seats: 25,
    features: {
        cloud_fallback: true,
        grounding_verifier: false,
        knowledge_search_unlimited: true,
        session_memory_unlimited: true,
        analytics_dashboard: true,
    },
    upgrade_url: "https://synalux.ai/pricing",
};

beforeEach(() => _setCacheForTest(ENT, 60_000));
afterAll(() => _resetEntitlementsForTest());

function deps(overrides: Partial<InferDeps> = {}): InferDeps {
    return {
        freemem: () => 30 * GB,
        listTags: async () => new Set(["fixture-coder:lg", "fixture-coder:md"]),
        listLoaded: async () => new Set<string>(),
        callLocal: async () => ({ ok: true as const, text: "local answer", doneReason: "stop" }),
        callCloud: async () => ({ ok: false as const, reason: "no_cloud" }),
        ollamaUrl: "http://localhost:11434",
        callLayer1: async () => "OBVIOUS_RESERVED",
        ...overrides,
    };
}

/** Matches a synthetic deterministic rule ("quokka hold"), so the refusal carries a category. */
const RESERVED_PROMPT = "draft the quokka hold procedure";

const args = (extra: Partial<PrismInferArgs> = {}): PrismInferArgs =>
    ({ prompt: RESERVED_PROMPT, mode: "chat", cloud_fallback: false, ...extra });

describe("a reserved refusal names the category and the way forward", () => {



    it("reports no category when only the semantic classifier objected", async () => {
        // A prompt the deterministic floor lets through, refused by the model.
        // Inventing a category there would misattribute the refusal.
        const err = await runInfer(
            args({ prompt: "summarise the attached quarterly figures" }),
            deps(),
        ).catch(e => e);

        expect((err as ReservedRefusalError).category).toBeNull();
        expect(err.message).toContain("semantic classifier");
    });

    it("returns null for prompts no reserved rule matches", () => {
        expect(reservedCategory("rename this variable and update its callers")).toBeNull();
    });
});
