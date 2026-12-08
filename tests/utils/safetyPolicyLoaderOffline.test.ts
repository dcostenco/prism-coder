/** The disk cache is read BEFORE the portal URL is considered: with no portal and no network, a seeded device has its policy. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

const state = vi.hoisted(() => ({ jwt: vi.fn<() => Promise<string | null>>() }));
vi.mock("../../src/config.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../src/config.js")>(),
    PRISM_SYNALUX_BASE_URL: undefined, PRISM_SYNALUX_API_KEY: undefined, SYNALUX_CONFIGURED: false,
}));
vi.mock("../../src/utils/synaluxJwt.js", () => ({ getSynaluxJwt: state.jwt, invalidateSynaluxJwt: vi.fn() }));

import { _resetSafetyPoliciesForTest, getClassifierAddendaPolicy, getClinicalFloorPolicy, policyProvenance } from "../../src/utils/inferencePolicy.js";
import { _resetClinicalFloorForTest, _setClinicalFloorPinForTest, activeClinicalFloor } from "../../src/utils/clinicalFloor.js";
import { _resetClassifierAddendaForTest, _setClassifierAddendaPinForTest } from "../../src/utils/classifierAddenda.js";
import { policyCacheDir, writePolicyCache } from "../../src/utils/policyCache.js";
import { resolvePortalBaseUrl } from "../../src/utils/synaluxSearch.js";
import { bytesOf, shaOf, syntheticArtifact } from "../fixtures/clinicalFloorSynthetic.js";

const FLOOR = bytesOf(syntheticArtifact()), FLOOR_SHA = shaOf(FLOOR);
const ADDENDA = JSON.stringify({ schema: 1, evaluator: "classifier-addenda/1", addenda: { "synthetic-listed-model": "Synthetic addendum text." } });

beforeEach(() => {
    rmSync(policyCacheDir(), { recursive: true, force: true });
    _resetClinicalFloorForTest(); _resetClassifierAddendaForTest(); _resetSafetyPoliciesForTest();
    _setClinicalFloorPinForTest(FLOOR_SHA); _setClassifierAddendaPinForTest(shaOf(ADDENDA));
    state.jwt.mockReset();
});

describe("a seeded device with no portal", () => {
    it("has no portal URL, yet loads the verified cached floor and addenda, with no token and no request", async () => {
        expect(resolvePortalBaseUrl()).toBeFalsy();
        writePolicyCache(FLOOR_SHA, Buffer.from(FLOOR));
        writePolicyCache(shaOf(ADDENDA), Buffer.from(ADDENDA));
        const fetchMock = vi.fn<typeof fetch>();
        expect(await getClinicalFloorPolicy({ fetchImpl: fetchMock })).not.toBeNull();
        expect(await getClassifierAddendaPolicy({ fetchImpl: fetchMock })).toEqual({ "synthetic-listed-model": "Synthetic addendum text." });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(state.jwt).not.toHaveBeenCalled();
        expect(policyProvenance().clinical_floor).toEqual({ sha: FLOOR_SHA, source: "disk", loaded: true });
    });
    it("an unseeded cache is absence: not loaded, no request, no token", async () => {
        const fetchMock = vi.fn<typeof fetch>();
        expect(await getClinicalFloorPolicy({ fetchImpl: fetchMock })).toBeNull();
        expect(activeClinicalFloor()).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(policyProvenance().clinical_floor.source).toBe("absent");
    });
    it("a cached file that is not the pinned artifact is absence", async () => {
        writePolicyCache(shaOf("junk"), Buffer.from("junk"));
        expect(await getClinicalFloorPolicy({})).toBeNull();
    });
});
