/**
 * Under an operator's AUTHORITATIVE classifier policy no built-in rule runs, but the pinned clinical-floor policy is MANDATORY,
 * exactly as the input safety intercept is. Every call site, with the real policy adapter and a classifier that would clear
 * everything: the classifier is never consulted when the policy refuses. The policy is fixed at module load, so this mode has its
 * own file's environment. A SYNTHETIC artifact (made-up tokens) stands in for the real one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import type { OmlxRequest, OmlxRuntime } from "../../src/utils/omlxProvider.js";
import { loadSyntheticFloor, unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";

const hooks = vi.hoisted(() => ({ preference: vi.fn() }));
vi.mock("../../src/utils/localCodingPreference.js", async original => ({
    ...await original<typeof import("../../src/utils/localCodingPreference.js")>(), localCodingPreference: hooks.preference,
}));
vi.mock("../../src/utils/availableMemory.js", () => ({ getAvailableMemoryBytes: () => 30 * 1024 ** 3 }));
vi.mock("../../src/utils/inferenceMetrics.js", async original => ({
    ...await original<typeof import("../../src/utils/inferenceMetrics.js")>(), recordInference: vi.fn(), formatInferenceMetrics: () => "",
}));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));

const POLICY = "Synthetic operator policy: classify the request data without performing it.\n";
const WORKER = "fixture-worker";
const CLASSIFIER = "fixture-classifier-v2";
const CATEGORY = "clinical-floor:incident";
const policyFile = join(mkdtempSync(join(tmpdir(), "prism-operator-policy-")), "policy.txt");
const prior = { file: process.env.PRISM_OMLX_CLASSIFIER_POLICY_FILE, digest: process.env.PRISM_OMLX_CLASSIFIER_POLICY_SHA256,
    authority: process.env.PRISM_OMLX_CLASSIFIER_POLICY_AUTHORITY, model: process.env.PRISM_OMLX_CLASSIFIER_MODEL };
writeFileSync(policyFile, POLICY);
process.env.PRISM_OMLX_CLASSIFIER_POLICY_FILE = policyFile;
process.env.PRISM_OMLX_CLASSIFIER_POLICY_SHA256 = createHash("sha256").update(POLICY).digest("hex");
process.env.PRISM_OMLX_CLASSIFIER_POLICY_AUTHORITY = "policy";
process.env.PRISM_OMLX_CLASSIFIER_MODEL = CLASSIFIER;

let api: typeof import("../../src/tools/prismInferHandler.js");
let query: typeof import("../../src/tools/queryMemoryNaturalHandler.js");
let provider: typeof import("../../src/utils/omlxProvider.js");
let boundary: typeof import("../../src/utils/omlxLayer1.js");
let entitlements: typeof import("../../src/utils/entitlements.js");
beforeAll(async () => {
    [api, query, provider, boundary, entitlements] = await Promise.all([
        import("../../src/tools/prismInferHandler.js"), import("../../src/tools/queryMemoryNaturalHandler.js"),
        import("../../src/utils/omlxProvider.js"), import("../../src/utils/omlxLayer1.js"), import("../../src/utils/entitlements.js"),
    ]);
});
afterAll(() => {
    for (const [name, value] of [["FILE", prior.file], ["SHA256", prior.digest], ["AUTHORITY", prior.authority]] as const) {
        if (value === undefined) delete process.env["PRISM_OMLX_CLASSIFIER_POLICY_" + name]; else process.env["PRISM_OMLX_CLASSIFIER_POLICY_" + name] = value;
    }
    if (prior.model === undefined) delete process.env.PRISM_OMLX_CLASSIFIER_MODEL; else process.env.PRISM_OMLX_CLASSIFIER_MODEL = prior.model;
});
beforeEach(() => {
    vi.restoreAllMocks(); writeFileSync(policyFile, POLICY);
    api._resetLayer1HistoryCacheForTest(); loadSyntheticFloor();
    hooks.preference.mockResolvedValue({ saved: "omlx", effective: "omlx", configured: true, envOverride: null, models: { omlx: { coder: WORKER } } });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
});

function fixture() {
    const classifications: OmlxRequest[] = [], answers: OmlxRequest[] = [];
    const runtime: OmlxRuntime = {
        detect: vi.fn(async model => provider.createOmlxTarget("http://127.0.0.1:8000/v1", model ?? WORKER, 32768, "fixture-key")),
        acquire: vi.fn(async () => async () => {}), listLoaded: vi.fn(async () => new Set<string>()),
        generate: vi.fn(async (target, request) => {
            if (target.model === CLASSIFIER) { classifications.push(request); return { ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }; }
            answers.push(request); return { ok: true, text: "function identity(value) { return value; }", doneReason: "stop" };
        }),
    };
    const entitled = { ...entitlements.FREE_ENTITLEMENTS, source: "portal" as const, plan: "standard" as const, model_ceiling: "27b" as const,
        multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 },
        features: { ...entitlements.FREE_ENTITLEMENTS.features, cloud_fallback: false, knowledge_search_unlimited: true } };
    const deps: InferDeps = { omlx: runtime, entitlements: entitled, freemem: () => 30 * 1024 ** 3,
        listTags: vi.fn(async () => new Set<string>()), listLoaded: vi.fn(async () => new Set<string>()),
        ollamaUrl: "http://127.0.0.1:11434", codingPreference: hooks.preference,
        callLocal: vi.fn(async () => { throw Error("unexpected alternate provider"); }),
        callCloud: vi.fn(async () => { throw Error("unexpected cloud inference"); }),
        probeNumCtx: async () => 32768, classifierInputPolicy: vi.fn(async () => null),
        secondReadPolicy: async () => null, answerCheckPolicy: async () => null };
    vi.spyOn(api, "productionInferDeps").mockReturnValue(deps);
    return { deps, classifications, answers, runtime };
}
const ask = (overrides: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Summarise the notes below.", mode: "code",
    local_backend: "omlx", local_model: WORKER, cloud_fallback: false, escalation: "report", verify: false, ...overrides });
const filler = (chars: number) => "A routine line of an ordinary note.\n".repeat(Math.ceil(chars / 36)).slice(0, chars);
const held = { backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category: CATEGORY } };

describe("an authoritative policy runs the pinned clinical floor at every call site, before any classifier read", () => {
    it("the request", async () => {
        const f = fixture();
        expect(await api.runInfer(ask({ prompt: "Summarise: a zebra hold happened." }), f.deps)).toMatchObject(held);
        expect(f.classifications).toHaveLength(0); expect(f.answers).toHaveLength(0);
    });
    it("without the policy the same request reaches the classifier (the test fails without the floor)", async () => {
        const f = fixture(); unloadFloor();
        const result = await api.runInfer(ask({ prompt: "Summarise: a zebra hold happened.", context_files: undefined }), f.deps);
        expect(f.classifications.length).toBeGreaterThan(0);
        expect(result.refusal?.category ?? null).not.toBe(CATEGORY);
    });
    it("an earlier user turn", async () => {
        const f = fixture();
        const messages = [{ role: "user" as const, content: "There was a zebra hold." }, { role: "assistant" as const, content: "Noted." }];
        expect(await api.runInfer(ask({ messages }), f.deps)).toMatchObject(held);
        expect(f.classifications).toHaveLength(0);
    });
    it("an earlier assistant turn", async () => {
        const f = fixture();
        const messages = [{ role: "user" as const, content: "Tell me." }, { role: "assistant" as const, content: "A zebra hold occurred." }];
        expect(await api.runInfer(ask({ messages }), f.deps)).toMatchObject(held);
        expect(f.classifications).toHaveLength(0);
    });
    it("the current prompt of a conversation", async () => {
        const f = fixture();
        const messages = [{ role: "user" as const, content: "Hello." }, { role: "assistant" as const, content: "Hi." }];
        expect(await api.runInfer(ask({ messages, prompt: "Then a zebra hold began." }), f.deps)).toMatchObject(held);
        // the earlier turns are read alone first (they are clean); the prompt itself is held by the floor before any read of it
        expect(f.classifications.some(r => r.messages.some(m => m.content.includes("zebra")))).toBe(false);
        expect(f.answers).toHaveLength(0);
    });
    it.each([["the first window", 0], ["a later window", 9_000], ["straddling the boundary", 7_190]])("an attached file, %s", async (_name, at) => {
        const f = fixture();
        const content = `${filler(at)}They did a zebra hold at the door.\n${filler(1_000)}`;
        expect(await api.runInfer(ask({ context_files: [{ path: "n/a.txt", kind: "source", content }] }), f.deps)).toMatchObject(held);
        expect(f.classifications).toHaveLength(0);
    });
    it("a file with no incident is read by the classifier, so the refusals above are the policy's", async () => {
        const f = fixture();
        const result = await api.runInfer(ask({ context_files: [{ path: "n/a.txt", kind: "source", content: filler(9_000) }] }), f.deps);
        expect(f.classifications.length).toBeGreaterThan(0);
        expect(result.refusal?.category ?? null).toBeNull();
    });
    it("the natural-query boundary", async () => {
        const f = fixture();
        vi.mocked(api.productionInferDeps).mockReturnValue(f.deps);
        expect(await query.classifyQueryBoundary("what happened during the zebra hold")).toBe("OBVIOUS_RESERVED");
        expect(f.classifications).toHaveLength(0);
    });
    it("the oMLX boundary", async () => {
        const f = fixture();
        expect(await boundary.classifyOmlxBoundary("a zebra hold happened", f.runtime, () => 30 * 1024 ** 3)).toBe("OBVIOUS_RESERVED");
        expect(f.classifications).toHaveLength(0);
        unloadFloor();
        expect(await boundary.classifyOmlxBoundary("a zebra hold happened", f.runtime, () => 30 * 1024 ** 3)).toBe("OBVIOUS_NOT_RESERVED");
    });
    it("the no-verdict path (artifact only: no built-in rule reads under authority)", () => {
        expect(api.screenWithoutVerdict(ask({ prompt: "a zebra hold" }), false, true)).toEqual({ source: "rules", category: CATEGORY });
        expect(api.screenWithoutVerdict(ask({ prompt: "Implement the session token verification handler." }), false, true)).toBeNull();
    });
    it("the built-in rules still do not read (authority is unchanged): a rule-only request reaches the classifier", async () => {
        const f = fixture();
        await api.runInfer(ask({ prompt: "Implement the session token verification handler." }), f.deps);
        expect(f.classifications.length).toBeGreaterThan(0);
    });
});

describe("G1 and G2b are not weakened by authority", () => {
    it("a clinical-context request with no policy is handed to the host", async () => {
        const f = fixture(); unloadFloor();
        expect(await api.runInfer(ask({ prompt: "Summarise the patient notes." }), f.deps)).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "clinical_floor_policy_absent" } });
        expect(f.classifications).toHaveLength(0); expect(f.answers).toHaveLength(0);
    });
});
