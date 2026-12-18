import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const MODEL = "fixture-classifier-v2";
const ENV = "PRISM_OMLX_CLASSIFIER_MODEL";
describe("operator-owned oMLX classifier model selection", () => {
    beforeEach(async () => { vi.resetModules(); vi.stubEnv(ENV, undefined); await reloadThinPolicies(); });
    afterEach(() => vi.unstubAllEnvs());

    it("uses the saved catalogue classifier when no environment override is set", async () => {
        const api = await import("../../src/utils/omlxClassifierSetting.js");
        const { OMLX_CLASSIFIER_CATALOGUE } = await import("../../src/utils/omlxSetup.js");
        expect(await api.resolveOmlxClassifierModel()).toBe(OMLX_CLASSIFIER_CATALOGUE()[0].id);
    });
    it("pins the selected model until the host reloads", async () => {
        vi.stubEnv(ENV, MODEL);
        const api = await import("../../src/utils/omlxClassifierSetting.js");
        vi.stubEnv(ENV, "another-fixture-model");
        expect(await api.resolveOmlxClassifierModel()).toBe(MODEL);
    });
    it.each(["", " model", "model name", "../model", "model\n", "<model>", "x".repeat(257)])("never repairs invalid configuration %j", async value => {
        vi.stubEnv(ENV, value);
        const api = await import("../../src/utils/omlxClassifierSetting.js");
        await expect(api.resolveOmlxClassifierModel()).rejects.toThrow("omlx_classifier_model_invalid");
        const classifier = await import("../../src/utils/omlxLayer1.js");
        const detect = vi.fn();
        expect(await classifier.classifyOmlxBoundary("Draft a generic helper function.", { detect } as never, () => 0)).toBe("ERROR");
        expect(detect).not.toHaveBeenCalled();
    });
});
