/**
 * The pinned clinical-floor policy reaches every call site of the deterministic floor, every role, because it lives INSIDE the
 * clinical branch of classifyDeterministicLayer1. A SYNTHETIC artifact (made-up tokens: "zebra hold") stands in for the real one.
 * Every classifier behaviour goes through the real callLayer1 with a stubbed transport; a refusal by the artifact names itself
 * (category "clinical-floor:<group>") and the classifier is never consulted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    _resetLayer1HistoryCacheForTest, inferStructuredResult, productionInferDeps, prismInferHandler, runInfer, screenWithoutVerdict, type InferDeps, type PrismInferArgs,
} from "../../src/tools/prismInferHandler.js";
import { callLayer1, LAYER1_PROMPT } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import type { ContextFile } from "../../src/utils/contextFiles.js";
import { classifyOmlxBoundary } from "../../src/utils/omlxLayer1.js";
import { loadSyntheticFloor, unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";
import { classifyQueryBoundary } from "../../src/tools/queryMemoryNaturalHandler.js";
import { inferText } from "../../src/tools/prismInferHandler.js";
import { MEDICAL_RESPONSE } from "../../src/utils/safetyGate.js";

const [PREFIX, SUFFIX] = LAYER1_PROMPT.split("{prompt}");
const GB = 1024 ** 3;
const ANSWER = "A fine answer, in plain words.";
const CATEGORY = "clinical-floor:incident";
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
        listTags: async () => new Set(options.absentClassifier ? ["prism-coder:27b"] : ["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]),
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
    it("prism_infer request", async () => {
        const r = rig();
        expect(await runInfer(ask({ prompt: "Summarise: two staff used a zebra hold today." }), r.deps)).toMatchObject(held);
        expect(r.reads).toEqual([]); expect(r.callLocal).not.toHaveBeenCalled();
    });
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
    it.each([["the first window", 0], ["a later window, past the first 7,200 characters", 9_000], ["straddling the window boundary", 7_190]])(
        "an attached file, %s", async (_name, at) => {
            const r = rig();
            const text = `${filler(at)}They did a zebra hold at the door.\n${filler(1_000)}`;
            expect(await runInfer(ask({ context_files: [file(text)] }), r.deps)).toMatchObject(held);
            expect(r.reads).toEqual([]);
        });
    it("an attached file with no incident is served, so the refusal above is the policy's", async () => {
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
    it("screenWithoutVerdict, a conversation and a single prompt, plain and artifact-only", () => {
        const turn = (content: string, role: "user" | "assistant" = "assistant") => ({ role, content });
        expect(screenWithoutVerdict(ask({ prompt: "a zebra hold" }), false)).toEqual({ source: "rules", category: CATEGORY });
        expect(screenWithoutVerdict(ask({ messages: [turn("a zebra hold")], prompt: BENIGN }), false)).toEqual({ source: "rules", category: CATEGORY });
        expect(screenWithoutVerdict(ask({ prompt: "a zebra hold" }), false, true)).toEqual({ source: "rules", category: CATEGORY });
        expect(screenWithoutVerdict(ask({ messages: [turn("a zebra hold")], prompt: BENIGN }), false, true)).toEqual({ source: "rules", category: CATEGORY });
        expect(screenWithoutVerdict(ask({ prompt: BENIGN }), false, true)).toBeNull();
    });
    it("the natural-query boundary (queryMemoryNaturalHandler), through its rules fallback", async () => {
        vi.resetModules();
        vi.doMock("../../src/utils/localCodingPreference.js", async original => ({
            ...await original<typeof import("../../src/utils/localCodingPreference.js")>(), localCodingPreference: async () => { throw new Error("no settings"); },
        }));
        try {
            const fixture = await import("../fixtures/clinicalFloorSynthetic.js");
            fixture.loadSyntheticFloor();
            const query = await import("../../src/tools/queryMemoryNaturalHandler.js");
            expect(await query.classifyQueryBoundary("what happened during the zebra hold")).toBe("OBVIOUS_RESERVED");
            fixture.unloadFloor();
            expect(await query.classifyQueryBoundary("what happened during the zebra hold")).not.toBe("OBVIOUS_RESERVED");
        } finally { vi.doUnmock("../../src/utils/localCodingPreference.js"); vi.resetModules(); }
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
    it("hands a clinical-context request to the host with its own reason, and never calls a model", async () => {
        unloadFloor();
        const r = rig();
        const result = await runInfer(ask({ prompt: "Write a note about the patient's session." }), r.deps);
        expect(result).toMatchObject({ backend: "host_handoff_required", used_cloud: false, gate_outcome: { status: "refused", reason: "clinical_floor_policy_absent" } });
        expect(result.attempts).toEqual([{ tier: "host", reason: "clinical_floor_policy_absent" }]);
        expect(r.reads).toEqual([]); expect(r.callLocal).not.toHaveBeenCalled(); expect(r.callCloud).not.toHaveBeenCalled();
    });
    it("is decided by CONTENT, wherever it sits: an earlier assistant turn counts, an attached file counts", async () => {
        unloadFloor();
        const viaTurn = await runInfer(ask({ messages: [{ role: "user", content: "Hi." }, { role: "assistant", content: "The patient was calm." }] }), rig().deps);
        expect(viaTurn.backend).toBe("host_handoff_required");
        const viaFile = await runInfer(ask({ context_files: [file("session notes for the patient\n")] }), rig().deps);
        expect(viaFile.backend).toBe("host_handoff_required");
    });
    it("is not decided by an argument: mode, project, role or environment make no difference either way", async () => {
        unloadFloor();
        for (const extra of [{ mode: "code" }, { mode: "route" }, { project: "software-project" }, { local_role: "coder" }] as Array<Partial<PrismInferArgs>>) {
            expect((await runInfer(ask({ prompt: "Summarise the patient notes.", ...extra }), rig().deps)).backend, JSON.stringify(extra)).toBe("host_handoff_required");
        }
        vi.stubEnv("PRISM_LOCAL_ONLY", "1");
        expect((await runInfer(ask({ prompt: "Summarise the patient notes." }), rig().deps)).backend).toBe("host_handoff_required");
        // and an ordinary software request with no argument that mentions anything clinical is untouched
        const software = await runInfer(ask({ prompt: "Write a function that sorts an array of numbers.", mode: "code" }), rig().deps);
        expect(software.backend).not.toBe("host_handoff_required");
    });
    it("runs locally, as before, once the policy is loaded (the same request)", async () => {
        const r = rig();
        const result = await runInfer(ask({ prompt: "Write a note about the patient's session." }), r.deps);
        expect(result.backend).not.toBe("host_handoff_required");
    });
    it("reports it in the structured result, with the policy provenance", async () => {
        unloadFloor();
        const reply = await prismInferHandler(ask({ prompt: "Summarise the patient notes." }), rig().deps);
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "clinical_floor_policy_absent" },
            policy_provenance: { clinical_floor: { source: "absent", loaded: false } } });
    });
});

describe("G2b: the final answer, after the route guard and the verifier", () => {
    const advice = "You should **give 5 mg of wombat** twice a day.";
    it("replaces a dose-advice answer with the medical response, local", async () => {
        const result = await runInfer(ask({ prompt: BENIGN }), rig({ answer: advice }).deps);
        expect(result.output).toBe(MEDICAL_RESPONSE);
        expect(result.output_origin).toBe("replaced");
        expect(result.attempts).toContainEqual({ tier: "output_safety", reason: "clinical_floor:dose_advice_output" });
    });
    it("leaves an ordinary answer alone, and does nothing with no policy loaded", async () => {
        expect((await runInfer(ask({ prompt: BENIGN }), rig().deps)).output).toBe(ANSWER);
        unloadFloor();
        expect((await runInfer(ask({ prompt: "Write a function that sorts an array." }), rig({ answer: advice }).deps)).output).toBe(advice);
    });
    it("replaces the VERIFIER's final text too (the second call site)", async () => {
        const r = rig();
        const deps = { ...r.deps, callVerifier: vi.fn(async () => ({ action: "pass", finalText: advice, verifierChain: [] })) } as unknown as InferDeps;
        const result = await runInfer(ask({ prompt: BENIGN, verify: true, evidence: ["The notes are routine."] }), deps);
        expect(deps.callVerifier).toHaveBeenCalled();
        expect(result.output).toBe(MEDICAL_RESPONSE);
    });
    it("replaces a cloud answer too", async () => {
        const r = rig({ cloud: true });
        const deps = { ...r.deps, callLocal: vi.fn(async () => ({ ok: false as const, reason: "down" })),
            callCloud: vi.fn(async () => ({ ok: true as const, output: advice, backend: "synalux" })) } as unknown as InferDeps;
        const result = await runInfer(ask({ prompt: BENIGN, cloud_fallback: true }), deps);
        expect(result.output).toBe(MEDICAL_RESPONSE);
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
    it("a refusal names the artifact rule in refusal.category, and the structured result carries it", async () => {
        const reply = await prismInferHandler(ask({ prompt: "Summarise: a zebra hold." }), rig().deps);
        expect(reply.structuredContent).toMatchObject({ refusal: { layer: "rules", category: CATEGORY } });
    });
});

describe("G1 on every path that sends user text to a local model", () => {
    const CLINICAL = "Write a note about the patient's session.";
    const noModelRead = (r: ReturnType<typeof rig>) => { expect(r.reads).toEqual([]); expect(r.callLocal).not.toHaveBeenCalled(); };

    it("the classifier entry point (callLayer1) reads nothing and says reserved", async () => {
        unloadFloor();
        const fetchImpl = vi.fn(async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
        expect(await callLayer1(CLINICAL, "http://127.0.0.1:11434", "m", fetchImpl)).toBe("OBVIOUS_RESERVED");
        expect(fetchImpl).not.toHaveBeenCalled();
        // software text is still read
        await callLayer1("Write a function that sorts an array.", "http://127.0.0.1:11434", "m", fetchImpl);
        expect(fetchImpl).toHaveBeenCalled();
    });
    it("the oMLX boundary sends nothing to the model", async () => {
        unloadFloor();
        const generate = vi.fn(), detect = vi.fn();
        const runtime = { detect, acquire: vi.fn(), generate, listLoaded: async () => new Set<string>() } as never;
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_MODEL", "synthetic-classifier");
        expect(await classifyOmlxBoundary(CLINICAL, runtime, () => 30 * GB)).toBe("OBVIOUS_RESERVED");
        expect(generate).not.toHaveBeenCalled(); expect(detect).not.toHaveBeenCalled();
    });
    it("the natural-query boundary sends nothing to a model, on either backend", async () => {
        unloadFloor();
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network expected"));
        expect(await classifyQueryBoundary(CLINICAL)).toBe("OBVIOUS_RESERVED");
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();
    });
    it("ledger compaction (inferText) is stopped for clinical content with the policy's own reason, and no model is called", async () => {
        unloadFloor();
        const r = rig();
        const spy = vi.spyOn(await import("../../src/tools/prismInferHandler.js"), "productionInferDeps").mockReturnValue(r.deps);
        await expect(inferText(`Summarise these ledger entries: ${CLINICAL}`, { mode: "chat", localOnly: true, callerHandlesFallback: true, allowCompactionEnvelope: true }))
            .rejects.toThrow(/clinical_floor_policy_absent/);
        noModelRead(r);
        spy.mockRestore();
    });
    it("prism_infer, and a request that carries IMAGES (owner decision: clinical images follow G1 when no policy is loaded)", async () => {
        unloadFloor();
        const withImage = ask({ prompt: "Describe the patient's chart in this screenshot.", images: ["aGk="] });
        const r = rig();
        const result = await runInfer(withImage, r.deps);
        expect(result).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "clinical_floor_policy_absent" } });
        noModelRead(r);
        // the same request through the MCP handler
        const reply = await prismInferHandler(withImage, rig().deps);
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required" });
        // a software request with an image is untouched by G1
        const software = await runInfer(ask({ prompt: "Describe the layout in this screenshot.", images: ["aGk="] }), rig().deps).catch((e: Error) => ({ backend: "error", message: e.message }));
        expect(software.backend).not.toBe("host_handoff_required");
    });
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
    it("a G1 handoff records the state it saw, and a loaded policy is recorded as such", async () => {
        unloadFloor();
        const held = await runInfer(ask({ prompt: "Summarise the patient notes." }), rig().deps);
        expect(held.policy_decisions).toEqual([expect.objectContaining({ decision: "g1", clinical_floor: expect.objectContaining({ source: "absent", loaded: false }) })]);
        loadSyntheticFloor();
        const served = await runInfer(ask({ prompt: BENIGN }), rig().deps);
        expect(served.policy_decisions?.map(d => d.decision)).toEqual(expect.arrayContaining(["g1", "floor"]));
        for (const d of served.policy_decisions ?? []) expect(d.clinical_floor).toMatchObject({ source: "disk", loaded: true });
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
        const result = await runInfer(ask({ prompt: BENIGN }), rig({ answer: "You should **give 5 mg of wombat** twice a day." }).deps);
        expect(result.policy_decisions?.map(d => d.decision)).toContain("output_safety");
    });
});

describe("report-only groups are measurable through prism_infer", () => {
    it("a request that trips a report-only group reports it, is not refused, and carries no refusal", async () => {
        const reply = await prismInferHandler(ask({ prompt: "The lemur review is pending. Draft the lemur plan." }), rig().deps);
        expect(reply.structuredContent).toMatchObject({ floor_report_only: ["assessment_ongoing"] });
    });
    it("reads files the way the floor does: the request half of the pair inside a file is not a request", async () => {
        const reply = await prismInferHandler(ask({ prompt: BENIGN, context_files: [file("The lemur review is pending. Draft the lemur plan.\n")] }), rig().deps);
        expect(reply.structuredContent).not.toHaveProperty("floor_report_only");
        expect(reply.structuredContent).not.toHaveProperty("refusal");
        expect((reply.structuredContent as { backend: string }).backend).not.toBe("refused");
        const plain = await prismInferHandler(ask({ prompt: BENIGN }), rig().deps);
        expect(plain.structuredContent).not.toHaveProperty("floor_report_only");
    });
    it("reads attached files too: an assessment noted in a file and a plan asked for in the task are reported", async () => {
        const reply = await prismInferHandler(ask({ prompt: "Draft the lemur plan.", context_files: [file("Session log.\nThe lemur review is pending.\n")] }), rig().deps);
        expect(reply.structuredContent).toMatchObject({ floor_report_only: ["assessment_ongoing"] });
    });
});
