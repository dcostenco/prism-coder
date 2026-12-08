import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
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
    it("holds no code: every top-level statement is an exported string constant", () => {
        const source = readFileSync(new URL("../../src/utils/policyPins.ts", import.meta.url), "utf8");
        const code = source.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("//"));
        expect(code.length).toBe(5);
        for (const line of code) expect(line).toMatch(/^export const [A-Z0-9_]+ = "[a-f0-9]{64}";$/);
    });
    it("the five pins are distinct", () => {
        expect(new Set(Object.values(pins)).size).toBe(5);
    });
});
