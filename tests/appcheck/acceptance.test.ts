/** acceptance criteria are read once at startup, validated, frozen; anything wrong refuses, never falls back to ordinary mode. */
import { describe, expect, it, vi } from "vitest";
import { ACCEPTANCE_ENV, loadAcceptance } from "../../src/appcheck/acceptance.js";
import { specDigest } from "../../src/appcheck/specDigest.js";
import { JOURNEY, ORIGIN, PINNED, SIGNATURE } from "./browserDouble.js";

const doc = (): Record<string, unknown> => ({
    origin: ORIGIN, start: "/list.html", spec: structuredClone(JOURNEY), spec_digest: specDigest(JOURNEY).test_id,
    configs: ["M390", "D1280"], pinned_assets: [...PINNED], reproduction_signature: { ...SIGNATURE },
});
const env = { [ACCEPTANCE_ENV]: "/criteria.json" };
const load = (d: unknown) => loadAcceptance(env, () => JSON.stringify(d));

describe("loadAcceptance", () => {
    it("without the variable: ordinary mode, nothing is read", () => {
        const read = vi.fn(() => "{}");
        expect(loadAcceptance({}, read)).toEqual({ mode: "ordinary" });
        expect(read).not.toHaveBeenCalled();
    });
    it("valid criteria: acceptance mode, read once, deeply frozen, later file changes have no effect", () => {
        const d = doc();
        const read = vi.fn(() => JSON.stringify(d));
        const s = loadAcceptance(env, read);
        expect(read).toHaveBeenCalledTimes(1);
        if (s.mode !== "acceptance") throw new Error(s.mode);
        expect(s.criteria).toMatchObject({ origin: ORIGIN, start: "/list.html", test_id: specDigest(JOURNEY).test_id, configs: ["M390", "D1280"], signature: SIGNATURE });
        expect(Object.isFrozen(s.criteria) && Object.isFrozen(s.criteria.spec.steps[3]) && Object.isFrozen(s.criteria.pinned_assets)).toBe(true);
        (d.pinned_assets as string[]).push("/other.js");
        expect(s.criteria.pinned_assets).toEqual(PINNED);
    });
    it("missing, unreadable or non-JSON file: refusing state, never ordinary", () => {
        expect(loadAcceptance(env, () => { throw new Error("ENOENT"); })).toEqual({ mode: "unavailable" });
        expect(loadAcceptance(env, () => "not json")).toEqual({ mode: "unavailable" });
        expect(loadAcceptance({ [ACCEPTANCE_ENV]: "" }, () => { throw new Error("EISDIR"); })).toEqual({ mode: "unavailable" });
    });
    it("malformed criteria: refusing state", () => {
        const bad: Array<(d: Record<string, unknown>) => void> = [
            d => { d.extra = 1; },
            d => { delete d.pinned_assets; },
            d => { d.spec_digest = "0".repeat(64); },
            d => { d.origin = "http://example.com"; },
            d => { d.start = "/other.html"; },                       // first goto must be the start
            d => { d.configs = ["M390", "M390"]; },
            d => { d.configs = ["X"]; },
            d => { d.pinned_assets = []; },
            d => { d.pinned_assets = ["/a/../b"]; },
            d => { d.reproduction_signature = { ...SIGNATURE, step_index: 6 }; },
            d => { d.reproduction_signature = { ...SIGNATURE, category: "timeout" }; },
            d => { d.reproduction_signature = { ...SIGNATURE, extra: true }; },
        ];
        for (const [i, f] of bad.entries()) { const d = doc(); f(d); expect(load(d), `case ${i}`).toEqual({ mode: "unavailable" }); }
    });
});
