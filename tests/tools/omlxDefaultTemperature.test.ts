/**
 * The documented sampling default reaches the oMLX coder. prism_infer's temperature defaults to 0 (deterministic); the oMLX path used
 * to forward the caller's raw value, so an omitted temperature sent none and the server sampled at the model's own default (1.0 for
 * the live coder), giving a different draft, sometimes in another language, on every call. Model IDs are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInfer, _resetLayer1HistoryCacheForTest } from "../../src/tools/prismInferHandler.js";
import type { OmlxRequest, OmlxTarget } from "../../src/utils/omlxProvider.js";
import { ask, CLASSIFIER, PRIMARY, walk } from "./omlxFallbackHarness.js";

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.restoreAllMocks(); });

/** The temperature of every generation sent to the coder (the safety classifier's reads excluded). */
const coderTemperatures = (generate: { mock: { calls: unknown[][] } }) => generate.mock.calls
    .filter(call => (call[0] as OmlxTarget).model !== CLASSIFIER)
    .map(call => (call[1] as OmlxRequest).temperature);

describe("the oMLX coder samples at the temperature prism_infer documents", () => {
    it("sends temperature 0 when the caller gives none", async () => {
        const h = await walk();
        await runInfer(ask(), h.deps);
        expect(h.generated()).toContain(PRIMARY);
        expect(coderTemperatures(h.omlx.generate)).toEqual([0]);
    });

    it("sends the caller's temperature when one is given", async () => {
        const h = await walk();
        await runInfer(ask({ temperature: 0.7 }), h.deps);
        expect(coderTemperatures(h.omlx.generate)).toEqual([0.7]);
    });
});
