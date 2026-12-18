/**
 * The pinned decision module's loader (src/utils/decisionModule.ts): the module runs only from verified bytes, a module that is absent,
 * malformed or failing is never read as a decision, and an operation reads the module its snapshot captured.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DECISION_MODULE_MAX_BYTES, DecisionModuleUnavailable, importDecisionModule, importedDecisionModule, validateDecisionEnvelope, _setImportedDecisionModuleForTest } from "../../src/utils/decisionModule.js";
import { capturePolicySnapshot, decide, decisionsAvailable, parseThinArtifact, thinSlots, withPolicySnapshot } from "../../src/utils/thinPolicy.js";
import { importHeldDecisionModule, missingMandatoryKinds } from "../../src/utils/inferencePolicy.js";
import { policyCacheDir, readPolicyCache } from "../../src/utils/policyCache.js";
import { syntheticDecisionEnvelope } from "../fixtures/syntheticDecisionModule.js";
import { canonical, loadThinPolicy, shaOf, unloadThinPolicy, loadDefaultThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const BASE = readFileSync(new URL("../fixtures/decisionModule.synthetic.mjs", import.meta.url), "utf8");
/** The synthetic module with `body` appended: every export this client requires, plus the test's own. */
const moduleWith = (body: string) => syntheticDecisionEnvelope(BASE + body);

beforeEach(async () => {
    _setImportedDecisionModuleForTest(null);
    loadDefaultThinPolicies();
    await importHeldDecisionModule();
});

describe("decision module: envelope", () => {
    it("accepts the synthetic envelope and imports its exports", async () => {
        const env = moduleWith("export const pick = (a) => a + 1;\n");
        const mod = await importDecisionModule(env, "a".repeat(64));
        expect(typeof mod?.pick).toBe("function");
        expect((mod!.pick as (a: number) => number)(1)).toBe(2);
    });

    it("rejects an envelope whose source lacks a declared export", async () => {
        const env = { ...moduleWith("export const pick = () => 1;\n"), exports: ["pick", "missing"] };
        expect(await importDecisionModule(env, "b".repeat(64))).toBeNull();
    });

    it("rejects a source that does not import, without putting the source in any error", async () => {
        const env = moduleWith("export const pick = (;\n");
        expect(await importDecisionModule(env, "c".repeat(64))).toBeNull();
    });

    it("rejects another interface version and a malformed export list", () => {
        const env = moduleWith("export const pick = () => 1;\n");
        expect(validateDecisionEnvelope({ ...env, interface: 2 })).toBe(false);
        expect(validateDecisionEnvelope({ ...env, exports: ["not a name"] })).toBe(false);
        expect(validateDecisionEnvelope({ ...env, source: "" })).toBe(false);
    });

    it("refuses an envelope over its size limit", () => {
        const env = moduleWith(`export const pick = () => ${JSON.stringify("x".repeat(DECISION_MODULE_MAX_BYTES))};\n`);
        const bytes = canonical(env), sha = shaOf(bytes);
        expect(parseThinArtifact("decision_module", bytes, sha, sha)).toBeNull();
    });

    it("shares one import between concurrent callers of the same pin", async () => {
        const env = moduleWith("export const pick = () => 1;\n");
        const [a, b] = await Promise.all([importDecisionModule(env, "d".repeat(64)), importDecisionModule(env, "d".repeat(64))]);
        expect(a).not.toBeNull();
        expect(a).toBe(b);
    });
});

describe("decision module: verified bytes only", () => {
    it("a cache file changed after verification cannot change the code that runs", async () => {
        const sha = thinSlots.decision_module.pinSha();
        const file = join(policyCacheDir(), `${sha}.json`);
        expect(readPolicyCache(sha)).not.toBeNull();
        const before = importedDecisionModule(sha);
        expect(before).not.toBeNull();
        // Tamper with the cached file: it no longer hashes to the pin, so it is no policy, and the imported module is the verified one.
        writeFileSync(file, readFileSync(file, "utf8").replace("synthetic-decision-module", "tampered-decision-module"));
        expect(readPolicyCache(sha)).toBeNull();
        await importHeldDecisionModule();
        expect(importedDecisionModule(sha)).toBe(before);
        expect(withPolicySnapshot(() => decide<string>("synthetic"))).toBe("synthetic-decision-module");
    });
});

describe("decision module: snapshot and fail-closed", () => {
    it("is a mandatory inference kind: absent, the inference is refused before any decision", () => {
        unloadThinPolicy("decision_module");
        _setImportedDecisionModuleForTest(null);
        expect(missingMandatoryKinds(capturePolicySnapshot())).toContain("decision_module");
        expect(capturePolicySnapshot().decisions).toBeNull();
    });

    it("an envelope held but not imported yet gives the operation no decisions (never a partial module)", () => {
        _setImportedDecisionModuleForTest(null);
        const snap = capturePolicySnapshot();
        expect(snap.decision_module).not.toBeNull();
        expect(snap.decisions).toBeNull();
        expect(() => withPolicySnapshot(() => decide("synthetic"), snap)).toThrow(DecisionModuleUnavailable);
    });

    it("a missing function and a throwing function are failures, never a value", async () => {
        const env = moduleWith("export const boom = () => { throw new Error('inner detail'); };\n");
        expect(loadThinPolicy("decision_module", env)).toBe(true);
        await importHeldDecisionModule();
        withPolicySnapshot(() => {
            expect(decisionsAvailable()).toBe(true);
            expect(() => decide("absentFn")).toThrow(DecisionModuleUnavailable);
            try { decide("boom"); throw new Error("did not throw"); } catch (e) {
                expect(e).toBeInstanceOf(DecisionModuleUnavailable);
                expect((e as Error).message).toBe("decision_module_failed:boom");   // the module's own error text is not carried
            }
        });
    });

    it("an operation keeps the module it started with; a module that lands meanwhile is for the next operation", async () => {
        const first = capturePolicySnapshot();
        expect(first.decisions).not.toBeNull();
        const next = syntheticDecisionEnvelope(BASE.replace('"synthetic-decision-module"', '"second"'));
        expect(loadThinPolicy("decision_module", next)).toBe(true);
        await importHeldDecisionModule();
        expect(withPolicySnapshot(() => decide<string>("synthetic"), first)).toBe("synthetic-decision-module");
        expect(withPolicySnapshot(() => decide<string>("synthetic"))).toBe("second");
        expect(capturePolicySnapshot().key).not.toBe(first.key);
    });

    it("the snapshot key marks whether decisions were available", () => {
        const withModule = capturePolicySnapshot().key;
        _setImportedDecisionModuleForTest(null);
        expect(capturePolicySnapshot().key).not.toBe(withModule);
    });
});
