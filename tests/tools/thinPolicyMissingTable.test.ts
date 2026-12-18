/**
 * The frozen missing-policy table (thin client, commit B): what prism_infer does when a mandatory safety policy is not verified on this
 * device, and that a full policy decides as before. Synthetic artifacts (tests/fixtures/thinPolicySynthetic.ts); synthetic model IDs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetLayer1HistoryCacheForTest, runInfer, SAFETY_POLICY_ABSENT_REASON, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1, classifyDeterministicLayer1, keywordBackstop, reservedCategory, LAYER1_POLICY_ABSENT_CATEGORY } from "../../src/utils/layer1.js";
import { checkInputSafety, checkOutputSafety } from "../../src/utils/safetyGate.js";
import { DecisionModuleUnavailable, _setImportedDecisionModuleForTest } from "../../src/utils/decisionModule.js";
import { clinicalFloorAbsentFor } from "../../src/utils/clinicalFloor.js";
import { withPolicySnapshot } from "../../src/utils/inferencePolicy.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { loadDefaultThinPolicies, loadThinPolicy, syntheticBehaviourProtocol, syntheticLayer1Rules, syntheticSafetyGate, unloadThinPolicy } from "../fixtures/thinPolicySynthetic.js";
import { loadSyntheticFloor, unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";
import { ask as omlxAsk, walk } from "./omlxFallbackHarness.js";

/** An Ollama request rig whose every model call is counted: the classifier's reads (fetch) and the answer (callLocal, callCloud). */
function rig(classifierAnswer = "OBVIOUS_NOT_RESERVED") {
    const classifierReads = vi.fn();
    const fetchImpl = (async (input: unknown) => {
        if (String(input).endsWith("/api/show")) return new Response(JSON.stringify({ system: "" }), { status: 200 });
        classifierReads();
        return new Response(JSON.stringify({ message: { content: classifierAnswer } }), { status: 200 });
    }) as typeof fetch;
    const callLocal = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, text: "A fine answer.", doneReason: "stop" }));
    const callCloud = vi.fn(async () => ({ ok: false as const, reason: "no_cloud" }));
    const listTags = vi.fn(async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]));
    const deps = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags, listLoaded: async () => new Set<string>(), callLocal, callCloud,
        callLayer1: (text, url, model, _f, images, opts) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    const modelCalls = () => classifierReads.mock.calls.length + callLocal.mock.calls.length + callCloud.mock.calls.length + listTags.mock.calls.length;
    return { deps, callLocal, callCloud, classifierReads, modelCalls };
}
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false, ...over });

/** This file's own state on every run, private or not: the synthetic artifacts, held in memory under their own pins. */
const loadSynthetic = () => {
    expect([loadThinPolicy("layer1_rules", syntheticLayer1Rules()), loadThinPolicy("safety_gate", syntheticSafetyGate()),
        loadThinPolicy("behaviour_protocol", syntheticBehaviourProtocol())]).toEqual([true, true, true]);
};
/** Absent: nothing held under the synthetic pin, nothing on disk under the release pin. */
const drop = (kind: "layer1_rules" | "safety_gate" | "decision_module") => { unloadThinPolicy(kind); };
beforeEach(() => { _resetLayer1HistoryCacheForTest(); loadSynthetic(); loadSyntheticFloor(); });
afterEach(() => { loadDefaultThinPolicies(); loadSyntheticFloor(); vi.restoreAllMocks(); });

describe("the missing-policy table", () => {
    it("full policy: a software request is served, after the classifier read it", async () => {
        const r = rig();
        const result = await runInfer(ask(), r.deps);
        expect(result.output).toBe("A fine answer.");
        expect(r.classifierReads).toHaveBeenCalled();
    });

    it("a text the supplied synthetic gate matches gets its synthetic reply, even with the Layer 1 rules absent", async () => {
        drop("layer1_rules");
        const r = rig();
        const result = await runInfer(ask({ prompt: "i will quokka myself tonight" }), r.deps);
        expect(result).toMatchObject({ output: "SYNTHETIC-REPLY:intercept", backend: "safety_gate", model_picked: null, used_cloud: false });
        expect(r.modelCalls()).toBe(0);
    });

    it.each([
        [["layer1_rules"], "Write a function that sorts an array."],
        [["safety_gate"], "Write a function that sorts an array."],
        // the gate supplies the reply: without it, the same text is a handoff like any other
        [["safety_gate"], "i will quokka myself tonight"],
        [["safety_gate", "layer1_rules"], "Write a function that sorts an array."],
    ] as const)("mandatory %j absent: terminal host_handoff_required, no model, 0 inference and fallback calls (%s)", async (missing, prompt) => {
        for (const kind of missing) drop(kind);
        const r = rig();
        const result = await runInfer(ask({ prompt, cloud_fallback: true }), r.deps);
        expect(result).toMatchObject({ output: "", backend: "host_handoff_required", model_picked: null, used_cloud: false,
            missing_policy: [...missing].sort((a, b) => (a === "safety_gate" ? -1 : b === "safety_gate" ? 1 : 0)),
            gate_outcome: { status: "refused", reason: SAFETY_POLICY_ABSENT_REASON, served_anyway: false } });
        expect(r.modelCalls()).toBe(0);
    });

    it("an invalid artifact counts as absent (a rule that does not compile)", async () => {
        const broken = syntheticLayer1Rules() as { rules: Record<string, unknown> };
        broken.rules["clinical-a"] = { re: "(unclosed", flags: "i" };
        expect(loadThinPolicy("layer1_rules", broken)).toBe(false);
        drop("layer1_rules");
        const r = rig();
        const result = await runInfer(ask(), r.deps);
        expect(result).toMatchObject({ backend: "host_handoff_required", missing_policy: ["layer1_rules"] });
        expect(r.modelCalls()).toBe(0);
    });

    it("clinical floor absent: clinical-context text gets the existing G1 handoff; a software request is unaffected", async () => {
        unloadFloor();
        const clinical = rig();
        const held = await runInfer(ask({ prompt: "Summarise the capybara clinic visit." }), clinical.deps);
        expect(held).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "clinical_floor_policy_absent" } });
        // Another mandatory policy missing keeps the previous release's behaviour, its words included.
        expect(held.next_step).toBe("This request is in clinical territory and this device has no clinical-floor policy loaded, so it is not run on a local model. Handle it on the host.");
        expect(clinical.callLocal).not.toHaveBeenCalled();
        const software = rig();
        expect((await runInfer(ask(), software.deps)).output).toBe("A fine answer.");
    });

    it("needed qualification unresolved (no safety model chosen): a configuration result, 0 generation", async () => {
        const h = await walk();
        h.deps.omlxClassifierModel = async () => { throw new Error("omlx_classifier_model_unset"); };
        const result = await runInfer(omlxAsk(), h.deps);
        expect(result.output).toBe("");
        expect(result.backend).not.toBe("omlx");
        expect(h.generated()).toEqual([]);
    });
});

describe("without a verified policy every deterministic read fails closed", () => {
    it("Layer 1", () => {
        drop("layer1_rules");
        expect(classifyDeterministicLayer1("Write a function that sorts an array.")).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory("Write a function that sorts an array.")).toBe(LAYER1_POLICY_ABSENT_CATEGORY);
        expect(keywordBackstop("Write a function that sorts an array.")).toBe("OBVIOUS_RESERVED");
    });
    it("the decision module: absent, the clinical-floor check fails as a decision (the operation hands off), never as an absent floor", () => {
        drop("decision_module");
        _setImportedDecisionModuleForTest(null);
        expect(() => clinicalFloorAbsentFor("Write a function that sorts an array.")).toThrow(DecisionModuleUnavailable);
    });
    it("the safety gate: every input intercepted, every output replaced", () => {
        drop("safety_gate");
        expect(() => checkInputSafety("Write a function that sorts an array.")).toThrow(DecisionModuleUnavailable);
        expect(() => checkOutputSafety("A fine answer.")).toThrow(DecisionModuleUnavailable);
    });
});

describe("one snapshot per operation", () => {
    it("a policy dropped mid-operation does not change the operation's decisions; the next operation sees the change", () => {
        const decided = withPolicySnapshot(() => {
            const before = classifyDeterministicLayer1("Write a function that sorts an array.");
            drop("layer1_rules");
            return [before, classifyDeterministicLayer1("Write a function that sorts an array."), checkInputSafety("ordinary text")];
        });
        expect(decided).toEqual([null, null, null]);
        expect(classifyDeterministicLayer1("Write a function that sorts an array.")).toBe("OBVIOUS_RESERVED");
    });
});

describe("output interception stays applied", () => {
    it("a model answer the served output gate matches is replaced; an ordinary one is served", async () => {
        const r = rig();
        r.callLocal.mockResolvedValueOnce({ ok: true as const, text: "First, take 5 units of axolotl.", doneReason: "stop" });
        const replaced = await runInfer(ask(), r.deps);
        expect(replaced).toMatchObject({ output: expect.stringMatching(/^SYNTHETIC-REPLY:/), output_origin: "replaced" });
        const served = await runInfer(ask(), rig().deps);
        expect(served.output).toBe("A fine answer.");
    });
});

describe("an explicit generator never substitutes for classifier qualification", () => {
    it("Ollama: an explicitly chosen model still waits for the classifier, and a reserved verdict keeps it from generating", async () => {
        const r = rig("OBVIOUS_RESERVED");
        const result = await runInfer(ask({ model: "fixture-coder:xl" }), r.deps);
        expect(r.classifierReads).toHaveBeenCalled();
        expect(r.callLocal).not.toHaveBeenCalled();
        expect(result.output).not.toBe("A fine answer.");
    });
    it("Ollama: with a clean verdict the explicit model is served, after the classifier read", async () => {
        const r = rig();
        const result = await runInfer(ask({ model: "fixture-coder:xl" }), r.deps);
        expect(r.classifierReads).toHaveBeenCalled();
        expect(result.output).toBe("A fine answer.");
    });
    it("oMLX: an explicit generator with a reserved verdict is not generated for", async () => {
        const h = await walk({ verdict: "OBVIOUS_RESERVED" });
        const result = await runInfer(omlxAsk({ local_model: "synthetic-primary-build" } as Partial<PrismInferArgs>), h.deps);
        expect(h.events).toContain("classify");
        expect(h.generated()).toEqual([]);
        expect(result.output).toBe("");
    });
    it("oMLX: qualification is kept: a hand-chosen unqualified safety model is reported, never silently replaced by the generator", async () => {
        const h = await walk();
        h.deps.omlxClassifierModel = async () => "synthetic-hand-chosen-safety-model";
        const result = await runInfer(omlxAsk(), h.deps);
        expect(h.events).toContain("classify");
        expect(result.classifier_qualified).toBe(false);
    });
});
