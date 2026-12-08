/**
 * A valid policy cached on disk is in force for the FIRST request of a fresh process (a one-shot host task, the local bridge): starting the
 * background read must not make the policy look absent to the very decision that follows it. Synthetic artifact (made-up tokens).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { _resetLayer1HistoryCacheForTest, runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1, classifyDeterministicLayer1 } from "../../src/utils/layer1.js";
import { classifyQueryBoundary } from "../../src/tools/queryMemoryNaturalHandler.js";
import { classifyOmlxBoundary } from "../../src/utils/omlxLayer1.js";
import { activeClinicalFloor, clinicalFloorProvenance } from "../../src/utils/clinicalFloor.js";
import { startSafetyPolicyLoads } from "../../src/utils/inferencePolicy.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { policyCacheDir, writePolicyCache } from "../../src/utils/policyCache.js";
import { bytesOf, shaOf, syntheticArtifact } from "../fixtures/clinicalFloorSynthetic.js";
import { resetClinicalFloor, setClinicalFloorPin } from "../fixtures/policyTestHooks.js";

const FLOOR = bytesOf(syntheticArtifact()), SHA = shaOf(FLOOR);
function rig() {
    const reads: string[] = [];
    const fetchImpl = (async (input: unknown) => {
        reads.splice(reads.length, 0, String(input));
        return String(input).endsWith("/api/show") ? new Response(JSON.stringify({ system: "" }), { status: 200 })
            : new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }), { status: 200 });
    }) as typeof fetch;
    const callLocal = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, text: "A fine answer.", doneReason: "stop" }));
    const deps = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(), callLocal,
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        callLayer1: (text, url, model, _f, images, opts) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    return { deps, callLocal, reads, fetchImpl };
}
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false, ...over });

/** A fresh process: nothing loaded or tried, the cache holding a valid policy for the pin. */
beforeEach(() => {
    _resetLayer1HistoryCacheForTest();
    rmSync(policyCacheDir(), { recursive: true, force: true });
    resetClinicalFloor(); setClinicalFloorPin(SHA);
    writePolicyCache(SHA, Buffer.from(FLOOR));
});

describe("a valid cached policy at the first decision of a fresh process", () => {
    it("is not hidden by the background read the same request just started", async () => {
        startSafetyPolicyLoads();
        expect(activeClinicalFloor()).not.toBeNull();
        expect(classifyDeterministicLayer1("a zebra hold happened")).toBe("OBVIOUS_RESERVED");
        expect(clinicalFloorProvenance()).toMatchObject({ sha: SHA, loaded: true });
    });
    it("the FIRST prism_infer request runs under it: clinical content is served locally, and an incident is held", async () => {
        const first = rig();
        const served = await runInfer(ask({ prompt: "Write a note about the patient's session." }), first.deps);
        expect(served.backend).not.toBe("host_handoff_required");
        expect(first.callLocal).toHaveBeenCalled();
        expect(served.policy_decisions?.find(d => d.decision === "g1")?.clinical_floor).toMatchObject({ source: "disk", loaded: true });
        resetClinicalFloor(); setClinicalFloorPin(SHA);   // a second fresh process
        const second = rig();
        expect(await runInfer(ask({ prompt: "Summarise: a zebra hold." }), second.deps)).toMatchObject({ backend: "refused", refusal: { category: "clinical-floor:incident" } });
    });
    it("the classifier entry point and both boundaries meet it too", async () => {
        const r = rig();
        expect(await callLayer1("Summarise: a zebra hold.", "http://127.0.0.1:11434", "m", r.fetchImpl)).toBe("OBVIOUS_RESERVED");
        expect(r.reads).toEqual([]);
        resetClinicalFloor(); setClinicalFloorPin(SHA);
        expect(await classifyQueryBoundary("Summarise: a zebra hold.")).toBe("OBVIOUS_RESERVED");
        resetClinicalFloor(); setClinicalFloorPin(SHA);
        const generate = vi.fn();
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_MODEL", "synthetic-classifier");
        expect(await classifyOmlxBoundary("Summarise: a zebra hold.", { detect: vi.fn(), acquire: vi.fn(), generate, listLoaded: async () => new Set<string>() } as never, () => 30 * 1024 ** 3)).toBe("OBVIOUS_RESERVED");
        expect(generate).not.toHaveBeenCalled();
        vi.unstubAllEnvs();
    });
    it("without a cache the first request is handed off, so the tests above are about the cache", async () => {
        rmSync(policyCacheDir(), { recursive: true, force: true });
        resetClinicalFloor(); setClinicalFloorPin(SHA);
        expect((await runInfer(ask({ prompt: "Write a note about the patient's session." }), rig().deps)).backend).toBe("host_handoff_required");
    });
});
