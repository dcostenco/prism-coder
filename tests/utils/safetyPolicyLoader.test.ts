/** The loader for the pinned SAFETY policies (clinical floor, classifier addenda), with a portal configured. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

const { PORTAL, mockGetSynaluxJwt, mockInvalidateSynaluxJwt } = vi.hoisted(() => ({
    PORTAL: "https://portal.test",
    mockGetSynaluxJwt: vi.fn<() => Promise<string | null>>(),
    mockInvalidateSynaluxJwt: vi.fn(),
}));
vi.mock("../../src/config.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/config.js")>();
    return { ...actual, PRISM_SYNALUX_BASE_URL: PORTAL, SYNALUX_CONFIGURED: true };
});
vi.mock("../../src/utils/synaluxJwt.js", () => ({ getSynaluxJwt: mockGetSynaluxJwt, invalidateSynaluxJwt: mockInvalidateSynaluxJwt }));

import {
    _resetSafetyPoliciesForTest, clearInferencePolicies, getClassifierAddendaPolicy, getClinicalFloorPolicy, policyProvenance,
} from "../../src/utils/inferencePolicy.js";
import { _resetClinicalFloorForTest, _setClinicalFloorPinForTest, activeClinicalFloor, evaluateClinicalFloor } from "../../src/utils/clinicalFloor.js";
import { _resetClassifierAddendaForTest, _setClassifierAddendaPinForTest, activeClassifierAddenda } from "../../src/utils/classifierAddenda.js";
import { policyCacheDir, readPolicyCache } from "../../src/utils/policyCache.js";
import { CLINICAL_FLOOR_POLICY_SHA256, CLASSIFIER_ADDENDA_POLICY_SHA256 } from "../../src/utils/policyPins.js";
import { bytesOf, shaOf, syntheticArtifact } from "../fixtures/clinicalFloorSynthetic.js";

const FLOOR = bytesOf(syntheticArtifact()), FLOOR_SHA = shaOf(FLOOR);
const ADDENDA = JSON.stringify({ schema: 1, evaluator: "classifier-addenda/1", addenda: { "synthetic-listed-model": "Synthetic addendum text." } });
const ADDENDA_SHA = shaOf(ADDENDA);

beforeEach(() => {
    vi.clearAllMocks();
    rmSync(policyCacheDir(), { recursive: true, force: true });
    _resetClinicalFloorForTest(); _resetClassifierAddendaForTest(); _resetSafetyPoliciesForTest();
    _setClinicalFloorPinForTest(FLOOR_SHA); _setClassifierAddendaPinForTest(ADDENDA_SHA);
    mockGetSynaluxJwt.mockResolvedValue("jwt-current");
});

const served = (body: string) => vi.fn(async () => new Response(body, { status: 200 }));

describe("loading a pinned safety policy from the portal", () => {
    it("fetches by hash with bearer auth and no redirects, verifies, holds it, and WRITES it to the disk cache", async () => {
        const fetchMock = served(FLOOR);
        const policy = await getClinicalFloorPolicy({ fetchImpl: fetchMock as unknown as typeof fetch });
        expect(policy).not.toBeNull();
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(`${PORTAL}/api/v1/prism/inference-policy/${FLOOR_SHA}`);
        expect(init).toMatchObject({ method: "GET", redirect: "error", headers: { Authorization: "Bearer jwt-current" } });
        expect(readPolicyCache(FLOOR_SHA)?.toString("utf8")).toBe(FLOOR);
        expect(policyProvenance().clinical_floor).toEqual({ sha: FLOOR_SHA, source: "network", loaded: true });
        expect(evaluateClinicalFloor("a zebra hold").refuse?.group).toBe("incident");
    });
    it("bytes that are not the pinned artifact are no policy, are not cached, and are not retried at once", async () => {
        const fetchMock = served(FLOOR.replace("zebra hold", "zebra holds"));
        expect(await getClinicalFloorPolicy({ fetchImpl: fetchMock as unknown as typeof fetch })).toBeNull();
        expect(readPolicyCache(FLOOR_SHA)).toBeNull();
        expect(activeClinicalFloor()).toBeNull();
        expect(await getClinicalFloorPolicy({ fetchImpl: fetchMock as unknown as typeof fetch })).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    it("an artifact whose self-test fails is not loaded and not cached, even with the right hash", async () => {
        const a = syntheticArtifact();
        a.clinical_floor.self_test.must_hold[0].text = "nothing here";
        const bytes = bytesOf(a);
        _setClinicalFloorPinForTest(shaOf(bytes));
        expect(await getClinicalFloorPolicy({ fetchImpl: served(bytes) as unknown as typeof fetch })).toBeNull();
        expect(readPolicyCache(shaOf(bytes))).toBeNull();
    });
    it("a denial or failure is absence; the portal is not hammered", async () => {
        const fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));
        expect(await getClinicalFloorPolicy({ fetchImpl: fetchMock as unknown as typeof fetch })).toBeNull();
        expect(await getClinicalFloorPolicy({ fetchImpl: fetchMock as unknown as typeof fetch })).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(policyProvenance().clinical_floor.source).toBe("absent");
    });
    it("a cache-only request never touches the network or the token", async () => {
        const fetchMock = served(FLOOR);
        expect(await getClinicalFloorPolicy({ cacheOnly: true, fetchImpl: fetchMock as unknown as typeof fetch })).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockGetSynaluxJwt).not.toHaveBeenCalled();
    });
    it("loads the classifier-addenda table the same way, and replaces nothing but the compiled table", async () => {
        expect(Object.keys(activeClassifierAddenda())).toEqual([]);
        const table = await getClassifierAddendaPolicy({ fetchImpl: served(ADDENDA) as unknown as typeof fetch });
        expect(table).toEqual({ "synthetic-listed-model": "Synthetic addendum text." });
        expect(activeClassifierAddenda()["synthetic-listed-model"]).toBe("Synthetic addendum text.");
        expect(readPolicyCache(ADDENDA_SHA)).not.toBeNull();
        expect(policyProvenance().classifier_addenda.source).toBe("network");
    });
});

describe("sign-in and sign-out never drop the safety policy", () => {
    it("clearInferencePolicies keeps a network-loaded floor in memory, and a disk-loaded one on disk", async () => {
        await getClinicalFloorPolicy({ fetchImpl: served(FLOOR) as unknown as typeof fetch });
        await getClassifierAddendaPolicy({ fetchImpl: served(ADDENDA) as unknown as typeof fetch });
        clearInferencePolicies();
        expect(activeClinicalFloor()).not.toBeNull();
        expect(Object.keys(activeClassifierAddenda())).toHaveLength(1);
        // a fresh process (an empty slot) finds it again from disk, with no network at all
        _resetClinicalFloorForTest(); _setClinicalFloorPinForTest(FLOOR_SHA);
        expect(activeClinicalFloor()).not.toBeNull();
        expect(policyProvenance().clinical_floor.source).toBe("disk");
        clearInferencePolicies();
        expect(policyProvenance().clinical_floor).toEqual({ sha: FLOOR_SHA, source: "disk", loaded: true });
    });
    it("the account-scoped policies are still dropped", async () => {
        const { getSecondReadPolicy } = await import("../../src/utils/inferencePolicy.js");
        expect(await getSecondReadPolicy({ cacheOnly: true })).toBeNull();
        clearInferencePolicies();
        expect(policyProvenance().second_read.loaded).toBe(false);
    });
});

describe("provenance", () => {
    it("names every pin; the two unshipped pins are the release pins, absent", () => {
        _resetClinicalFloorForTest(); _resetClassifierAddendaForTest();
        const p = policyProvenance();
        expect(Object.keys(p).sort()).toEqual(["answer_check", "classifier_addenda", "classifier_input", "clinical_floor", "second_read"]);
        expect(p.clinical_floor).toEqual({ sha: CLINICAL_FLOOR_POLICY_SHA256, source: "absent", loaded: false });
        expect(p.classifier_addenda).toEqual({ sha: CLASSIFIER_ADDENDA_POLICY_SHA256, source: "absent", loaded: false });
    });
});
