/**
 * the acceptance spec's canonical form and digest. */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { canonicalSpec, specDigest } from "../../src/appcheck/specDigest.js";

const spec = {
    steps: [
        { op: "goto", path: "/cart.html" },
        { op: "check", expect: { kind: "hidden", locator: { role: "heading", name: "Review" } } },
        { op: "activate", locator: { role: "button", name: "Continue" } },
        { op: "wait_for", locator: { role: "heading", name: "Review" }, deadline_ms: 2500 },
    ],
};

describe("canonicalSpec", () => {
    it("sorts object keys at every depth and keeps array order", () => {
        expect(canonicalSpec({ b: 1, a: { d: [3, 1], c: "x" } })).toBe('{"a":{"c":"x","d":[3,1]},"b":1}');
    });
    it("is independent of key insertion order", () => {
        const reordered = { steps: spec.steps.map(s => Object.fromEntries(Object.entries(s).reverse())) };
        expect(canonicalSpec(reordered)).toBe(canonicalSpec(spec));
    });
    it("encodes strings and numbers as JSON does", () => {
        expect(canonicalSpec({ s: 'q"\n\u00e9', n: -0.5, t: true, z: null })).toBe('{"n":-0.5,"s":"q\\"\\n\u00e9","t":true,"z":null}');
    });
    it("refuses sparse arrays, extra array properties and symbol keys", () => {
        const extra = [1] as unknown as Record<string, unknown>; extra.note = "x";
        for (const bad of [new Array(1), [1, , 2], extra, { [Symbol("k")]: 1, a: 1 }]) expect(() => canonicalSpec(bad as unknown), String(bad)).toThrow(TypeError);
        expect(canonicalSpec([])).toBe("[]");
    });
    it("encodes negative zero as 0, as JSON does", () => {
        expect(canonicalSpec({ n: -0 })).toBe('{"n":0}');
    });
    it("refuses values JSON cannot represent exactly, instead of dropping them", () => {
        for (const bad of [{ a: undefined }, { a: () => 1 }, { a: Number.NaN }, { a: Infinity }, { a: 1n }, [undefined]]) {
            expect(() => canonicalSpec(bad as unknown)).toThrow(TypeError);
        }
    });
});

describe("specDigest", () => {
    it("returns the canonical string and its sha256 as test_id", () => {
        const d = specDigest(spec);
        expect(d.canonical).toBe(canonicalSpec(spec));
        expect(d.test_id).toBe(createHash("sha256").update(d.canonical, "utf8").digest("hex"));
        expect(d.test_id).toMatch(/^[0-9a-f]{64}$/);
    });
    it("changes when step order changes", () => {
        const swapped = { steps: [spec.steps[1], spec.steps[0], ...spec.steps.slice(2)] };
        expect(specDigest(swapped).test_id).not.toBe(specDigest(spec).test_id);
    });
    it("changes when a locator name changes", () => {
        const renamed = JSON.parse(JSON.stringify(spec)); renamed.steps[2].locator.name = "Continue ";
        expect(specDigest(renamed).test_id).not.toBe(specDigest(spec).test_id);
    });
});
