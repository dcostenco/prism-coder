/**
 * The acceptance spec's canonical form and its digest: one spec, one test_id, whatever the key
 * order. Values JSON cannot represent exactly are refused rather than dropped, so two different specs can never
 * share a digest. Only dense plain JSON is accepted: sparse arrays, extra array properties and symbol keys are refused.
 * Negative zero is encoded as 0, exactly as JSON.stringify encodes it. Input is an already validated spec; validation
 * is the caller's policy.
 */
import { createHash } from "node:crypto";

export function canonicalSpec(spec: unknown): string {
    if (spec === null || typeof spec === "boolean" || typeof spec === "string") return JSON.stringify(spec);
    if (typeof spec === "number") {
        if (!Number.isFinite(spec)) throw new TypeError("canonicalSpec: non-finite number");
        return JSON.stringify(spec);
    }
    if (Array.isArray(spec)) {
        if (Object.keys(spec).length !== spec.length || Object.getOwnPropertySymbols(spec).length) throw new TypeError("canonicalSpec: sparse array or extra array property");
        return `[${spec.map(canonicalSpec).join(",")}]`;
    }
    if (typeof spec === "object" && Object.getPrototypeOf(spec) === Object.prototype) {
        if (Object.getOwnPropertySymbols(spec).length) throw new TypeError("canonicalSpec: symbol-keyed property");
        const o = spec as Record<string, unknown>;
        return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonicalSpec(o[k])}`).join(",")}}`;
    }
    throw new TypeError(`canonicalSpec: ${typeof spec} cannot be represented in JSON exactly`);
}

export function specDigest(spec: unknown): { canonical: string; test_id: string } {
    const canonical = canonicalSpec(spec);
    return { canonical, test_id: createHash("sha256").update(canonical, "utf8").digest("hex") };
}
