import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { _setCacheForTest, _resetEntitlementsForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";

/**
 * The ctx gate must believe the MODEL, not the table — but only when the model
 * actually says something.
 *
 * MODEL_TIERS().ctxTokens mirrors each Modelfile's num_ctx, and a mirror goes
 * stale: a republished tag leaves the table declaring a different window than
 * the one Ollama grants. A tier would then refuse work it could do, or be sent
 * a prompt it would cut short.
 *
 * The fix reads num_ctx live. The asymmetry is the point and is what these tests
 * pin: a pinned value is trusted in BOTH directions, and an absent one falls
 * back to the table rather than to the architecture maximum. Absent means "this
 * tag's packaging is broken" — which is exactly when guessing high would
 * silently cut a prompt short, the failure the ctx gate exists to prevent.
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

beforeEach(() => _setCacheForTest(ENT, 60_000));
afterAll(() => _resetEntitlementsForTest());

/** Far above the synthetic table's largest window (65_536 tokens), far below a pinned 262_144. */
const HUGE_PROMPT = "x".repeat(300_000);
/** Fits the synthetic 2b row (16_384), not a live 2_048. */
const SMALL_PROMPT = "x".repeat(12_000);

function makeDeps(
    served: string[],
    liveCtx: (model: string) => number | null,
    installed: string[],
): InferDeps {
    return {
        freemem: () => 30 * GB,
        listTags: async () => new Set(installed),
        listLoaded: async () => new Set<string>(),
        callLocal: async (_u, model) => {
            served.push(model);
            return { ok: true as const, text: "a sufficiently long answer", doneReason: "stop" };
        },
        callCloud: async () => ({ ok: false as const, reason: "no_cloud" }),
        ollamaUrl: "http://localhost:11434",
        callLayer1: async () => "OBVIOUS_NOT_RESERVED",
        probeNumCtx: async (_u, model) => liveCtx(model),
    };
}

const args = (prompt = HUGE_PROMPT): PrismInferArgs => ({ prompt, mode: "code", escalation: "report" });

describe("the ctx gate prefers the live num_ctx over the table", () => {
    it("a tier whose Modelfile PINS a larger ctx than the table is used for a prompt the table would refuse", async () => {
        const served: string[] = [];
        await runInfer(args(), makeDeps(served, () => 262_144, ["fixture-coder:lg", "fixture-coder:md"]));

        expect(served[0], "the tier was skipped despite reporting a larger window").toBe("fixture-coder:lg");
    });

    it("a tier reporting NOTHING keeps the table's conservative value and is skipped", async () => {
        const served: string[] = [];
        const err = await runInfer(args(), makeDeps(served, () => null, ["fixture-coder:lg", "fixture-coder:md"])).then(() => null, e => e as Error);

        expect(served, "an unpinned tier was trusted with an oversize prompt").toEqual([]);
        expect(err?.message).toContain('{"tier":"fixture-coder:lg","reason":"ctx_insufficient"}');
    });

    it("a live value SMALLER than the table also wins — the model is authoritative both ways", async () => {
        const served: string[] = [];
        const r = await runInfer(
            args(SMALL_PROMPT),
            makeDeps(served, (m) => (m.includes(":md") ? 2_048 : null), ["fixture-coder:md", "fixture-coder:sm"]),
        );

        expect(served[0], "trusted the table over a smaller pinned value: the prompt would be cut short").toBe("fixture-coder:sm");
        expect(
            r.attempts.some(a => a.tier.includes(":md") && a.reason === "ctx_insufficient:live_2048"),
            "the reason should name the live value, so a stale table is visible in the trace",
        ).toBe(true);
    });

    it("a probe that throws is treated as absent, not as permission", async () => {
        const served: string[] = [];
        const err = await runInfer(
            args(),
            {
                ...makeDeps(served, () => null, ["fixture-coder:lg", "fixture-coder:md"]),
                probeNumCtx: async () => { throw new Error("ollama unreachable"); },
            },
        ).then(() => null, e => e as Error);

        expect(served, "a failed probe must not unlock a tier the table refuses").toEqual([]);
        expect(err?.message).toContain('{"tier":"fixture-coder:lg","reason":"ctx_insufficient"}');
    });
});
