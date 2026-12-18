/**
 * A text-only second read never clears a request that carries an image. The second read does not see the
 * image, so its "not reserved" cannot clear what the image-bearing read left uncertain: a selected Ollama image model is refused, never
 * served. Held by the client itself, whatever the served gate allows (here the gate is made to allow a second read on an image).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { passingAnswerCheck } from "../fixtures/answerCheckPolicy.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { ensureSyntheticDecisions } from "../fixtures/syntheticDecisionModule.js";
import * as synthetic from "../fixtures/decisionModule.synthetic.mjs";
import { thinSlots } from "../../src/utils/thinPolicy.js";
import { _setImportedDecisionModuleForTest, type DecisionModule } from "../../src/utils/decisionModule.js";

const IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=";
afterEach(() => { ensureSyntheticDecisions(); vi.restoreAllMocks(); });

function deps() {
    // The image-bearing read hedges; any read without the image says "not reserved".
    const callLayer1 = vi.fn(async (_t: string, _u: string, _m: string, _f: unknown, images?: string[]) => (images?.length ? "UNCERTAIN" : "OBVIOUS_NOT_RESERVED") as never);
    const d = {
        imagePreference: vi.fn(async () => ({ backend: "ollama", models: { ollama: "vendor/next:vision" } })),
        entitlements: { ...FREE_ENTITLEMENTS, multi_turn: { enabled: true, max_turns: 20, max_chars: 100000 }, source: "portal" }, freemem: () => 64 * 1024 ** 3,
        codingPreference: vi.fn(async () => { throw Error("no saved coding preference"); }),
        listTags: vi.fn(async () => new Set(["vendor/next:vision", "fixture-coder:md"])), listLoaded: vi.fn(async () => new Set(["fixture-coder:md"])),
        callLocal: vi.fn(async () => ({ ok: true as const, text: "SERVED", doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: true as const, output: "CLOUD", backend: "synalux" })),
        ollamaUrl: "http://127.0.0.1:11434", probeVision: vi.fn(async () => true), probeNumCtx: vi.fn(async () => 8192),
        callLayer1, classifierInputPolicy: async () => null, secondReadPolicy: async () => ({}), answerCheckPolicy: async () => null, ...passingAnswerCheck,
        probeClassifierLimits: async () => ({ numCtx: 100000, overheadBound: 100 }),
        ollamaFootprint: { read: async () => undefined, record: async () => undefined },
        selectedOllamaModel: vi.fn(async (_u: string, tag: string) => ({ tag, weightsGb: 1, minFreeGb: 1, ctxTokens: 8192 })),
        ollamaClassifier: vi.fn(async () => ({ model: "vendor/next:vision", chosen: true, unavailable: false, qualified: false })),
    };
    return { d: d as unknown as InferDeps, callLayer1, callLocal: d.callLocal, callCloud: d.callCloud };
}
const args = { prompt: "Describe the image.", images: [IMAGE], mode: "chat", escalation: "report", verify: false, cloud_fallback: false,
    messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] } as PrismInferArgs;

describe("a text-only second read and an image", () => {
    it("never clears the image: the selected Ollama image model is refused, even when the gate allows the second read", async () => {
        // A served gate that reads an image hedge again (the client must not depend on the served rule skipping it).
        _setImportedDecisionModuleForTest(thinSlots.decision_module.pinSha(), { ...(synthetic as unknown as DecisionModule),
            secondReadGate: (c: { verdict: string; erred: boolean }) => c.verdict !== "UNCERTAIN" ? "none" : c.erred ? "skip_classifier_error" : "read" } as DecisionModule);
        const r = deps();
        const result = await runInfer(args, r.d);
        expect(r.callLayer1.mock.calls.some((c) => !(c[4] as string[] | undefined)?.length)).toBe(true);   // the text-only second read ran
        expect(result.backend).toBe("refused");
        expect(result.attempts).toEqual(expect.arrayContaining([{ tier: "layer1", reason: "layer1_hedge_text_only_cannot_clear_image" }]));
        expect(result.attempts).not.toEqual(expect.arrayContaining([{ tier: "layer1", reason: "layer1_hedge_cleared_9b" }]));
        expect(r.callLocal).not.toHaveBeenCalled();
        expect(r.callCloud).not.toHaveBeenCalled();
    });
    it("with the served rule (no second read on an image hedge), the image is refused too", async () => {
        const r = deps();
        const result = await runInfer(args, r.d);
        expect(r.callLayer1.mock.calls.every((c) => ((c[4] as string[] | undefined)?.length ?? 0) > 0)).toBe(true);   // no text-only read
        expect(result.backend).toBe("refused");
        expect(r.callLocal).not.toHaveBeenCalled();
    });
});
