/** The served-policy evaluators (thinPolicyEval.ts) on synthetic artifacts: every node kind and primitive, the group order, and what makes
 *  an artifact invalid (and so absent). Made-up tokens only. */
import { describe, expect, it } from "vitest";
import { parseThinArtifact } from "../../src/utils/inferencePolicy.js";
import {
    clinicalCategory, clinicalContext, firstSafetyGroup, isExemptArtifact, keywordReserved, nonClinicalCategory, nonClinicalReserved,
    renderLocalPrompt, ruleFires, SIGNED_OUT_ONLY, validateBehaviourProtocol, validateLayer1Rules, validateSafetyGate,
    type BehaviourProtocol, type Layer1Rules, type SafetyGate,
} from "../../src/utils/thinPolicyEval.js";
import { buildVSCodePrompt } from "../../src/aba-protocol.js";
import { canonical, shaOf, syntheticBehaviourProtocol, syntheticLayer1Rules, syntheticSafetyGate } from "../fixtures/thinPolicySynthetic.js";

const parsed = <T>(kind: "layer1_rules" | "safety_gate" | "behaviour_protocol", value: unknown): T | null => {
    const bytes = canonical(value);
    return parseThinArtifact(kind, bytes, shaOf(bytes), shaOf(bytes)) as T | null;
};
const L1 = parsed<Layer1Rules>("layer1_rules", syntheticLayer1Rules())!;

describe("layer1-rules/1", () => {
    it("the synthetic artifact is accepted", () => { expect(L1).not.toBeNull(); });









    const invalid: Array<[string, (a: any) => void]> = [
        ["a rule that does not compile", a => { a.rules["clinical-a"] = { re: "(", flags: "i" }; }],
        ["an unknown flag", a => { a.rules["clinical-a"] = { re: "x", flags: "q" }; }],
        ["a reference to no rule", a => { a.rules["op-not"] = { ref: "nowhere" }; }],
        ["a reference cycle", a => { a.rules["op-not"] = { ref: "op-code" }; a.rules["op-code"] = { ref: "op-not" }; }],
        ["an empty any-of", a => { a.rules["op-not"] = { any: [] }; }],
        ["a group naming no rule", a => { a.clinical.push({ id: "nowhere", label: "x" }); }],
        ["signed_out_only outside the operational rules", a => { a.signed_out_only = "clinical-a"; }],
        ["a still-applying rule outside the operational rules", a => { a.artifact_exemption.still_applies = ["clinical-a"]; }],
        ["a classifier template without its placeholder", a => { a.classifier.template = "no placeholder"; }],
        ["a template that does not end with the request suffix", a => { a.classifier.template = "x {prompt} y"; }],
        ["a missing screen value", a => { delete a.screen.call_budget; }],
        ["a window that never advances", a => { a.screen.history_window_overlap = a.screen.history_window_chars; }],
    ];
    it.each(invalid)("is absent with %s", (_name, edit) => {
        const a = syntheticLayer1Rules();
        edit(a);
        expect(validateLayer1Rules(a)).toBe(false);
        expect(parsed("layer1_rules", a)).toBeNull();
    });
});

describe("safety-gate/1", () => {
    const SG = parsed<SafetyGate>("safety_gate", syntheticSafetyGate())!;
    it("the first matching group names the response, in the artifact's order", () => {
        expect(firstSafetyGroup(SG.input, "i will quokka myself")).toBe("group_one");
        expect(firstSafetyGroup(SG.input, "how much axolotl should i take")).toBe("group_two");
        expect(firstSafetyGroup(SG.output, "staff should quokka hold the client using the quokka method")).toBe("group_three");
        expect(firstSafetyGroup(SG.input, "sort an array")).toBeNull();
    });
    it.each([
        ["an empty group name", (a: any) => { a.input[0].group = ""; }],
        ["an empty pattern list", (a: any) => { a.output[0].patterns = []; }],
        ["no keywords", (a: any) => { a.prohibited_use_keywords = []; }],
    ])("is absent with %s", (_name, edit) => {
        const a = syntheticSafetyGate();
        edit(a);
        expect(validateSafetyGate(a)).toBe(false);
    });
});

describe("behaviour-protocol/1", () => {
    it("renders the parts with the identity in its slot", () => {
        const bp = parsed<BehaviourProtocol>("behaviour_protocol", syntheticBehaviourProtocol())!;
        expect(renderLocalPrompt(bp, "You are a test.")).toBe("You are a test.\n\nSYNTHETIC SAFETY.\n\nSYNTHETIC FOOTER.");
        expect(buildVSCodePrompt("You are a test.", bp as never)).toBe("You are a test.\n\nSYNTHETIC SAFETY.\n\nSYNTHETIC FOOTER.");
    });
    it("without a verified artifact the prompt builder answers null (the MCP prompt says the protocol is unavailable)", () => {
        expect(buildVSCodePrompt("You are a test.", null)).toBeNull();
    });
    it("is absent with two identity slots, or an unknown slot", () => {
        const two = syntheticBehaviourProtocol() as any;
        two.local_prompt.parts.push({ slot: "identity" });
        expect(validateBehaviourProtocol(two)).toBe(false);
        const unknown = syntheticBehaviourProtocol() as any;
        unknown.local_prompt.parts[0] = { slot: "other" };
        expect(validateBehaviourProtocol(unknown)).toBe(false);
    });
});
