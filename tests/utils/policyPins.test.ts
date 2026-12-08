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
});
