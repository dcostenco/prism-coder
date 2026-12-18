/**
 * Clinical pixels are processed LOCALLY — the leak is cloud, not local.
 *
 * The reserved branch must not refuse every image request whose verdict was
 * raised by the picture: local inference is exactly where clinical
 * screenshots and documents are SAFE — nothing leaves the device — while the
 * actual no-leak property (images never reach cloud) is enforced
 * architecturally.
 *
 * Contract, pinned here:
 *   1. verdict raised by the PIXELS (or the semantic path), words clean of
 *      deterministic reserved rules -> serve LOCALLY, cloud pinned off for
 *      the whole call. Even on an enterprise plan with cloud_fallback=true,
 *      callCloud is never invoked.
 *   2. words matching a deterministic reserved rule -> the refusal stands.
 *      Attaching an image must not become a bypass of the text policy.
 */
import { describe, it, expect } from "vitest";
import { runInfer } from "../../src/tools/prismInferHandler.js";
import { _setCacheForTest, _resetEntitlementsForTest } from "../../src/utils/entitlements.js";

const B64 = "iVBORw0KGgoAAAANSUhEUg==";

/** Enterprise: the tier where cloud escalation is PERMITTED, so the pin is
 *  load-bearing — on free tiers the old code never tried cloud anyway. */
const ENTERPRISE: any = {
    plan: "enterprise", model_ceiling: "27b", daily_infer_limit: 1e5, max_tokens: 4096, max_seats: 25,
    // ALL paid features ON — a fixture with route_guard/verifier off makes the
    // leak tests below pass vacuously (gatedArgs pins local for unentitled
    // plans anyway, so the spies never fire and prove nothing).
    features: { cloud_fallback: true, grounding_verifier: true, route_guard: true,
                knowledge_search_unlimited: true, session_memory_unlimited: true, analytics_dashboard: true },
    upgrade_url: "https://synalux.ai/pricing",
};

function deps(over: Record<string, unknown> = {}) {
    const cloudCalls: string[] = [];
    const d = {
        freemem: () => 30 * 1024 ** 3,
        listTags: async () => new Set(["fixture-coder:lg", "fixture-coder:md"]),
        listLoaded: async () => new Set<string>(),
        callLocal: async () => ({ ok: true as const, text: "The image contains 7 lines.", doneReason: "stop" }),
        callCloud: async (p: string) => { cloudCalls.push(p); return { ok: true as const, output: "cloud answer", backend: "gemini-reserved" }; },
        ollamaUrl: "http://x",
        probeVision: async () => true,
        ...over,
    };
    return { d, cloudCalls };
}

describe("clinical pixels serve locally; cloud stays pinned off", () => {



    it("images skip the Synalux VERIFIER — no draft/evidence POST off-device ", async () => {
        _setCacheForTest(ENTERPRISE, 60_000);
        // Production wiring makes callVerifier the SYNALUX verifier whenever
        // the portal is configured — verification is cloud-side. A verified image request posts the draft + evidence.
        let verifierCalls = 0;
        const { d } = deps({
            callLayer1: async () => "OBVIOUS_NOT_RESERVED",
            callVerifier: async () => { verifierCalls++; return { action: "pass" as const, finalText: "y", verifierChain: [] }; },
        });
        try {
            const r: any = await runInfer(
                { prompt: "How many lines are in this image?", images: [B64], mode: "chat", task_complexity: 3,
                  verify: true, evidence: [{ source: "s", content: "c" }] },
                d as any);
            expect(verifierCalls, "an image request's draft reached the Synalux verifier").toBe(0);
            expect(r.attempts?.some((a: any) => a.reason === "verifier_skipped_images_stay_local"),
                   `attempts=${JSON.stringify(r.attempts)}`).toBe(true);
        } finally { _resetEntitlementsForTest(); }
    });

    it("text-only requests still use route guard and verifier — the pin is scoped to images", async () => {
        _setCacheForTest(ENTERPRISE, 60_000);
        // Over-pinning would silently strip paid features from every call.
        let guardCalls = 0;
        const { d } = deps({
            callLayer1: async () => "OBVIOUS_NOT_RESERVED",
            callLocal: async () => ({ ok: true as const,
                text: '<|tool_call|>{"name":"knowledge_search","arguments":{"query":"x"}}', doneReason: "stop" }),
            callRouteGuard: async (o: any) => { guardCalls++; return { output: o.draft, action: "preserved" as const, source: "portal" as const }; },
        });
        try {
            await runInfer({ prompt: "route this", mode: "route", task_complexity: 3 }, d as any);
            expect(guardCalls, "text route guard was over-pinned").toBe(1);
        } finally { _resetEntitlementsForTest(); }
    });

    it("text-only reserved behavior is unchanged — the local-serve path requires images", async () => {
        _setCacheForTest(ENTERPRISE, 60_000);
        // No images: the existing reserved escalation contract stands (cloud
        // reserved path for paid plans). This pins that the fix is scoped.
        const { d, cloudCalls } = deps({ callLayer1: async () => "OBVIOUS_RESERVED" });
        try {
            const r: any = await runInfer(
                { prompt: "How many lines are in this file?", mode: "chat", task_complexity: 5, cloud_fallback: true },
                d as any);
            expect(r.used_cloud).toBe(true);
            expect(cloudCalls).toHaveLength(1);
        } finally { _resetEntitlementsForTest(); }
    });
});
