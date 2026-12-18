/**
 * The first request after a cold load. A selected Ollama model is sized before classification; when the classifier is the
 * same model, the classifier loads it, and free memory then no longer includes it. Sized once more at the memory gate, a model now loaded at
 * the same context needs only the reserve and serves. One still not loaded keeps the cold requirement and is refused.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { passingAnswerCheck } from "../fixtures/answerCheckPolicy.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { ensureSyntheticDecisions } from "../fixtures/syntheticDecisionModule.js";

afterEach(() => { ensureSyntheticDecisions(); vi.restoreAllMocks(); });

const MODEL = "fixture-coder:md";
const COLD = { tag: MODEL, weightsGb: 12, minFreeGb: 15, ctxTokens: 32768 };
const LOADED = { ...COLD, minFreeGb: 2 };

function deps(sizes: Array<typeof COLD | Error>) {
    const selectedOllamaModel = vi.fn(async () => {
        const next = sizes[Math.min(selectedOllamaModel.mock.calls.length - 1, sizes.length - 1)];
        if (next instanceof Error) throw next;
        return next;
    });
    const d = {
        entitlements: { ...FREE_ENTITLEMENTS, source: "portal" },
        freemem: () => 8 * 1024 ** 3,   // the classifier just loaded the model: 8 GB left, under the 15 GB cold requirement
        listTags: vi.fn(async () => new Set([MODEL])), listLoaded: vi.fn(async () => new Set<string>()),
        callLocal: vi.fn(async () => ({ ok: true as const, text: "Blue", doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: true as const, output: "CLOUD", backend: "synalux" })),
        ollamaUrl: "http://127.0.0.1:11434", probeNumCtx: vi.fn(async () => 32768),
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED" as never), classifierInputPolicy: async () => null, secondReadPolicy: async () => ({}),
        answerCheckPolicy: async () => null, ...passingAnswerCheck,
        probeClassifierLimits: async () => ({ numCtx: 100000, overheadBound: 100 }),
        ollamaFootprint: { read: async () => undefined, record: async () => undefined },
        selectedOllamaModel,
        ollamaClassifier: vi.fn(async () => ({ model: MODEL, chosen: true, unavailable: false, qualified: true })),
    };
    return { d: d as unknown as InferDeps, callLocal: d.callLocal, selectedOllamaModel };
}
const args = { prompt: "In one word, what color is the sky on a clear day?", mode: "chat", local_backend: "ollama", local_model: MODEL,
    escalation: "report", cloud_fallback: false, temperature: 0, think: false, max_tokens: 64 } as PrismInferArgs;

describe("a selected Ollama model on the first request after a cold load", () => {
    it("serves when the classifier has loaded it since it was sized", async () => {
        const r = deps([COLD, LOADED]);
        const result = await runInfer(args, r.d);
        expect(result.attempts).not.toEqual(expect.arrayContaining([{ tier: MODEL, reason: "ram_insufficient" }]));
        expect(r.callLocal).toHaveBeenCalled();
        expect(result.output).toBe("Blue");
        expect(r.selectedOllamaModel).toHaveBeenCalledTimes(2);
    });
    it("is still refused when it is not loaded", async () => {
        const r = deps([COLD, COLD]);
        await expect(runInfer(args, r.d)).rejects.toMatchObject({ attempts: expect.arrayContaining([{ tier: MODEL, reason: "ram_insufficient" }]) });
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("is still refused when sizing it again fails", async () => {
        const r = deps([COLD, new Error("ollama_model_inventory_unavailable")]);
        await expect(runInfer(args, r.d)).rejects.toMatchObject({ attempts: expect.arrayContaining([{ tier: MODEL, reason: "ram_insufficient" }]) });
        expect(r.selectedOllamaModel).toHaveBeenCalledTimes(2);
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("is sized only once when it already fits", async () => {
        const r = deps([LOADED]);
        const result = await runInfer(args, r.d);
        expect(result.output).toBe("Blue");
        expect(r.selectedOllamaModel).toHaveBeenCalledTimes(1);
    });
    it("is refused when its context changed between the two sizings (a Modelfile edit)", async () => {
        const r = deps([COLD, { ...LOADED, ctxTokens: 65536 }]);
        await expect(runInfer(args, r.d)).rejects.toMatchObject({ attempts: expect.arrayContaining([{ tier: MODEL, reason: "ram_insufficient" }]) });
        expect(r.callLocal).not.toHaveBeenCalled();
    });
});
