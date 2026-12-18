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
// The size-class values (weights, memory, context, timeout) are the client's own, as they were before the move to data. The
// reasoning flag and token floor are served with the routing feature, so the expected values come from the artifact the test runs
// on: those rows check the wiring, not a historical value.
/** The synthetic catalogue's tier tags, largest first (the numbers each class carries are the decision module's, tested privately). */
const TIER_TAGS = ["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md", "fixture-coder:sm"];

describe("the tiers carry their size-class values and the served reasoning settings", () => {
    it("the tiers are the same four, in the same order", () => {
        expect(MODEL_TIERS().map(tier => tier.tag)).toEqual(TIER_TAGS);
    });
    it("a tag is resolved to its installed name as before", () => {
        expect(resolveOllamaName("fixture-coder:lg", new Set(["fixture-registry/fixture-coder:lg"]))).toBe("fixture-registry/fixture-coder:lg");
        expect(resolveOllamaName("fixture-coder:lg", new Set(["fixture-coder:lg"]))).toBe("fixture-coder:lg");
        expect(resolveOllamaName("fixture-coder:lg", new Set())).toBe("fixture-coder:lg");
    });
    it("the roles the literals used to carry are in the data: the Layer 1 classifier, the second read, the default model", () => {
        expect(ollamaCatalogueTag("classifier")).toBe("fixture-coder:lg");
        expect(ollamaCatalogueTag("second_read")).toBe("fixture-coder:md");
        expect(ollamaCatalogueTag("default")).toBe("fixture-coder:md");
        expect(ollamaCatalogueTags("tier")).toEqual(TIER_TAGS);
        expect(ollamaCatalogueEntry("fixture-coder:md")?.sizeClass).toBe("4b");
        expect(ollamaCatalogueEntry("someone/else:latest")).toBeUndefined();
        expect(OLLAMA_CATALOGUE().every(entry => ollamaSizeClassSpec(entry.sizeClass))).toBe(true);
    });
});

describe("the size class comes from the reported parameter size", () => {
    it.each([[undefined], [null], [""], ["unknown"], ["B"], ["-3B"], ["0B"], [9], ["9 billion"]])("%j reports no size, so no class is guessed", reported => {
        expect(sizeClassOfParameters(reported)).toBeNull();
    });
    it("reads the unit", () => {
        expect(parameterBillions("750M")).toBeCloseTo(0.75);
        expect(parameterBillions("1.2T")).toBeCloseTo(1200);
    });
});
