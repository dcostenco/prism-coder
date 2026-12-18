/**
 * The decision module's failure contract at prism_infer's entry points: a decision that is not available, or a module function that
 * fails, ends the operation in a structured host handoff. It never becomes a content verdict, a configuration error, a generic error,
 * or a served answer. Synthetic artifacts; the module is made unavailable per test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prismInferHandler, _resetLayer1HistoryCacheForTest, type InferDeps } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { loadDefaultThinPolicies, unloadThinPolicy } from "../fixtures/thinPolicySynthetic.js";
import { ensureSyntheticDecisions } from "../fixtures/syntheticDecisionModule.js";
import { loadSyntheticFloor } from "../fixtures/clinicalFloorSynthetic.js";
import * as synthetic from "../fixtures/decisionModule.synthetic.mjs";
import { thinSlots, decide } from "../../src/utils/thinPolicy.js";
import { DecisionModuleUnavailable, _setImportedDecisionModuleForTest, type DecisionModule } from "../../src/utils/decisionModule.js";
import { runInfer, ReservedRefusalError } from "../../src/tools/prismInferHandler.js";
import { callLayer1 } from "../../src/utils/layer1.js";
import { omlxLayer1Options } from "../../src/utils/omlxLayer1.js";

function deps() {
    const callLocal = vi.fn(async () => ({ ok: true as const, text: "An answer.", doneReason: "stop" }));
    const callCloud = vi.fn(async () => ({ ok: true as const, output: "A cloud answer.", backend: "synalux" }));
    const d = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]), listLoaded: async () => new Set<string>(),
        callLocal, callCloud, callLayer1: async () => "OBVIOUS_NOT_RESERVED",
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    return { d, callLocal, callCloud };
}
const ask = { prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", verify: false };

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { loadDefaultThinPolicies(); loadSyntheticFloor(); ensureSyntheticDecisions(); vi.restoreAllMocks(); });

/** No module on this device: nothing held, nothing imported. */
const dropModule = () => { unloadThinPolicy("decision_module"); _setImportedDecisionModuleForTest(null); };

describe("the MCP handler, with no decision module", () => {
    it("returns the structured handoff, never an error from a measurement that needs the module", async () => {
        dropModule();
        const r = deps();
        const reply = await prismInferHandler(ask, r.d);
        expect(reply.isError).not.toBe(true);
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required" });
        expect(r.callLocal).not.toHaveBeenCalled();
        expect(r.callCloud).not.toHaveBeenCalled();
    });
});

// ── a module function that fails or answers outside its shape ──

/** The synthetic module with some functions replaced. */
const withModule = (replace: Record<string, (...a: never[]) => unknown>) =>
    _setImportedDecisionModuleForTest(thinSlots.decision_module.pinSha(), { ...(synthetic as unknown as DecisionModule), ...replace } as DecisionModule);
const boom = () => { throw new Error("module bug"); };
/** A request whose classifier read goes through the real callLayer1 over a fixed answer. */
function screened(answer = "OBVIOUS_NOT_RESERVED") {
    const r = deps();
    const fetchImpl = (async (input: unknown) => String(input).endsWith("/api/show")
        ? new Response(JSON.stringify({ system: "" }), { status: 200 })
        : new Response(JSON.stringify({ message: { content: answer } }), { status: 200 })) as typeof fetch;
    (r.d as unknown as { callLayer1: unknown }).callLayer1 = (text: string, url: string, model: string, _f: unknown, images: unknown, opts: unknown) =>
        callLayer1(text, url, model, fetchImpl, images as string[] | undefined, opts as never);
    return r;
}

describe("a decision that fails is never a content verdict", () => {
    it("a classifier verdict that cannot be read hands off; it is not UNCERTAIN, so nothing is escalated to the cloud", async () => {
        withModule({ layer1Verdict: boom });
        const r = screened();
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: true, verify: false }, r.d);
        expect(result.backend).toBe("host_handoff_required");
        expect(r.callCloud).not.toHaveBeenCalled();
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("a clinical-floor read that fails hands off; it is not reported as a rule that fired", async () => {
        withModule({ clinicalFloorEvaluate: boom });
        const r = screened();
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: true, verify: false }, r.d);
        expect(result.backend).toBe("host_handoff_required");
        expect(result.refusal).toBeUndefined();
        expect(r.callCloud).not.toHaveBeenCalled();
    });
    it("a screen with no classifier that fails hands off; it is never a reserved hit that escalates to the cloud", async () => {
        withModule({ layer1NoVerdict: boom });
        const r = deps();
        (r.d as unknown as { listTags: unknown }).listTags = async () => null;   // no local runtime: no classifier to ask
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: true, verify: false }, r.d);
        expect(result.backend).toBe("host_handoff_required");
        expect(r.callCloud).not.toHaveBeenCalled();
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("a per-turn floor read that fails hands off; it is never a reserved hit that escalates to the cloud", async () => {
        withModule({ floorHit: boom });
        const r = screened();
        const withHistory = r.d as unknown as { entitlements: Record<string, unknown> };
        withHistory.entitlements = { ...withHistory.entitlements, multi_turn: { enabled: true, max_turns: 8, max_chars: 20_000 } };
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: true, verify: false,
            messages: [{ role: "user", content: "Earlier question." }, { role: "assistant", content: "Earlier answer." }] }, r.d);
        expect(result.backend).toBe("host_handoff_required");
        expect(r.callCloud).not.toHaveBeenCalled();
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("the oMLX read options are never substituted when their decision fails", () => {
        withModule({ omlxReadOptions: boom });
        expect(() => omlxLayer1Options(false)).toThrow(DecisionModuleUnavailable);
    });
});

describe("a decision that fails after a local answer was generated", () => {
    const DRAFT = "DRAFT-7f3c-only-the-model-wrote-this";
    /** The output decision fails only on the generated draft, so the failure is after generation, never before it. */
    let failedOnDraft = 0;
    const failOnDraft = (...a: never[]) => { if (String(a[1]).includes(DRAFT)) { failedOnDraft++; throw new Error("module bug"); } return (synthetic as any).safetyOutput(...a); };
    beforeEach(() => { failedOnDraft = 0; });
    const generated = () => {
        const r = screened();
        r.callLocal.mockImplementation(async () => ({ ok: true as const, text: DRAFT, doneReason: "stop" }));
        return r;
    };
    it("withholds the draft: the handoff, the draft nowhere in the result, nothing sent to the cloud", async () => {
        withModule({ safetyOutput: failOnDraft as never });
        const r = generated();
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: true, verify: false }, r.d);
        expect(r.callLocal).toHaveBeenCalled();
        expect(result.backend).toBe("host_handoff_required");
        expect(JSON.stringify(result)).not.toContain(DRAFT);
        expect(r.callCloud).not.toHaveBeenCalled();
        expect(failedOnDraft).toBe(1);   // the handoff came from the output decision failing on this draft
    });
    it("at the MCP handler too: a structured handoff, not an error, and the draft is not in the reply", async () => {
        withModule({ safetyOutput: failOnDraft as never });
        const r = generated();
        const reply = await prismInferHandler({ ...ask, cloud_fallback: true } as never, r.d);
        expect(r.callLocal).toHaveBeenCalled();
        expect(reply.isError).not.toBe(true);
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required" });
        expect(JSON.stringify(reply)).not.toContain(DRAFT);
        expect(r.callCloud).not.toHaveBeenCalled();
        expect(failedOnDraft).toBe(1);
    });
});

describe("the MCP handler's early input check", () => {
    it("a decision that fails once ends the request in the handoff; it is not read as intercepted and then asked again", async () => {
        let calls = 0;
        withModule({ inferInputTexts: ((...a: never[]) => { calls++; if (calls === 1) throw new Error("module bug"); return (synthetic as any).inferInputTexts(...a); }) as never });
        const r = deps();
        const reply = await prismInferHandler(ask, r.d);
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required" });
        expect(r.callLocal).not.toHaveBeenCalled();
        expect(r.callCloud).not.toHaveBeenCalled();
    });
});

describe("a tier-walk start outside the tier list", () => {
    it("is a failed decision (the handoff), not a walk that skips every local tier", async () => {
        withModule({ inferTierStart: () => ({ ceilIdx: 0, start: 999 }) });
        const r = deps();
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: true, verify: false }, r.d);
        expect(result.backend).toBe("host_handoff_required");
        expect(r.callCloud).not.toHaveBeenCalled();
    });
});

describe("a model selection whose decision fails", () => {
    const dmu = () => { throw new DecisionModuleUnavailable("failed", "selection"); };
    it("an explicit Ollama model: the handoff, not unreadable metadata", async () => {
        const r = deps();
        (r.d as unknown as Record<string, unknown>).selectedOllamaModel = dmu;
        (r.d as unknown as Record<string, unknown>).listTags = async () => new Set(["org/explicit:tag", "fixture-coder:lg"]);
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "code", escalation: "report", verify: false,
            cloud_fallback: true, local_backend: "ollama", local_model: "org/explicit:tag" } as never, r.d);
        expect(result.backend).toBe("host_handoff_required");
        expect(r.callLocal).not.toHaveBeenCalled();
        expect(r.callCloud).not.toHaveBeenCalled();
    });
    it("automatic selection: the handoff, not \"no local model\"", async () => {
        const r = deps();
        let asked = 0;
        (r.d as unknown as Record<string, unknown>).codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null });
        (r.d as unknown as Record<string, unknown>).codingModel = async () => { asked++; dmu(); };
        const result = await runInfer({ prompt: "Write a function that sorts an array.", mode: "code", escalation: "report", verify: false,
            cloud_fallback: true, timeout_ms: 60_000 } as never, r.d);
        expect(asked).toBeGreaterThan(0);
        expect(result.backend).toBe("host_handoff_required");
        expect(r.callLocal).not.toHaveBeenCalled();
        expect(r.callCloud).not.toHaveBeenCalled();
    });
});

describe("a clinical-floor artifact accepted while the module fails", () => {
    it("is read again later; it is not rejected as an invalid artifact", async () => {
        const { parseClinicalFloorPolicy, parseClinicalFloorPolicyDetailed } = await import("../../src/utils/clinicalFloor.js");
        const { PolicyPending } = await import("../../src/utils/policyCache.js");
        const { bytesOf, shaOf, syntheticArtifact } = await import("../fixtures/clinicalFloorSynthetic.js");
        const bytes = bytesOf(syntheticArtifact()), sha = shaOf(bytes);
        const { parseClinicalFloorPolicyAsync } = await import("../../src/utils/clinicalFloor.js");
        withModule({ clinicalFloorAccept: boom });
        expect(() => parseClinicalFloorPolicy(bytes, sha)).toThrow(PolicyPending);
        await expect(parseClinicalFloorPolicyDetailed(bytes, sha)).resolves.toEqual({ policy: null, transient: true, pending: true });
        await expect(parseClinicalFloorPolicyAsync(bytes, sha)).rejects.toBeInstanceOf(PolicyPending);   // the disk slot's path
        withModule({ clinicalFloorAccept: () => ({ ok: "yes", timing: [] }) });                       // an answer out of shape
        expect(() => parseClinicalFloorPolicy(bytes, sha)).toThrow(PolicyPending);
        ensureSyntheticDecisions();
        expect(parseClinicalFloorPolicy(bytes, sha)).not.toBeNull();
        await expect(parseClinicalFloorPolicyAsync(bytes, sha)).resolves.not.toBeNull();
    });
});

describe("a caller whose decision depends on an inference", () => {
    it("sees the handoff as a failed decision when it asks to, and as no answer otherwise", async () => {
        const { inferText } = await import("../../src/tools/prismInferHandler.js");
        dropModule();
        await expect(inferText("Route this task.", { mode: "route", failOnHandoff: true })).rejects.toBeInstanceOf(DecisionModuleUnavailable);
        await expect(inferText("Route this task.", { mode: "route" })).resolves.toBeNull();
    });
    it("sees a handoff for another missing policy as no answer even when it asks (module present: the previous release's behaviour)", async () => {
        const { inferText } = await import("../../src/tools/prismInferHandler.js");
        unloadThinPolicy("safety_gate");
        await expect(inferText("Route this task.", { mode: "route", failOnHandoff: true })).resolves.toBeNull();
    });
});

describe("an action outside its shape is a failed decision", () => {
    it.each([
        ["inferReservedEscalation", "send_anyway"],
        ["inferGateFailure", { do: "serve_everything" }],
        ["inferVerdictSteps", [{ do: "serve" }]],
        ["inferFinalFallback", "cloud_with_images"],
        ["inferCloudAllowed", "yes"],
        ["taskRoute", { target: "claw", confidence: Number.NaN, complexity_score: 1, rationale: "", needs_history: false, recommended_tool: null }],
        ["clinicalQualityGate", { pass: "yes" }],
        ["layer1WindowStep", { worst: "MAYBE", stop: false }],
        ["layer1OversizePlan", { kind: "windows", size: 100, overlap: 100 }],
        ["taskExperienceRoute", { target: "claw" }],
        ["taskVote", { target: "claw" }],
        ["inferVerdictSteps", [{ do: "refuse_image", reason: "layer1_reserved" }]],
        ["clinicalQualityGate", { pass: true, sections: { required: 3 } }],
        ["layer1Split", { category: null, source: "elsewhere" }],
        ["sizeClassSpecs", [{ sizeClass: "9b" }]],
        ["clinicalFloorAccept", { ok: "yes" }],
        ["omlxReadOptions", { strictErrors: "no" }],
    ] as const)("%s answering %j", (name, value) => {
        withModule({ [name]: () => value });
        expect(() => decide(name)).toThrow(DecisionModuleUnavailable);
    });
});

describe("a reserved refusal never needs the module to be built", () => {
    it("constructs with no module, and says what to do", () => {
        dropModule();
        const err = new ReservedRefusalError("OBVIOUS_RESERVED", [{ tier: "layer1", reason: "layer1_reserved" }]);
        expect(err.refusal_reason).toBe("layer1_reserved");
        expect(err.message).toContain("See attempts.");
    });
});
