import { describe, expect, it, vi } from "vitest";
import {
    runInfer,
    type InferDeps,
    type PrismInferArgs,
} from "../../src/tools/prismInferHandler.js";
import type { PrismEntitlements } from "../../src/utils/entitlements.js";


const GB = 1024 ** 3;
const INSTALLED = new Set(["fixture-coder:lg"]);
const ENTITLEMENTS: PrismEntitlements = {
    plan: "enterprise",
    model_ceiling: "27b",
    daily_infer_limit: 100_000,
    max_tokens: 4_096,
    max_seats: 25,
    features: {
        cloud_fallback: true,
        grounding_verifier: true,
        knowledge_search_unlimited: true,
        session_memory_unlimited: true,
        analytics_dashboard: true,
    },
    upgrade_url: "https://synalux.ai/pricing",
};

const PROMPT =
    "Implement class TrieNode with a valid Python constructor. " +
    "Return only the implementation source code.";
const BAD_DRAFT =
    "class TrieNode:\n" +
    "    def __init__():\n" +
    "        self.children = {}";
const GOOD_DRAFT =
    "class TrieNode:\n" +
    "    def __init__(self):\n" +
    "        self.children = {}";

function args(extra: Partial<PrismInferArgs> = {}): PrismInferArgs {
    return {
        prompt: PROMPT,
        mode: "code",
        model_ceiling: "9b",
        escalation: "report",
        ...extra,
    };
}

function deps(overrides: Partial<InferDeps> = {}): InferDeps {
    return {
        freemem: () => 16 * GB,
        listTags: async () => INSTALLED,
        listLoaded: async () => new Set<string>(),
        callLocal: vi.fn(async () => ({ ok: true as const, text: GOOD_DRAFT })),
        callCloud: vi.fn(async () => ({
            ok: true,
            output: GOOD_DRAFT,
            backend: "gemini-3.6-flash",
        })),
        ollamaUrl: "http://127.0.0.1:11434",
        entitlements: ENTITLEMENTS,
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED" as const),
        ...overrides,
    };
}

describe("prism_infer coding quality gate", () => {

    it("does not apply implementation checks to route mode", async () => {
        const callLocal = vi.fn(async () => ({ ok: true as const, text: BAD_DRAFT }));
        const result = await runInfer(
            args({ mode: "route", max_tokens: 32 }),
            deps({ callLocal }),
        );

        expect(callLocal).toHaveBeenCalledOnce();
        expect(result.quality_gate_failed).toBeUndefined();
    });
});
