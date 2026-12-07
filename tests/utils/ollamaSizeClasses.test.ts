/**
 * The Ollama tiers come from data now (the shipped tags in the installer's data, the values by size class), not from
 * literals in code. These tables are the values the tiers had before: the data must reproduce every one of them exactly,
 * so no existing model behaves differently.
 */
import { describe, expect, it } from "vitest";
import { CONVERGE_TIERS, LOCAL_PREFIX, MODEL_NAMESPACE } from "../../src/utils/modelConverge.js";
import { MODEL_TIERS, pickLocalModel, resolveOllamaName } from "../../src/utils/modelPicker.js";
import { OLLAMA_SIZE_CLASSES, ollamaSizeClassSpec, parameterBillions, sizeClassOfParameters } from "../../src/utils/ollamaSizeClasses.js";
import { OLLAMA_CATALOGUE, ollamaCatalogueEntry, ollamaCatalogueTag, ollamaCatalogueTags } from "../../src/utils/ollamaCatalogue.js";

const GB = 1024 ** 3;
// The values before the move: MODEL_TIERS (modelPicker) and DEFAULT_TIMEOUTS (the handler), tier by tier.
const BEFORE = [
    { tag: "prism-coder:27b", weightsGb: 15.6, minFreeGb: 21, ctxTokens: 4_096, timeoutMs: 120_000 },
    { tag: "prism-coder:9b", weightsGb: 6.2, minFreeGb: 9, ctxTokens: 4_096, timeoutMs: 60_000, prefersThinking: true, minLocalTokens: 2_048 },
    { tag: "prism-coder:4b", weightsGb: 3.2, minFreeGb: 5.2, ctxTokens: 32_768, timeoutMs: 20_000, prefersThinking: false },
    { tag: "prism-coder:2b", weightsGb: 3, minFreeGb: 4.5, ctxTokens: 32_768, timeoutMs: 15_000, prefersThinking: false },
];

describe("the tiers reproduce what they were", () => {
    it.each(BEFORE)("$tag: weights, memory, context, thinking preference, token floor and timeout are exactly the old values", before => {
        const tier = MODEL_TIERS.find(entry => entry.tag === before.tag)!;
        expect(tier).toBeDefined();
        const { timeoutMs, ...rest } = before;
        expect(tier).toMatchObject(rest);
        expect(tier.timeoutMs).toBe(timeoutMs);
        // No key the old tier did not have: an unspecified preference stays unspecified.
        expect(Object.keys(tier).filter(key => !["sizeClass", "timeoutMs"].includes(key)).sort()).toEqual(Object.keys(rest).sort());
    });
    it("the tiers are the same four, in the same order", () => {
        expect(MODEL_TIERS.map(tier => tier.tag)).toEqual(BEFORE.map(entry => entry.tag));
    });
    it("a ceiling picks the same tier and falls through the same way as before", () => {
        const all = new Set(BEFORE.map(entry => entry.tag));
        expect(pickLocalModel(30 * GB, "27b", all)?.tag).toBe("prism-coder:27b");
        expect(pickLocalModel(30 * GB, undefined, all)?.tag).toBe("prism-coder:9b");
        expect(pickLocalModel(30 * GB, "4b", all)?.tag).toBe("prism-coder:4b");
        expect(pickLocalModel(6 * GB, "9b", all)?.tag).toBe("prism-coder:4b");
        expect(pickLocalModel(5 * GB, "9b", all)?.tag).toBe("prism-coder:2b");
        expect(pickLocalModel(4 * GB, "9b", all)).toBeNull();
        expect(pickLocalModel(30 * GB, "14b", all)?.tag).toBe("prism-coder:27b");
        expect(pickLocalModel(30 * GB, "9b", new Set(["dcostenco/prism-coder:4b"]))?.tag).toBe("prism-coder:4b");
    });
    it("a tag is resolved to its installed name as before", () => {
        expect(resolveOllamaName("prism-coder:9b", new Set(["dcostenco/prism-coder:9b"]))).toBe("dcostenco/prism-coder:9b");
        expect(resolveOllamaName("prism-coder:9b", new Set(["prism-coder:9b"]))).toBe("prism-coder:9b");
        expect(resolveOllamaName("prism-coder:9b", new Set())).toBe("prism-coder:9b");
    });
    it("the model convergence names are the old ones", () => {
        expect(MODEL_NAMESPACE).toBe("dcostenco/prism-coder");
        expect(LOCAL_PREFIX).toBe("prism-coder");
        expect([...CONVERGE_TIERS]).toEqual(["2b", "4b", "9b", "27b"]);
    });
    it("the roles the literals used to carry are in the data: the Layer 1 classifier, the second read, the default model", () => {
        expect(ollamaCatalogueTag("classifier")).toBe("prism-coder:4b");
        expect(ollamaCatalogueTag("second_read")).toBe("prism-coder:9b");
        expect(ollamaCatalogueTag("default")).toBe("prism-coder:9b");
        expect(ollamaCatalogueTags("tier")).toEqual(BEFORE.map(entry => entry.tag));
        expect(ollamaCatalogueEntry("prism-coder:4b")?.sizeClass).toBe("4b");
        expect(ollamaCatalogueEntry("someone/else:7b")).toBeUndefined();
        expect(OLLAMA_CATALOGUE.every(entry => ollamaSizeClassSpec(entry.sizeClass))).toBe(true);
    });
});

describe("the size class comes from the reported parameter size", () => {
    it.each([["27B", "27b"], ["26.9B", "27b"], ["27.4B", "27b"], ["16B", "27b"], ["15.9B", "9b"], ["9B", "9b"], ["8.95B", "9b"], ["6B", "9b"],
        ["5.9B", "4b"], ["4B", "4b"], ["4.02B", "4b"], ["3B", "4b"], ["2.9B", "2b"], ["2B", "2b"], ["1.5B", "2b"], ["751M", "2b"], [" 9b ", "9b"]])("%s is %s", (reported, sizeClass) => {
        expect(sizeClassOfParameters(reported)).toBe(sizeClass);
    });
    it.each([[undefined], [null], [""], ["unknown"], ["B"], ["-3B"], ["0B"], [9], ["9 billion"]])("%j reports no size, so no class is guessed", reported => {
        expect(sizeClassOfParameters(reported)).toBeNull();
    });
    it("reads the unit", () => {
        expect(parameterBillions("750M")).toBeCloseTo(0.75);
        expect(parameterBillions("1.2T")).toBeCloseTo(1200);
    });
    it("every class has one set of values, largest first, with floors that descend", () => {
        const floors = OLLAMA_SIZE_CLASSES.map(spec => spec.minParametersB);
        expect([...floors].sort((a, b) => b - a)).toEqual(floors);
        expect(new Set(OLLAMA_SIZE_CLASSES.map(spec => spec.sizeClass)).size).toBe(OLLAMA_SIZE_CLASSES.length);
        expect(floors.at(-1)).toBe(0);
    });
});
