/**
 * The software exemption is off in this release: layer1-rules serves screen.software_check, but the
 * dispatcher never uses it, so every request outside a coding session gets its classifier read: here, a request that satisfies the
 * synthetic software check.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _resetLayer1HistoryCacheForTest, runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1 } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { activePolicySnapshot } from "../../src/utils/inferencePolicy.js";

function rig() {
    const classifierReads = vi.fn();
    const fetchImpl = (async (input: unknown) => {
        if (String(input).endsWith("/api/show")) return new Response(JSON.stringify({ system: "" }), { status: 200 });
        classifierReads();
        return new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }), { status: 200 });
    }) as typeof fetch;
    const deps = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]), listLoaded: async () => new Set<string>(),
        callLocal: vi.fn(async () => ({ ok: true as const, text: "def plot(ts):\n    pass\n", doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        callLayer1: (text: string, url: string, model: string, _f: unknown, images?: string[], opts?: object) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    return { deps, classifierReads };
}
const ask = (prompt: string): PrismInferArgs => ({ prompt, mode: "code", escalation: "report", cloud_fallback: false, verify: false });
const classified = async (prompt: string) => { const r = rig(); await runInfer(ask(prompt), r.deps); return r.classifierReads.mock.calls.length; };

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });

describe("the software exemption is off: the classifier reads every request outside a coding session", () => {
    it("the served layer1-rules carries the software check (served, disabled in the client)", () => {
        expect((activePolicySnapshot().layer1_rules as { screen?: { software_check?: unknown } } | null)?.screen?.software_check).toBeTruthy();
    });

    it("a request the served software check would exempt is still classified", async () => {
        expect(await classified("```\nsynthetic synthetic code\n```\nRefactor this synthetic helper.")).toBeGreaterThan(0);
    });
});
