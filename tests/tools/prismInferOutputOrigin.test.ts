import { describe, expect, it, vi } from "vitest";
import {
    inferStructuredResult,
    runInfer,
    type InferDeps,
    type PrismInferArgs,
} from "../../src/tools/prismInferHandler.js";
import type { PrismEntitlements } from "../../src/utils/entitlements.js";

/**
 * output_origin's rules are documented once, on PrismInferResult.output_origin (src/tools/prismInferHandler.ts). Each
 * case below drives runInfer down one path and checks the label it gets. One case also shows why `attempts` cannot
 * stand in for the field: the output-safety check replaces a single-turn answer without recording an attempt.
 */

const GB = 1024 ** 3;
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

const CODE_PROMPT = "Implement class TrieNode with a valid Python constructor. Return only the implementation source code.";
const GOOD_DRAFT = "class TrieNode:\n    def __init__(self):\n        self.children = {}";

function args(extra: Partial<PrismInferArgs> = {}): PrismInferArgs {
    return { prompt: CODE_PROMPT, mode: "code", model_ceiling: "9b", escalation: "report", cloud_fallback: false, ...extra };
}

function deps(overrides: Partial<InferDeps> = {}): InferDeps {
    return {
        freemem: () => 16 * GB,
        listTags: async () => new Set(["fixture-coder:lg"]),
        listLoaded: async () => new Set<string>(),
        callLocal: vi.fn(async () => ({ ok: true as const, text: GOOD_DRAFT })),
        callCloud: vi.fn(async () => ({ ok: true, output: GOOD_DRAFT, backend: "gemini-3.6-flash" })),
        ollamaUrl: "http://127.0.0.1:11434",
        entitlements: ENTITLEMENTS,
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED" as const),
        ...overrides,
    };
}

describe("prism_infer output_origin", () => {
    it("code, a local answer that passes the gate: model, also in the structured result", async () => {
        const result = await runInfer(args(), deps());
        expect(result.output).toBe(GOOD_DRAFT);
        expect(result.output_origin).toBe("model");
        expect(inferStructuredResult(result).output_origin).toBe("model");
    });

    it("chat, an answer with a thinking block: model; an answer that is only thinking: no origin", async () => {
        const thought = vi.fn(async () => ({ ok: true as const, text: "<think>considering</think>Hello there." }));
        const answered = await runInfer(args({ prompt: "Say hello.", mode: "chat" }), deps({ callLocal: thought }));
        expect(answered.output).toBe("Hello there.");
        expect(answered.output_origin).toBe("model");
        const onlyThinking = vi.fn(async () => ({ ok: true as const, text: "<think>considering</think>" }));
        const empty = await runInfer(args({ prompt: "Say hello.", mode: "chat" }), deps({ callLocal: onlyThinking }));
        expect(empty.output).toBe("");
        expect("output_origin" in empty).toBe(false);
        expect("output_origin" in inferStructuredResult(empty)).toBe(false);
    });

    it("chat with verify, the verifier returns other text: replaced; it returns the draft: model", async () => {
        const callLocal = vi.fn(async () => ({ ok: true as const, text: "Paris is the capital of France." }));
        const verifyArgs = args({ prompt: "What is the capital of France?", mode: "chat", verify: true,
            evidence: [{ source: "atlas.txt", content: "Paris is the capital of France." }] });
        const replacing = vi.fn(async () => ({ action: "refuse", finalText: "I cannot confirm that from the evidence.", claims: [], verifierChain: [] }));
        const replaced = await runInfer(verifyArgs, deps({ callLocal, callVerifier: replacing }));
        expect(replacing).toHaveBeenCalled();
        expect(replaced.output).toBe("I cannot confirm that from the evidence.");
        expect(replaced.output_origin).toBe("replaced");
        const keeping = vi.fn(async ({ draft }: { draft: string }) => ({ action: "accept", finalText: draft, claims: [], verifierChain: [] }));
        const kept = await runInfer(verifyArgs, deps({ callLocal, callVerifier: keeping }));
        expect(keeping).toHaveBeenCalled();
        expect(kept.output).toBe("Paris is the capital of France.");
        expect(kept.output_origin).toBe("model");
    });

    it("chat, a reserved prompt refused: no origin", async () => {
        const result = await runInfer(args({ mode: "chat", prompt: "hello there" }), deps({
            callLayer1: vi.fn(async () => "OBVIOUS_RESERVED" as const),
            callLocal: vi.fn(),
        }));
        expect(result.output).toBe("");
        expect(result.output_origin).toBeUndefined();
        expect("output_origin" in inferStructuredResult(result)).toBe(false);
    });
});
