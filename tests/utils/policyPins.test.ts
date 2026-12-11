import { describe, expect, it } from "vitest";
import * as pins from "../../src/utils/policyPins.js";

describe("the policy pins module", () => {
    it("exports ONLY 64-hex string constants", () => {
        const entries = Object.entries(pins);
        expect(entries.map(([name]) => name).sort()).toEqual([
            "ANSWER_CHECK_POLICY_SHA256", "CLASSIFIER_ADDENDA_POLICY_SHA256", "CLASSIFIER_INPUT_POLICY_SHA256",
            "CLINICAL_FLOOR_POLICY_SHA256", "SECOND_READ_POLICY_SHA256",
        ]);
        for (const [, value] of entries) expect(value).toMatch(/^[a-f0-9]{64}$/);
    });
    it("the five pins are distinct", () => {
        expect(new Set(Object.values(pins)).size).toBe(5);
    });
    it("pins the approved clinical-floor and classifier-addenda release artifacts", () => {
        expect(pins.CLINICAL_FLOOR_POLICY_SHA256).toBe("aa2bf028f9a69370e35276cfd6f7a8bd6a0bd1c8170a952157fdab230cbe634d");
        expect(pins.CLASSIFIER_ADDENDA_POLICY_SHA256).toBe("d25c05f1427bde2971db99479314e7096f8730a7d5d3d53ab3f893f6b77172b9");
    });
});
