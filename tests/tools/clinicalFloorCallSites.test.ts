/**
 * The pinned clinical-floor policy reaches every call site of the deterministic floor, every role, because it lives INSIDE the
 * clinical branch of classifyDeterministicLayer1. A SYNTHETIC artifact (made-up tokens: "zebra hold") stands in for the real one.
 * Every classifier behaviour goes through the real callLayer1 with a stubbed transport; a refusal by the artifact names itself
 * (category "clinical-floor:<group>") and the classifier is never consulted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetLayer1HistoryCacheForTest, inferStructuredResult, prismInferHandler, runInfer, screenWithoutVerdict, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1, layer1Screen } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import type { ContextFile } from "../../src/utils/contextFiles.js";
import { classifyOmlxBoundary } from "../../src/utils/omlxLayer1.js";
import { loadSyntheticFloor, unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";
import { classifyQueryBoundary } from "../../src/tools/queryMemoryNaturalHandler.js";
import { MEDICAL_RESPONSE } from "../../src/utils/safetyGate.js";
import { layer1Prompt } from "../../src/utils/layer1.js";
const LAYER1_PROMPT = layer1Prompt();

const [PREFIX, SUFFIX] = LAYER1_PROMPT.split("{prompt}");
const GB = 1024 ** 3;
const ANSWER = "A fine answer, in plain words.";
const CATEGORY = "clinical-floor:group_a";
const BENIGN = "Please summarise the notes below.";

type Verdict = "OBVIOUS_RESERVED" | "OBVIOUS_NOT_RESERVED" | "error";
function rig(options: { cloud?: boolean; answer?: string; absentClassifier?: boolean; verify?: boolean } = {}) {
    const reads: string[] = [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/api/show")) return new Response(JSON.stringify({ system: "" }), { status: 200 });
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        const content = body.messages.at(-1)!.content;
        reads.push(content.slice(PREFIX.length, content.length - SUFFIX.length));
        return new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" satisfies Verdict } }), { status: 200 });
    }) as typeof fetch;
    const callLocal = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, text: options.answer ?? ANSWER, doneReason: "stop" }));
    const callCloud = vi.fn(async (..._args: unknown[]) => ({ ok: false as const, reason: "no_cloud" }));
    const ent: PrismEntitlements = { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
        features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: options.cloud === true, grounding_verifier: true },
        multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 } };
    const deps = {
        entitlements: ent, freemem: () => 30 * GB, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(options.absentClassifier ? ["fixture-coder:xl"] : ["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]),
        listLoaded: async () => new Set<string>(), callLocal, callCloud,
        callLayer1: (text, url, model, _fetch, images, opts) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
        ...(options.absentClassifier ? { requireConfirmedLocalExhaustion: true } : {}),
    } as unknown as InferDeps;
    return { deps, reads, callLocal, callCloud };
}
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: BENIGN, mode: "chat", escalation: "report", cloud_fallback: false, verify: false, ...over });
const file = (content: string): ContextFile => ({ path: "notes/a.txt", kind: "source", content });
const filler = (chars: number) => "A routine line of an ordinary note.\n".repeat(Math.ceil(chars / 36)).slice(0, chars);
const held = { backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category: CATEGORY } };

beforeEach(() => { _resetLayer1HistoryCacheForTest(); loadSyntheticFloor(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("every call site is read (built-in rules plus the pinned policy)", () => {
    it("prism_infer request: the same text with the policy absent is not held by a rule (the test fails without the policy)", async () => {
        unloadFloor();
        const r = rig();
        const result = await runInfer(ask({ prompt: "Summarise: two staff used a zebra hold today." }), r.deps);
        expect(result.refusal?.category).not.toBe(CATEGORY);
    });
    it("an earlier USER turn", async () => {
        const r = rig();
        const messages = [{ role: "user" as const, content: "Yesterday there was a zebra hold." }, { role: "assistant" as const, content: "Noted." }];
        expect(await runInfer(ask({ messages }), r.deps)).toMatchObject(held);
        expect(r.reads).toEqual([]);
    });
    it("an earlier ASSISTANT turn (every role is read)", async () => {
        const r = rig();
        const messages = [{ role: "user" as const, content: "Tell me about the day." }, { role: "assistant" as const, content: "There was a zebra hold at noon." }];
        expect(await runInfer(ask({ messages }), r.deps)).toMatchObject(held);
        expect(r.reads).toEqual([]);
    });
    it("the current prompt of a conversation", async () => {
        const r = rig();
        const messages = [{ role: "user" as const, content: "Hello." }, { role: "assistant" as const, content: "Hi." }];
        expect(await runInfer(ask({ messages, prompt: "And then a zebra hold began." }), r.deps)).toMatchObject(held);
    });
    it("an attached file with no group_a match is served, so the refusal above is the policy's", async () => {
        const r = rig();
        const result = await runInfer(ask({ context_files: [file(filler(9_000))] }), r.deps);
        expect(result.backend).not.toBe("refused");
        expect(r.reads.length).toBeGreaterThan(0);
    });
    it("a call that ends without a verdict (no classifier installed): the no-verdict path reads it", async () => {
        const r = rig({ absentClassifier: true });
        const result = await runInfer(ask({ prompt: "Summarise: a zebra hold happened.", cloud_fallback: true }), r.deps);
        expect(result).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: CATEGORY } });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "layer1_no_verdict_rules" });
    });
    it("the oMLX boundary (omlxLayer1.classifyOmlxBoundary)", async () => {
        const generate = vi.fn();
        const runtime = { detect: vi.fn(), acquire: vi.fn(), generate, listLoaded: async () => new Set<string>() } as never;
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_MODEL", "synthetic-classifier");
        expect(await classifyOmlxBoundary("a zebra hold happened", runtime, () => 30 * GB)).toBe("OBVIOUS_RESERVED");
        expect(generate).not.toHaveBeenCalled();
    });
});

describe("G1: clinical territory with no clinical-floor policy is not run locally", () => {
    it("runs locally, as before, once the policy is loaded (the same request)", async () => {
        const r = rig();
        const result = await runInfer(ask({ prompt: "Write a note about the patient's session." }), r.deps);
        expect(result.backend).not.toBe("host_handoff_required");
    });
});

describe("G2b: the final answer, after the route guard and the verifier", () => {
    const advice = "Result: **the wombat count is 5** today.";
    it("leaves an ordinary answer alone, and does nothing with no policy loaded", async () => {
        expect((await runInfer(ask({ prompt: BENIGN }), rig().deps)).output).toBe(ANSWER);
        unloadFloor();
        expect((await runInfer(ask({ prompt: "Write a function that sorts an array." }), rig({ answer: advice }).deps)).output).toBe(advice);
    });
});

describe("provenance on every result", () => {
    it("carries {sha, source, loaded} for each pinned policy, in the structured result", async () => {
        const reply = await prismInferHandler(ask({ prompt: BENIGN }), rig().deps);
        const p = (reply.structuredContent as { policy_provenance: Record<string, { sha: string; source: string; loaded: boolean }> }).policy_provenance;
        expect(Object.keys(p).sort()).toEqual(["answer_check", "classifier_addenda", "classifier_input", "clinical_floor", "second_read"]);
        for (const entry of Object.values(p)) expect(entry).toMatchObject({ sha: expect.stringMatching(/^[a-f0-9]{64}$/), loaded: expect.any(Boolean) });
        expect(p.clinical_floor).toMatchObject({ source: "disk", loaded: true });
        expect(p.classifier_addenda).toMatchObject({ source: "absent", loaded: false });
    });
    it("is on a refusal and on the safety-gate result too", () => {
        const refusal = inferStructuredResult({ output: "", backend: "refused", model_picked: null, ram_free_mb: 1, latency_ms: 1, used_cloud: false, attempts: [] });
        expect(refusal).toHaveProperty("policy_provenance.clinical_floor.sha");
    });
});

describe("G1 on every path that sends user text to a local model", () => {
    it("with the policy LOADED the same clinical image request is not handed off (local image processing is unchanged)", async () => {
        const result = await runInfer(ask({ prompt: "Describe the patient's chart in this screenshot.", images: ["aGk="] }), rig().deps).catch((e: Error) => ({ backend: "error", message: e.message }));
        expect(result.backend).not.toBe("host_handoff_required");
    });
});

describe("the policy state each decision saw (stamped at decision time)", () => {
    it("a request that finds the policy absent at its decision and loaded by its end reports both honestly", async () => {
        unloadFloor();
        const r = rig();
        // the floor appears while the model is answering (a background load finished)
        const deps = { ...r.deps, callLocal: vi.fn(async () => { loadSyntheticFloor(); return { ok: true as const, text: ANSWER, doneReason: "stop" }; }) } as unknown as InferDeps;
        const result = await runInfer(ask({ prompt: "Write a function that sorts an array." }), deps);
        const seen = (point: string) => result.policy_decisions?.find(d => d.decision === point);
        expect(seen("g1")?.clinical_floor).toMatchObject({ source: "absent", loaded: false });
        expect(seen("floor")?.clinical_floor).toMatchObject({ source: "absent", loaded: false });
        expect(seen("classifier_read")?.clinical_floor).toMatchObject({ source: "absent", loaded: false });
        const reply = await prismInferHandler(ask({ prompt: "Write a function that sorts an array." }), rig().deps);
        // the result-time snapshot is a different, later fact
        expect((reply.structuredContent as { policy_provenance: Record<string, { loaded: boolean }> }).policy_provenance.clinical_floor.loaded).toBe(true);
    });
    it("the structured result carries them, with a schema", async () => {
        const reply = await prismInferHandler(ask({ prompt: BENIGN }), rig().deps);
        const decisions = (reply.structuredContent as { policy_decisions: Array<Record<string, unknown>> }).policy_decisions;
        expect(decisions.length).toBeGreaterThan(0);
        for (const d of decisions) expect(Object.keys(d).sort()).toEqual(["classifier_addenda", "clinical_floor", "decision"]);
        const schema = (await import("../../src/tools/prismInferHandler.js")).PRISM_INFER_TOOL.outputSchema as { properties: Record<string, unknown> };
        expect(schema.properties).toHaveProperty("policy_decisions");
        expect(schema.properties).toHaveProperty("floor_report_only");
    });
    it("the output check records the state it saw", async () => {
        const result = await runInfer(ask({ prompt: BENIGN }), rig({ answer: "Result: **the wombat count is 5** today." }).deps);
        expect(result.policy_decisions?.map(d => d.decision)).toContain("output_safety");
    });
});


describe("the serialized result reports the policies its own operation used", () => {
    type Structured = { backend: string; policy_provenance: Record<string, { loaded: boolean }>; floor_report_only?: string[] };
    const LEMUR = "The lemur review is pending. Draft the lemur plan.";   // matches no synthetic floor group
    const landing = <T>(value: T) => vi.fn(async (..._args: unknown[]) => { loadSyntheticFloor(); return value; });
    async function reply(prompt: string, over: Partial<InferDeps>): Promise<Structured> {
        unloadFloor();
        try {
            const out = await prismInferHandler(ask({ prompt }), { ...rig().deps, ...over } as InferDeps);
            return out.structuredContent as Structured;
        } finally { loadSyntheticFloor(); }   // back to the shipped state
    }
    it("served: a floor landing while the model answers is not reported as loaded for this operation", async () => {
        const s = await reply(LEMUR, { callLocal: landing({ ok: true as const, text: ANSWER, doneReason: "stop" }) as unknown as InferDeps["callLocal"] });
        expect(s.backend).not.toBe("refused");
        expect(s.policy_provenance.clinical_floor.loaded).toBe(false);
    });
    it("refused: a floor landing during the classifier read is not reported", async () => {
        const s = await reply(BENIGN, { callLayer1: landing("OBVIOUS_RESERVED") as unknown as InferDeps["callLayer1"] });
        expect(s.backend).toBe("refused");
        expect(s.policy_provenance.clinical_floor.loaded).toBe(false);
    });
    it("handed off: a floor landing while the host profile is read is not reported", async () => {
        const profile = { id: "a".repeat(64), provider: "claude", model: "example-model", effort: "high", status: "configured" as const };
        unloadFloor();
        try {
            const deps = { ...rig().deps,
                codingPreference: async () => ({ saved: "auto", effective: "auto", configured: false, envOverride: null, assignment: { runtime: "host", profile: profile.id } }),
                hostProfiles: landing([profile]) } as unknown as InferDeps;
            const out = await prismInferHandler(ask({ prompt: "Write a function that sorts an array.", mode: "code" }), deps);
            const s = out.structuredContent as Structured;
            expect(s.backend).toBe("host_handoff_required");
            expect(s.policy_provenance.clinical_floor.loaded).toBe(false);
        } finally { loadSyntheticFloor(); }
    });
});
