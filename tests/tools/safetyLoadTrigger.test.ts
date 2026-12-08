/**
 * The safety policies are loaded in production: a request starts the background loads (disk cache first, then the portal) BEFORE G1 decides,
 * and never waits for them. With a portal that serves the policy, the first clinical request is handed off (absent at its decision) and the
 * next one runs locally under the loaded policy. Synthetic artifact (made-up tokens).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

const { PORTAL, jwt } = vi.hoisted(() => ({ PORTAL: "https://portal.test", jwt: vi.fn<() => Promise<string | null>>() }));
vi.mock("../../src/config.js", async importOriginal => ({ ...await importOriginal<typeof import("../../src/config.js")>(), PRISM_SYNALUX_BASE_URL: PORTAL, SYNALUX_CONFIGURED: true }));
vi.mock("../../src/utils/synaluxJwt.js", () => ({ getSynaluxJwt: jwt, invalidateSynaluxJwt: vi.fn() }));

import { _resetLayer1HistoryCacheForTest, runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { awaitSafetyPolicies } from "../../src/utils/inferencePolicy.js";
import { callLayer1 } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { policyCacheDir } from "../../src/utils/policyCache.js";
import { CLASSIFIER_ADDENDA_POLICY_SHA256, CLINICAL_FLOOR_POLICY_SHA256 } from "../../src/utils/policyPins.js";
import { resetClassifierAddenda, resetClinicalFloor, resetSafetyLoaders, setClinicalFloorPin } from "../fixtures/policyTestHooks.js";
import { bytesOf, shaOf, syntheticArtifact } from "../fixtures/clinicalFloorSynthetic.js";

function deps(): InferDeps {
    const fetchImpl = (async (input: unknown) => String(input).endsWith("/api/show")
        ? new Response(JSON.stringify({ system: "" }), { status: 200 })
        : new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }), { status: 200 })) as typeof fetch;
    return {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(),
        callLocal: vi.fn(async () => ({ ok: true as const, text: "A fine answer.", doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        callLayer1: (text, url, model, _f, images, opts) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
}
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false, ...over });

beforeEach(async () => {
    rmSync(policyCacheDir(), { recursive: true, force: true });
    resetClinicalFloor(); resetClassifierAddenda(); await resetSafetyLoaders();
    _resetLayer1HistoryCacheForTest();
    jwt.mockReset(); jwt.mockResolvedValue("jwt");
    vi.unstubAllGlobals();
});

describe("a request starts the background loads before it decides", () => {
    it("asks the portal for both pins (and for nothing else), once, and does not wait for the answer", async () => {
        const urls: string[] = [];
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
            if (!String(input).startsWith(PORTAL)) return new Response("{}", { status: 404 });
            urls.splice(urls.length, 0, String(input)); await gate; return new Response("{}", { status: 404 });
        }));
        const began = Date.now();
        const result = await runInfer(ask(), deps());   // returns while the loads are still in flight
        expect(result.backend).not.toBe("host_handoff_required");
        expect(Date.now() - began).toBeLessThan(5_000);
        expect(urls.sort()).toEqual([
            `${PORTAL}/api/v1/prism/inference-policy/${CLASSIFIER_ADDENDA_POLICY_SHA256}`, `${PORTAL}/api/v1/prism/inference-policy/${CLINICAL_FLOOR_POLICY_SHA256}`,
        ].sort());
        await runInfer(ask(), deps());
        expect(urls).toHaveLength(2);   // in flight: a second request does not ask again
        release();
        await awaitSafetyPolicies();
    });
    it("a clinical request finds the policy absent and is handed off; once the background load lands the next one runs locally, under the policy", async () => {
        const floor = bytesOf(syntheticArtifact()), floorSha = shaOf(floor);
        setClinicalFloorPin(floorSha);
        vi.stubGlobal("fetch", vi.fn(async (input: unknown) => String(input).endsWith(floorSha) ? new Response(floor, { status: 200 }) : new Response("{}", { status: 404 })));
        const clinical = ask({ prompt: "Write a note about the patient's session." });
        const first = await runInfer(clinical, deps());
        expect(first).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "clinical_floor_policy_absent" } });
        expect((await awaitSafetyPolicies()).clinical_floor).toEqual({ sha: floorSha, source: "network", loaded: true });
        const second = await runInfer(clinical, deps());
        expect(second.backend).not.toBe("host_handoff_required");
        expect(second.policy_decisions?.find(d => d.decision === "floor")?.clinical_floor).toMatchObject({ source: "network", loaded: true });
        // and the policy it loaded is the one that now holds natural phrasing
        expect(await runInfer(ask({ prompt: "Summarise: a zebra hold." }), deps())).toMatchObject({ backend: "refused", refusal: { category: "clinical-floor:incident" } });
    });
});
