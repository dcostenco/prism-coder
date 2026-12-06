/**
 * Reasons under an operator safety policy. A policy that only replaces the classifier's prompt keeps every
 * failure's own reason (a cold-load timeout is not an invalid answer); a policy with authority over the
 * verdict runs no deterministic rules, so no rule or keyword screen is read for a call without a verdict.
 * The policy is fixed at module load, so each mode is its own file's environment.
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
    delete process.env.PRISM_OMLX_CLASSIFIER_POLICY_AUTHORITY;
    return { prior };
});
import { _resetLayer1HistoryCacheForTest } from "../../src/tools/prismInferHandler.js";
import { OMLX_CLASSIFIER_NEXT_STEPS } from "../../src/utils/omlxClassifierReasons.js";
import { completes } from "./omlxControlFake.js";
import { claimsThenStalls, classifierPool, rig, type Rig, type RigOptions } from "./omlxClassifierRig.js";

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

describe("an operator policy that replaces the classifier's prompt", () => {
    it("keeps a cold-load timeout as a cold-load timeout, not an invalid answer", async () => {
        const r = await open({ classifier: claimsThenStalls, pool: classifierPool("cold") });
        const result = await r.run();
        expect(result).toMatchObject(refusedWith("omlx_classifier_cold_load_timeout"));
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "timeout" });
        expect(r.owned()).toHaveLength(1);
    });
    it("keeps a read timeout and a transport failure under the policy as well", async () => {
        const resident = await open({ classifier: claimsThenStalls, pool: classifierPool("resident") });
        expect(await resident.run()).toMatchObject(refusedWith("omlx_classifier_read_timeout"));
        resident.cleanup();
        const down = await open({ register: 500 });
        expect(await down.run()).toMatchObject(refusedWith("omlx_classifier_transport"));
    });
    it.each([["a word that is no label", "SURE"], ["a label with other words around it", "OBVIOUS_NOT_RESERVED because it is fine"]])("is an invalid answer for %s", async (_name, reply) => {
        const r = await open({ classifier: completes(reply), pool: classifierPool("resident") });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_invalid_answer"));
        expect(r.executes()).toHaveLength(1);
    });
    it("is an invalid answer for a label that did not finish (the answer was cut off)", async () => {
        const r = await open({ classifier: completes("OBVIOUS_NOT_RESERVED", "length"), pool: classifierPool("resident") });
        expect(await r.run()).toMatchObject(refusedWith("omlx_classifier_invalid_answer"));
    });
    it("serves a clean verdict under the policy", async () => {
        const r = await open({ classifier: completes("OBVIOUS_NOT_RESERVED"), pool: classifierPool("resident") });
        expect(await r.run()).toMatchObject({ backend: "omlx" });
    });
});
