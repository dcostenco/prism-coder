/**
 * The tier table must describe the artifacts that are actually published.
 *
 * minFreeGb gates admission, so understating it admits a model that cannot
 * fit. weightsGb is credited as memory reclaimed by eviction, so OVERstating
 * it makes the handler unload warm models on a promise it cannot keep. The
 * two fields therefore want OPPOSITE conservatism, and decimal GB from
 * `ollama list` must not be written into fields the picker multiplies by
 * 1024**3.
 */
import { describe, it, expect } from "vitest";
import { MODEL_TIERS } from "../src/utils/modelPicker.js";

/**
 * Sum of the published manifest layers (model + projector + config), converted
 * to GiB — the unit the picker actually uses.
 */
const PUBLISHED_GIB: Record<string, number> = {
  "fixture-coder:xl": 15.66,
  "fixture-coder:lg": 6.26,
  "fixture-coder:md": 3.23,
  "fixture-coder:sm": 3.09,
};

describe("MODEL_TIERS matches published artifacts", () => {


  it("gates admission above the real size, with headroom for KV cache", () => {
    for (const tier of MODEL_TIERS()) {
      expect(tier.minFreeGb, `${tier.tag} admits a model that cannot fit`)
        .toBeGreaterThan(PUBLISHED_GIB[tier.tag]);
    }
  });

});
