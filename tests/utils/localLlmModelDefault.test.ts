/**
 * The default local model is read at use time from the served catalogue (thin client, commit C): the catalogue loads after config is
 * imported, so a value captured at import would stay empty on a real start.
 */
import { afterEach, describe, expect, it } from "vitest";
import { PRISM_LOCAL_LLM_MODEL } from "../../src/config.js";
import { ollamaCatalogueTag } from "../../src/utils/ollamaCatalogue.js";
import { reloadThinPolicies, unloadThinPolicy } from "../fixtures/thinPolicySynthetic.js";

describe("default local model", () => {
    afterEach(async () => { await reloadThinPolicies(); });

    it("follows the served catalogue after import", async () => {
        expect(process.env.PRISM_LOCAL_LLM_MODEL).toBeUndefined();
        const tag = ollamaCatalogueTag("default");
        expect(tag).toBeTruthy();
        expect(PRISM_LOCAL_LLM_MODEL()).toBe(tag);
        unloadThinPolicy("model_catalogue");
        expect(PRISM_LOCAL_LLM_MODEL()).toBe("");
        await reloadThinPolicies();
        expect(PRISM_LOCAL_LLM_MODEL()).toBe(tag);
    });
});
