/**
 * Every tuning default comes from the one defaults module: with that module's values
 * changed, the handler, the classifier adapter and the settings reader all follow.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const CHANGED = { primaryRetryCount: 0, classifierReadTimeoutMs: 1_234, maxFallbacks: 1 };
beforeEach(async () => {
    vi.resetModules();
    vi.doMock("../../src/utils/localCodingTuning.js", async importOriginal => {
        const original = await importOriginal<typeof import("../../src/utils/localCodingTuning.js")>();
        const defaults = Object.freeze({ ...original.LOCAL_CODING_TUNING_DEFAULTS, ...CHANGED });
        return { ...original, LOCAL_CODING_TUNING_DEFAULTS: defaults,
            resolveLocalCodingTuning: (record = {}) => Object.freeze({ ...defaults, ...record }) };
    });
    await reloadThinPolicies();
});

describe("one defaults module", () => {
    it("the settings reader and the classifier adapter take their defaults from it", async () => {
        const fallbacks = await import("../../src/utils/localCodingFallbacks.js");
        const layer1 = await import("../../src/utils/omlxLayer1.js");
        expect((await fallbacks.readLocalCodingTuning()).tuning).toMatchObject(CHANGED);
        expect(layer1.OMLX_LAYER1_TIMEOUT_MS).toBe(1_234);
    });
    it("a walk follows the changed defaults: no retry of the primary, and a shorter fallback list", async () => {
        const { walk, ask, PRIMARY, FALLBACK_ONE, FALLBACK_TWO, refusal } = await import("./omlxFallbackHarness.js");
        const { runInfer } = await import("../../src/tools/prismInferHandler.js");
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO], storedTuning: true });
        h.script(PRIMARY, refusal("omlx_not_admitted"), refusal("omlx_not_admitted"));
        h.reclaim(FALLBACK_ONE, "omlx_memory_pressure");
        const result = await runInfer(ask(), h.deps);
        // One refusal, no retry (count 0), and only one fallback is listed (limit 1), which is refused too.
        expect(h.requested.filter(model => model === PRIMARY)).toHaveLength(1);
        expect(h.detected()).toEqual([PRIMARY, FALLBACK_ONE]);
        expect(result).toMatchObject({ backend: "refused", fallback_attempts: [{ model: PRIMARY, reason: "omlx_not_admitted" }, { model: FALLBACK_ONE, reason: "omlx_memory_pressure" }] });
        expect(result.attempts).toContainEqual({ tier: "omlx", reason: "local_coding_fallbacks_truncated" });
    });
});
