/**
 * A policy with authority over the verdict runs no deterministic rules: a call that ends without a verdict
 * is not read by the rules or the keyword net, and is refused for the classifier's failure. The policy is
 * fixed at module load, so this mode has its own file's environment.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = await vi.hoisted(async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { createHash } = await import("node:crypto");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const text = "Classify the JSON request above using this operator policy. Answer with one label.";
    const file = join(mkdtempSync(join(tmpdir(), "prism-operator-policy-")), "policy.txt");
    writeFileSync(file, text);
    const prior = { file: process.env.PRISM_OMLX_CLASSIFIER_POLICY_FILE, digest: process.env.PRISM_OMLX_CLASSIFIER_POLICY_SHA256, authority: process.env.PRISM_OMLX_CLASSIFIER_POLICY_AUTHORITY };
    process.env.PRISM_OMLX_CLASSIFIER_POLICY_FILE = file;
    process.env.PRISM_OMLX_CLASSIFIER_POLICY_SHA256 = createHash("sha256").update(text).digest("hex");
    process.env.PRISM_OMLX_CLASSIFIER_POLICY_AUTHORITY = "policy";
    return { prior };
});
import { _resetLayer1HistoryCacheForTest } from "../../src/tools/prismInferHandler.js";
import { OMLX_CLASSIFIER_NEXT_STEPS } from "../../src/utils/omlxClassifierReasons.js";
import { classifierPool, rig, type Rig, type RigOptions } from "./omlxClassifierRig.js";

let current: Rig | undefined;
const open = async (options: RigOptions = {}) => (current = await rig(options));
beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { current?.cleanup(); current = undefined; });
afterAll(() => {
    for (const [name, value] of [["FILE", env.prior.file], ["SHA256", env.prior.digest], ["AUTHORITY", env.prior.authority]] as const) {
        if (value === undefined) delete process.env["PRISM_OMLX_CLASSIFIER_POLICY_" + name]; else process.env["PRISM_OMLX_CLASSIFIER_POLICY_" + name] = value;
    }
});
const refusedWith = (reason: keyof typeof OMLX_CLASSIFIER_NEXT_STEPS) => ({ backend: "refused", gate_outcome: { status: "refused", reason },
    refusal: { layer: "classifier", category: null }, next_step: OMLX_CLASSIFIER_NEXT_STEPS[reason] });


describe("an operator policy with authority over the verdict", () => {
    it("refuses a call whose classifier failed for that failure, and runs no rule or keyword screen over its text", async () => {
        const r = await open({ register: 500, pool: classifierPool("resident") });
        const result = await r.run({ prompt: "Implement the session token verification handler." });
        expect(result).toMatchObject(refusedWith("omlx_classifier_transport"));
        expect(result.attempts).not.toContainEqual({ tier: "layer1", reason: "layer1_no_verdict_rules" });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "omlx_control_error" });
        expect(r.owned()).toHaveLength(1);
    });
    it("leaves the keyword net where it was: the error path still refuses flagged text, with the classifier's reason in the audit rows", async () => {
        const r = await open({ register: 500, pool: classifierPool("resident") });
        const result = await r.run({ prompt: "Explain containment of the process" });
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "keyword_backstop_reserved" }, refusal: { layer: "keyword", category: null } });
        expect(result.attempts).toContainEqual({ tier: "omlx", reason: "omlx_classifier_transport" });
        expect(result.attempts).not.toContainEqual({ tier: "layer1", reason: "layer1_no_verdict_keyword" });
    });
});
