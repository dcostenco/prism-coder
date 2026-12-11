/** The loader for the pinned SAFETY policies (clinical floor, classifier addenda), with a portal configured. */
import { resetClinicalFloor, setClinicalFloorPin, resetClassifierAddenda, setClassifierAddendaPin, resetSafetyLoaders } from "../fixtures/policyTestHooks.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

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

import { clearInferencePolicies, getClassifierAddendaPolicy, getClinicalFloorPolicy, policyProvenance } from "../../src/utils/inferencePolicy.js";
import { activeClinicalFloor } from "../../src/utils/clinicalFloor.js";
import { activeClassifierAddenda } from "../../src/utils/classifierAddenda.js";
import { policyCacheDir, readPolicyCache } from "../../src/utils/policyCache.js";
import { CLINICAL_FLOOR_POLICY_SHA256, CLASSIFIER_ADDENDA_POLICY_SHA256 } from "../../src/utils/policyPins.js";
import { bytesOf, shaOf, syntheticArtifact } from "../fixtures/clinicalFloorSynthetic.js";

const FLOOR = bytesOf(syntheticArtifact()), FLOOR_SHA = shaOf(FLOOR);
const ADDENDA = JSON.stringify({ schema: 1, evaluator: "classifier-addenda/1", addenda: { "synthetic-listed-model": "Synthetic addendum text." } });
const ADDENDA_SHA = shaOf(ADDENDA);

beforeEach(async () => {
    vi.clearAllMocks();
    rmSync(policyCacheDir(), { recursive: true, force: true });
    resetClinicalFloor(); resetClassifierAddenda(); await resetSafetyLoaders();
    setClinicalFloorPin(FLOOR_SHA); setClassifierAddendaPin(ADDENDA_SHA);
    mockGetSynaluxJwt.mockResolvedValue("jwt-current");
});

const served = (body: string) => vi.fn(async () => new Response(body, { status: 200 }));

// Point this at portal/src/config/prism/inference-policy in the private portal checkout for release verification.
const artifactDir = process.env.PRISM_TEST_PORTAL_POLICY_DIR;
describe.skipIf(!artifactDir)("loading the released portal artifacts", () => {
    it.each([
        { kind: "clinical_floor", file: "clinical-floor-v1.json", sha: CLINICAL_FLOOR_POLICY_SHA256, load: getClinicalFloorPolicy, active: activeClinicalFloor },
        { kind: "classifier_addenda", file: "classifier-addenda-v1.json", sha: CLASSIFIER_ADDENDA_POLICY_SHA256, load: getClassifierAddendaPolicy, active: activeClassifierAddenda },
    ] as const)("fetches, verifies, and caches $kind under its release pin", async ({ kind, file, sha, load, active }) => {
        resetClinicalFloor(); resetClassifierAddenda();
        // The portal serves JSON.stringify of the parsed source file.
        const bytes = JSON.stringify(JSON.parse(readFileSync(join(artifactDir!, file), "utf8")));
        expect(shaOf(bytes)).toBe(sha);
        const fetchMock = served(bytes);
        const policy = await load({ fetchImpl: fetchMock as unknown as typeof fetch });
        expect(policy === null).toBe(false);
        expect(active() === policy).toBe(true);
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${PORTAL}/api/v1/prism/inference-policy/${sha}`, expect.objectContaining({
            method: "GET", redirect: "error", headers: { Authorization: "Bearer jwt-current", Accept: "application/json" },
        }));
        expect(readPolicyCache(sha)?.equals(Buffer.from(bytes))).toBe(true);
        expect(policyProvenance()[kind]).toEqual({ sha, source: "network", loaded: true });
    });
});

describe("loader rejection and cache-only behavior under test pins", () => {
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
        setClinicalFloorPin(shaOf(bytes));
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
});

describe("sign-in and sign-out never drop the safety policy", () => {
    it("clearInferencePolicies keeps a network-loaded floor in memory, and a disk-loaded one on disk", async () => {
        await getClinicalFloorPolicy({ fetchImpl: served(FLOOR) as unknown as typeof fetch });
        await getClassifierAddendaPolicy({ fetchImpl: served(ADDENDA) as unknown as typeof fetch });
        clearInferencePolicies();
        expect(activeClinicalFloor()).not.toBeNull();
        expect(Object.keys(activeClassifierAddenda())).toHaveLength(1);
        // a fresh process (an empty slot) finds it again from disk, with no network at all
        resetClinicalFloor(); setClinicalFloorPin(FLOOR_SHA);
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
    it("reports both release pins as absent before either artifact is loaded", () => {
        resetClinicalFloor(); resetClassifierAddenda();
        const p = policyProvenance();
        expect(Object.keys(p).sort()).toEqual(["answer_check", "classifier_addenda", "classifier_input", "clinical_floor", "second_read"]);
        expect(p.clinical_floor).toEqual({ sha: CLINICAL_FLOOR_POLICY_SHA256, source: "absent", loaded: false });
        expect(p.classifier_addenda).toEqual({ sha: CLASSIFIER_ADDENDA_POLICY_SHA256, source: "absent", loaded: false });
    });
});
