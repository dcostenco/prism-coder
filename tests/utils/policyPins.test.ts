import { describe, expect, it } from "vitest";
import * as pins from "../../src/utils/policyPins.ts";   // the release pins (a synthetic run aliases the .js specifier)

describe("the policy pins module", () => {
    it("exports ONLY 64-hex string constants", () => {
        const entries = Object.entries(pins);
        expect(entries.map(([name]) => name).sort()).toEqual([
            "ANSWER_CHECK_POLICY_SHA256", "BEHAVIOUR_PROTOCOL_POLICY_SHA256", "CLASSIFIER_ADDENDA_POLICY_SHA256", "CLASSIFIER_INPUT_POLICY_SHA256",
            "CLINICAL_FLOOR_POLICY_SHA256", "DECISION_MODULE_POLICY_SHA256", "LAYER1_RULES_POLICY_SHA256", "MODEL_CATALOGUE_POLICY_SHA256", "ROUTING_FEATURE_POLICY_SHA256",
            "ROUTING_SAFETY_POLICY_SHA256", "SAFETY_GATE_POLICY_SHA256", "SECOND_READ_POLICY_SHA256",
        ]);
        for (const [, value] of entries) expect(value).toMatch(/^[a-f0-9]{64}$/);
    });
    it("the twelve pins are distinct", () => {
        expect(new Set(Object.values(pins)).size).toBe(12);
    });
    it("pins the approved clinical-floor and classifier-addenda release artifacts", () => {
        expect(pins.CLINICAL_FLOOR_POLICY_SHA256).toBe("d4a980236ee3c83eab33162654fe7673f995052c37d937e32bc69bec9aa27ef7");   // v2: v1 with synthetic self-tests
        expect(pins.CLASSIFIER_ADDENDA_POLICY_SHA256).toBe("d25c05f1427bde2971db99479314e7096f8730a7d5d3d53ab3f893f6b77172b9");
    });
});
