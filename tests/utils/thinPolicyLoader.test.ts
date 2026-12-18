/**
 * Thin client, commit A: the policy kinds this release reads from Synalux instead of carrying them. Synthetic artifacts stand in for the
 * real ones, which are not public. Covers: acceptance (evaluator, version, exact fields, canonical bytes, size, pin), the routing feature's
 * authorization lifecycle (downgrade, denial then offline reuse in one process, an account switch during a pending fetch, transient failure
 * keeping the last known), free-account safety, and the per-operation policy snapshot.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "crypto";
import { readFileSync, rmSync } from "fs";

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
    THIN_KINDS, parseThinArtifact, getRoutingFeaturePolicy, getThinSafetyPolicy, applyEntitlementsToPolicies, capturePolicySnapshot,
    clearInferencePolicies, effectivePolicyKey, _thinSafetySlotForTest, _thinSafetyLoadForTest, _routingFeatureLoadForTest, type ThinKindName,
} from "../../src/utils/inferencePolicy.js";
import { policyCacheDir, policySlotTestHooks } from "../../src/utils/policyCache.js";
import { syntheticBehaviourProtocol, syntheticLayer1Rules, syntheticSafetyGate } from "../fixtures/thinPolicySyntheticData.js";
import { syntheticDecisionEnvelope } from "../fixtures/syntheticDecisionModule.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** A synthetic artifact for a kind: the full synthetic one for a kind whose evaluator checks its contents, else its evaluator and version
 *  with every field present as a placeholder. */
const fixtureJson = (name: string) => (): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../fixtures/${name}.synthetic.json`, import.meta.url), "utf8"));
const FULL: Partial<Record<ThinKindName, () => Record<string, unknown>>> = { layer1_rules: syntheticLayer1Rules, safety_gate: syntheticSafetyGate, behaviour_protocol: syntheticBehaviourProtocol,
    routing_safety: fixtureJson("routing-safety"), model_catalogue: fixtureJson("model-catalogue"), routing_feature: fixtureJson("routing-feature"),
    decision_module: () => syntheticDecisionEnvelope() };
const synthetic = (kind: ThinKindName, edit: (a: Record<string, unknown>) => void = () => {}) => {
    const k = THIN_KINDS[kind];
    const a: Record<string, unknown> = FULL[kind]?.() ?? {};
    if (!FULL[kind]) for (const f of k.fields) a[f] = f === "evaluator" ? k.evaluator : f === "version" ? k.version : { synthetic: true };
    edit(a);
    const bytes = JSON.stringify(a);
    return { bytes, h: sha(bytes) };
};

describe("loadDecisions: a fresh process with nothing cached", () => {
    it("asks the portal for the module (bounded) and imports it before the operation's first decision", async () => {
        const { loadDecisions } = await import("../../src/utils/inferencePolicy.js");
        const { _setImportedDecisionModuleForTest, importedDecisionModule } = await import("../../src/utils/decisionModule.js");
        const { thinSlots } = await import("../../src/utils/thinPolicy.js");
        const { ensureSyntheticDecisions } = await import("../fixtures/syntheticDecisionModule.js");
        const { unloadThinPolicy } = await import("../fixtures/thinPolicySynthetic.js");
        mockGetSynaluxJwt.mockResolvedValue("jwt-current");
        unloadThinPolicy("decision_module");
        _setImportedDecisionModuleForTest(null);
        rmSync(policyCacheDir(), { recursive: true, force: true });
        const bytes = JSON.stringify(syntheticDecisionEnvelope());
        const fetchImpl = vi.fn(async () => new Response(bytes, { status: 200 }));
        try {
            await loadDecisions({ fetchImpl: fetchImpl as unknown as typeof fetch });
            expect(fetchImpl).toHaveBeenCalled();
            expect(importedDecisionModule(thinSlots.decision_module.pinSha())).not.toBeNull();
        } finally { ensureSyntheticDecisions(); }
    });

    it("an older portal that does not serve the module: the operation hands off, the portal is not asked again within the hour, and the module loads once it is served", async () => {
        const { loadDecisions, missingMandatoryKinds, SAFETY_UNSERVED_BACKOFF_MS } = await import("../../src/utils/inferencePolicy.js");
        const { _setImportedDecisionModuleForTest, importedDecisionModule } = await import("../../src/utils/decisionModule.js");
        const { thinSlots, activePolicySnapshot } = await import("../../src/utils/thinPolicy.js");
        const { ensureSyntheticDecisions } = await import("../fixtures/syntheticDecisionModule.js");
        const { unloadThinPolicy } = await import("../fixtures/thinPolicySynthetic.js");
        mockGetSynaluxJwt.mockResolvedValue("jwt-current");
        unloadThinPolicy("decision_module");
        _setImportedDecisionModuleForTest(null);
        rmSync(policyCacheDir(), { recursive: true, force: true });
        policySlotTestHooks(_thinSafetyLoadForTest("decision_module")).reset();
        vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(1_000_000);
        const older = vi.fn(async () => new Response("not found", { status: 404 }));
        try {
            await loadDecisions({ fetchImpl: older as unknown as typeof fetch });
            expect(older).toHaveBeenCalled();
            expect(missingMandatoryKinds(activePolicySnapshot())).toContain("decision_module");
            const asked = older.mock.calls.length;
            await loadDecisions({ fetchImpl: older as unknown as typeof fetch });
            expect(older.mock.calls.length).toBe(asked);
            vi.setSystemTime(1_000_000 + SAFETY_UNSERVED_BACKOFF_MS + 1);
            const bytes = JSON.stringify(syntheticDecisionEnvelope());
            const served = vi.fn(async () => new Response(bytes, { status: 200 }));
            await loadDecisions({ fetchImpl: served as unknown as typeof fetch });
            expect(served).toHaveBeenCalled();
            expect(importedDecisionModule(thinSlots.decision_module.pinSha())).not.toBeNull();
        } finally {
            vi.useRealTimers();
            policySlotTestHooks(_thinSafetyLoadForTest("decision_module")).reset();
            ensureSyntheticDecisions();
        }
    });
});

describe("parseThinArtifact", () => {
    for (const kind of Object.keys(THIN_KINDS) as ThinKindName[]) {
        it(`${kind}: accepts its canonical artifact, deep-frozen`, () => {
            const { bytes, h } = synthetic(kind);
            const a = parseThinArtifact(kind, bytes, h, h);
            expect(a?.evaluator).toBe(THIN_KINDS[kind].evaluator);
            expect(Object.isFrozen(a)).toBe(true);
            expect(Object.isFrozen(a?.version === undefined ? null : (a as Record<string, unknown>)[THIN_KINDS[kind].fields.find(f => f !== "evaluator" && f !== "version")!])).toBe(true);
        });
        it(`${kind}: anything else is absent`, () => {
            const reject = (bytes: string, h = sha(bytes), expect_ = h) => expect(parseThinArtifact(kind, bytes, h, expect_)).toBeNull();
            reject(synthetic(kind, a => { a.evaluator = "other/1"; }).bytes);
            reject(synthetic(kind, a => { a.version = 99; }).bytes);
            reject(synthetic(kind, a => { a.extra = 1; }).bytes);
            reject(synthetic(kind, a => { delete a[THIN_KINDS[kind].fields.find(f => f !== "evaluator" && f !== "version")!]; }).bytes);
            const { bytes, h } = synthetic(kind);
            reject(JSON.stringify(JSON.parse(bytes), null, 1));                     // not the canonical bytes
            reject(bytes, h, sha("another pin"));                                   // not the expected pin
            reject(synthetic(kind, a => { a.evaluator = THIN_KINDS[kind].evaluator + " ".repeat(70_000); }).bytes);   // another evaluator, and oversize
            const big = synthetic(kind, a => { a.padding = "x".repeat((THIN_KINDS[kind].maxBytes ?? 64 * 1024) + 1); delete a.padding; a[THIN_KINDS[kind].fields.find(f => f !== "evaluator" && f !== "version")!] = "x".repeat((THIN_KINDS[kind].maxBytes ?? 64 * 1024) + 1); });
            reject(big.bytes);                                                      // over this kind's limit
            reject("[]");
            reject("not json");
        });
    }
    it("by default accepts only the release pin", () => {
        const { bytes, h } = synthetic("routing_feature", a => { a.extra_marker = 1; delete a.extra_marker; (a.task_router as Record<string, unknown>).zz_unrelated = 1; });
        expect(parseThinArtifact("routing_feature", bytes, h)).toBeNull();
    });
});

describe("the routing feature: authorization lifecycle", () => {
    const { bytes: FEATURE, h: FEATURE_SHA } = synthetic("routing_feature");
    let fetchMock: ReturnType<typeof vi.fn>;
    beforeEach(() => {
        vi.clearAllMocks();
        clearInferencePolicies();
        mockGetSynaluxJwt.mockResolvedValue("jwt-current");
        fetchMock = vi.fn(async () => new Response(FEATURE, { status: 200 }));
    });
    const load = (extra: Record<string, unknown> = {}) => getRoutingFeaturePolicy({ fetchImpl: fetchMock as unknown as typeof fetch, expectSha256: FEATURE_SHA, ...extra });

    it("loads by its hash and is held in memory", async () => {
        expect((await load())?.evaluator).toBe("routing-feature/1");
        expect(fetchMock.mock.calls[0][0]).toBe(`${PORTAL}/api/v1/prism/inference-policy/${FEATURE_SHA}`);
        expect((await load({ cacheOnly: true }))?.evaluator).toBe("routing-feature/1");
    });
    it("a downgrade (a real entitlement answer without multi-turn) drops it before the next operation; with multi-turn it stays", async () => {
        await load();
        applyEntitlementsToPolicies({ permissions: { routing_feature: true, plan_policies: true } });
        expect(await load({ cacheOnly: true })).not.toBeNull();
        applyEntitlementsToPolicies({ permissions: { routing_feature: false, plan_policies: false } });
        expect(await load({ cacheOnly: true })).toBeNull();
        expect(capturePolicySnapshot().routing_feature).toBeNull();
    });
    it("denial, then offline reuse in the same process: nothing stale is used", async () => {
        await load();
        applyEntitlementsToPolicies({ permissions: { routing_feature: false, plan_policies: false } });          // the denial
        fetchMock.mockImplementation(async () => { throw new TypeError("offline"); });
        expect(await load()).toBeNull();                                          // offline: no reuse of the dropped artifact
        expect(capturePolicySnapshot().routing_feature).toBeNull();
    });
    it("is kept on disk: after a restart with no connection it is still there (local first)", async () => {
        vi.stubEnv("PRISM_SYNALUX_API_KEY", "synalux_sk_<account-a>");
        await load();
        policySlotTestHooks(_routingFeatureLoadForTest()).hold!(null);             // a new process: nothing in memory
        fetchMock.mockImplementation(async () => { throw new TypeError("offline"); });
        expect((await load())?.evaluator).toBe("routing-feature/1");
        expect(fetchMock).toHaveBeenCalledTimes(1);                                // the restart read the disk, not the portal
    });
    it("is this account's only: another account on the same device never reads it", async () => {
        vi.stubEnv("PRISM_SYNALUX_API_KEY", "synalux_sk_<account-a>");
        await load();
        policySlotTestHooks(_routingFeatureLoadForTest()).hold!(null);
        vi.stubEnv("PRISM_SYNALUX_API_KEY", "synalux_sk_<account-b>");                 // another account, no portal now
        fetchMock.mockImplementation(async () => { throw new TypeError("offline"); });
        expect(await load()).toBeNull();
        vi.unstubAllEnvs();
    });
    it("a denial is kept even when the copy cannot be removed", async () => {
        const { writePolicyCache } = await import("../../src/utils/policyCache.js");
        vi.stubEnv("PRISM_SYNALUX_API_KEY", "synalux_sk_<account-a>");
        await load();
        applyEntitlementsToPolicies({ permissions: { routing_feature: false, plan_policies: false } });
        writePolicyCache(FEATURE_SHA, Buffer.from(FEATURE));                         // as if the removal had failed
        policySlotTestHooks(_routingFeatureLoadForTest()).hold!(null);
        fetchMock.mockImplementation(async () => { throw new TypeError("offline"); });
        expect(await load()).toBeNull();
        vi.unstubAllEnvs();
    });
    it("a denial or an account change removes the disk copy too", async () => {
        vi.stubEnv("PRISM_SYNALUX_API_KEY", "synalux_sk_<account-a>");
        await load();
        applyEntitlementsToPolicies({ permissions: { routing_feature: false, plan_policies: false } });
        policySlotTestHooks(_routingFeatureLoadForTest()).hold!(null);
        fetchMock.mockImplementation(async () => { throw new TypeError("offline"); });
        expect(await load()).toBeNull();
        fetchMock.mockImplementation(async () => new Response(FEATURE, { status: 200 }));
        clearInferencePolicies();
        await load();
        clearInferencePolicies();                                                  // sign-out or another account
        policySlotTestHooks(_routingFeatureLoadForTest()).hold!(null);
        fetchMock.mockImplementation(async () => { throw new TypeError("offline"); });
        expect(await load()).toBeNull();
    });
    it("the portal's 403 is no policy", async () => {
        fetchMock.mockImplementation(async () => new Response("{}", { status: 403 }));
        expect(await load()).toBeNull();
    });
    it("an account switch during a pending fetch: the late answer is not kept", async () => {
        let release!: () => void;
        fetchMock.mockImplementation(() => new Promise<Response>(resolve => { release = () => resolve(new Response(FEATURE, { status: 200 })); }));
        const pending = load();
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
        clearInferencePolicies();                                                 // the account changed
        release();
        await pending;
        expect(await load({ cacheOnly: true })).toBeNull();
    });
});

describe("safety kinds", () => {
    const { bytes: GATE, h: GATE_SHA } = synthetic("safety_gate");
    beforeEach(() => {
        vi.clearAllMocks();
        rmSync(policyCacheDir(), { recursive: true, force: true });
        clearInferencePolicies();
        policySlotTestHooks(_thinSafetyLoadForTest("safety_gate")).reset();      // the loader's backoff
        policySlotTestHooks(_thinSafetySlotForTest("safety_gate")).setPin!(GATE_SHA);
        mockGetSynaluxJwt.mockResolvedValue("jwt-current");
    });

    it("a free account gets safety: a downgrade or account change never drops it", async () => {
        const fetchMock = vi.fn(async () => new Response(GATE, { status: 200 }));
        expect((await getThinSafetyPolicy("safety_gate", { fetchImpl: fetchMock as unknown as typeof fetch }))?.evaluator).toBe("safety-gate/1");
        applyEntitlementsToPolicies({ permissions: { routing_feature: false, plan_policies: false } });          // a free or downgraded plan
        clearInferencePolicies();                                                 // and an account change
        expect(capturePolicySnapshot().safety_gate?.evaluator).toBe("safety-gate/1");
    });
});

describe("one snapshot per operation", () => {
    const { bytes: FEATURE, h: FEATURE_SHA } = synthetic("routing_feature");
    beforeEach(() => { vi.clearAllMocks(); clearInferencePolicies(); mockGetSynaluxJwt.mockResolvedValue("jwt-current"); });

    it("a load that lands mid-operation changes the next snapshot, never the one already taken; the cache key follows the policy", async () => {
        const before = capturePolicySnapshot();
        const keyBefore = effectivePolicyKey();
        expect(Object.isFrozen(before)).toBe(true);
        await getRoutingFeaturePolicy({ fetchImpl: (async () => new Response(FEATURE, { status: 200 })) as unknown as typeof fetch, expectSha256: FEATURE_SHA });
        expect(before.routing_feature).toBeNull();                               // the operation in progress keeps its policy
        expect(capturePolicySnapshot().routing_feature?.evaluator).toBe("routing-feature/1");
        expect(capturePolicySnapshot().key).not.toBe(before.key);
        expect(effectivePolicyKey()).not.toBe(keyBefore);                          // a verdict remembered under the old policy is not reused
    });
    it("the held policies are in the snapshot too: a clinical floor landing mid-operation is for the next one, and a plan policy is not fetched", async () => {
        const { withPolicySnapshot, getSecondReadPolicy } = await import("../../src/utils/inferencePolicy.js");
        const { activeClinicalFloor, clinicalFloorProvenance } = await import("../../src/utils/clinicalFloor.js");
        const { policyProvenance } = await import("../../src/utils/inferencePolicy.js");
        const { loadSyntheticFloor, unloadFloor } = await import("../fixtures/clinicalFloorSynthetic.js");
        unloadFloor();
        const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
        try {
            await withPolicySnapshot(async () => {
                const key = effectivePolicyKey();
                expect(loadSyntheticFloor().loaded).toBe(true);                     // lands while the operation runs
                expect(activeClinicalFloor()).toBeNull();
                // What the result reports is what the operation used: absent, not the floor that has loaded since.
                expect(clinicalFloorProvenance().loaded).toBe(false);
                expect(policyProvenance().clinical_floor.loaded).toBe(false);
                expect(effectivePolicyKey()).toBe(key);                             // both history-cache lookups keep one key
                expect(await getSecondReadPolicy({ fetchImpl: fetchImpl as unknown as typeof fetch })).toBeNull();
            });
            expect(fetchImpl).not.toHaveBeenCalled();
            await withPolicySnapshot(async () => { expect(activeClinicalFloor()).not.toBeNull(); expect(clinicalFloorProvenance().loaded).toBe(true); });
        } finally { loadSyntheticFloor(); }   // back to the shipped state
    });
});
