import { describe, expect, it } from "vitest";
import { omlxFallbackPrimary } from "../../src/utils/omlxFallbackPrimary.js";

const settings = { model: "legacy-coder", models: { omlx: { coder: "saved-coder", reviewer: "saved-reviewer" }, ollama: { coder: "ollama-coder" } } };

describe("omlxFallbackPrimary", () => {
    it("uses the role's oMLX execution assignment", () => {
        expect(omlxFallbackPrimary(settings, { coder: { runtime: "omlx", model: "assigned-x" } }, "coder")).toBe("assigned-x");
        expect(omlxFallbackPrimary(settings, { reviewer: { runtime: "omlx", model: "assigned-r" } }, "reviewer")).toBe("assigned-r");
    });

    it("otherwise uses the saved oMLX coding model for the role", () => {
        expect(omlxFallbackPrimary(settings, {}, "coder")).toBe("saved-coder");
        expect(omlxFallbackPrimary(settings, {}, "reviewer")).toBe("saved-reviewer");
        expect(omlxFallbackPrimary(settings, { coder: { runtime: "auto" } }, "coder")).toBe("saved-coder");
        expect(omlxFallbackPrimary(settings, { coder: { runtime: "ollama", model: "o" } }, "coder")).toBe("saved-coder");
        expect(omlxFallbackPrimary(settings, { coder: { runtime: "synalux" } }, "coder")).toBe("saved-coder");
        expect(omlxFallbackPrimary(settings, { coder: { runtime: "host", profile: "p" } }, "coder")).toBe("saved-coder");
    });

    it("falls back to the legacy single coder model, never across roles", () => {
        expect(omlxFallbackPrimary({ model: "legacy-coder" }, {}, "coder")).toBe("legacy-coder");
        expect(omlxFallbackPrimary({ model: "legacy-coder" }, {}, "reviewer")).toBeNull();
    });

    it("is null when nothing is saved for oMLX", () => {
        expect(omlxFallbackPrimary({}, {}, "coder")).toBeNull();
        expect(omlxFallbackPrimary({ models: { ollama: { coder: "ollama-coder" } } }, {}, "coder")).toBeNull();
    });
});
