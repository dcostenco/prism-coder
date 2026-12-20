/**
 * The two think=false retries on Ollama, and what they record.
 *
 * A reasoning-only answer (think_only) is retried once with think=false; a
 * truncated answer (hard_truncation) is retried once with think=false. Each
 * retry is an attempt the caller can see, and a request that already ran with
 * think=false is never sent again with think=false: there is no reasoning
 * left to cut, so it would be the same request.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { runInfer, type InferDeps } from "../../src/tools/prismInferHandler.js";
import { passingAnswerCheck } from "../fixtures/answerCheckPolicy.js";
import { _setCacheForTest, _resetEntitlementsForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";

const GB = 1024 ** 3;

const ent: PrismEntitlements = {
    plan: "plan-synthetic-a",
    model_ceiling: "27b",
    daily_infer_limit: 100_000,
    max_tokens: 4096,
    max_seats: 3,
    features: {
        cloud_fallback: false,
        grounding_verifier: false,
        knowledge_search_unlimited: true,
        session_memory_unlimited: true,
        analytics_dashboard: true,
    },
    upgrade_url: "https://synalux.ai/pricing",
};

beforeEach(() => _setCacheForTest(ent, 60_000));
afterAll(() => _resetEntitlementsForTest());

type Reply = { ok: true; text: string; doneReason: string } | { ok: false; reason: string };
const THINK_ONLY: Reply = { ok: false, reason: "think_only" };
const TRUNCATED: Reply = { ok: true, text: "The answer starts here and is cut", doneReason: "length" };
const COMPLETE: Reply = { ok: true, text: "A complete answer without thinking.", doneReason: "stop" };

/** One Ollama tier whose replies depend on the think flag the call carried (callLocal's 8th argument). */
function deps(onThink: Reply, offThink: Reply[]) {
    const thinkFlags: boolean[] = [];
    let off = 0;
    const callLocal = vi.fn(async (...a: unknown[]) => {
        const think = a[7] as boolean;
        thinkFlags.push(think);
        return think ? onThink : offThink[Math.min(off++, offThink.length - 1)];
    });
    const d: InferDeps = {
        freemem: () => 30 * GB,
        listTags: async () => new Set(["fixture-coder:lg"]),
        listLoaded: async () => new Set<string>(),
        callLocal,
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        ollamaUrl: "http://localhost:11434",
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED" as const),
        probeNumCtx: async () => null,
        ...passingAnswerCheck,
    };
    return { d, thinkFlags };
}

const reasons = (r: { attempts?: Array<{ reason: string }> }) => (r.attempts ?? []).map(a => a.reason);

describe("think=false retries on Ollama", () => {
    it("a think-only answer is retried once with think=false and recorded as think_only_retry", async () => {
        const { d, thinkFlags } = deps(THINK_ONLY, [COMPLETE]);
        const r = await runInfer({ prompt: "Explain the retry.", mode: "chat", think: true }, d);
        expect(thinkFlags).toEqual([true, false]);
        expect(r.output).toBe(COMPLETE.ok && COMPLETE.text);
        expect(reasons(r)).toContain("think_only_retry");
    });

    it("a think-only retry that is truncated is not sent a third time with think=false", async () => {
        const { d, thinkFlags } = deps(THINK_ONLY, [TRUNCATED, COMPLETE]);
        const r = await runInfer({ prompt: "Explain the retry.", mode: "chat", think: true }, d);
        expect(thinkFlags, "the third call repeats the think=false request").toEqual([true, false]);
        expect(reasons(r)).toContain("think_only_retry");
        expect(reasons(r)).not.toContain("hard_truncation_retry");
    });

    it("a truncated thinking answer still gets its one think=false retry", async () => {
        const { d, thinkFlags } = deps(TRUNCATED, [COMPLETE]);
        const r = await runInfer({ prompt: "Explain the retry.", mode: "chat", think: true }, d);
        expect(thinkFlags).toEqual([true, false]);
        expect(r.output).toBe(COMPLETE.ok && COMPLETE.text);
        expect(reasons(r)).toContain("hard_truncation_retry");
        expect(reasons(r)).not.toContain("think_only_retry");
    });

    it("a request made with think=false gets neither retry", async () => {
        const { d, thinkFlags } = deps(COMPLETE, [TRUNCATED]);
        const r = await runInfer({ prompt: "Explain the retry.", mode: "chat", think: false }, d);
        expect(thinkFlags).toEqual([false]);
        expect(reasons(r)).not.toContain("think_only_retry");
        expect(reasons(r)).not.toContain("hard_truncation_retry");
    });
});
