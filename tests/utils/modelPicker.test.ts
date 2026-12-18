import { describe, it, expect } from "vitest";
import { pickLocalModel, MODEL_TIERS, fmtGb, resolveOllamaName } from "../../src/utils/modelPicker.js";

const GB = 1024 ** 3;

describe("pickLocalModel", () => {

    it("picks the xl model only with an explicit xl ceiling", () => {
        expect(pickLocalModel(30 * GB, "27b")?.tag).toBe("fixture-coder:xl");
    });


    it("picks the md model when free memory is below the lg threshold", () => {
        expect(pickLocalModel(6 * GB)?.tag).toBe("fixture-coder:md");
        expect(pickLocalModel(7 * GB)?.tag).toBe("fixture-coder:md");
        expect(pickLocalModel(8 * GB)?.tag).toBe("fixture-coder:md");
    });

    it("picks the sm model when free memory is below the md threshold", () => {
        expect(pickLocalModel(4.6 * GB)?.tag).toBe("fixture-coder:sm");
        expect(pickLocalModel(5 * GB)?.tag).toBe("fixture-coder:sm");
    });


    it("honors ceiling — an lg ceiling forbids the xl model even with ample memory", () => {
        const choice = pickLocalModel(64 * GB, "9b");
        expect(choice?.tag).toBe("fixture-coder:lg");
    });

    it("an md ceiling with ample memory picks the md model", () => {
        expect(pickLocalModel(30 * GB, "4b")?.tag).toBe("fixture-coder:md");
    });

    it("an sm ceiling with ample memory picks the sm model", () => {
        expect(pickLocalModel(64 * GB, "2b")?.tag).toBe("fixture-coder:sm");
    });


    it("returns null when nothing in `available` matches", () => {
        const available = new Set(["llama3-8b"]); // unrelated
        expect(pickLocalModel(30 * GB, undefined, available)).toBeNull();
    });



    it("MODEL_TIERS is ordered largest → smallest", () => {
        for (let i = 1; i < MODEL_TIERS().length; i++) {
            expect(MODEL_TIERS()[i].minFreeGb).toBeLessThan(MODEL_TIERS()[i - 1].minFreeGb);
        }
    });
});

describe("resolveOllamaName", () => {
    it("returns the bare tag when bare is installed", () => {
        const installed = new Set(["fixture-coder:xl", "fixture-coder:lg"]);
        expect(resolveOllamaName("fixture-coder:xl", installed)).toBe("fixture-coder:xl");
    });

    it("returns the namespaced tag when only namespaced is installed", () => {
        const installed = new Set(["fixture-registry/fixture-coder:xl"]);
        expect(resolveOllamaName("fixture-coder:xl", installed)).toBe("fixture-registry/fixture-coder:xl");
    });

    it("prefers bare over namespaced when both are present", () => {
        const installed = new Set(["fixture-coder:xl", "fixture-registry/fixture-coder:xl"]);
        expect(resolveOllamaName("fixture-coder:xl", installed)).toBe("fixture-coder:xl");
    });

    it("returns the input tag when nothing matches (let Ollama 404)", () => {
        const installed = new Set(["llama3-8b"]);
        expect(resolveOllamaName("fixture-coder:xl", installed)).toBe("fixture-coder:xl");
    });
});

describe("fmtGb", () => {
    it("formats binary GB to one decimal", () => {
        expect(fmtGb(12 * GB)).toBe("12.0 GB");
        expect(fmtGb(1.5 * GB)).toBe("1.5 GB");
        expect(fmtGb(0)).toBe("0.0 GB");
    });
});
