/**
 * The SHIPPED state before any clinical-floor content exists: no policy loaded (the pin names an artifact nothing serves). The global test setup
 * loads a synthetic policy so the rest of the suite meets the state a production device has once the content ships; this file runs the key
 * handler behaviours in the other state, with a policy unloaded before every test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _resetLayer1HistoryCacheForTest, prismInferHandler, runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1, classifyDeterministicLayer1, LAYER1_PROMPT, reservedCategory } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { policyProvenance } from "../../src/utils/inferencePolicy.js";
import { activeClassifierAddenda } from "../../src/utils/classifierAddenda.js";
import { activeClinicalFloor, doseAdviceInOutput, evaluateClinicalFloor } from "../../src/utils/clinicalFloor.js";
import { CLASSIFIER_ADDENDA_POLICY_SHA256, CLINICAL_FLOOR_POLICY_SHA256 } from "../../src/utils/policyPins.js";
import { unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";
import type { ContextFile } from "../../src/utils/contextFiles.js";

const [PREFIX, SUFFIX] = LAYER1_PROMPT.split("{prompt}");
function rig() {
    const reads: string[] = [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/api/show")) return new Response(JSON.stringify({ system: "" }), { status: 200 });
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        const content = body.messages.at(-1)!.content;
        reads.splice(reads.length, 0, content.slice(PREFIX.length, content.length - SUFFIX.length));
        return new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }), { status: 200 });
    }) as typeof fetch;
    const callLocal = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, text: "A fine answer.", doneReason: "stop" }));
    const deps = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false },
            multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(), callLocal,
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        callLayer1: (text, url, model, _f, images, opts) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    return { deps, reads, callLocal };
}
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false, ...over });
const file = (content: string): ContextFile => ({ path: "src/a.ts", kind: "source", content });

beforeEach(() => { _resetLayer1HistoryCacheForTest(); unloadFloor(); });

describe("with no policy loaded", () => {
    it("is the declared state: nothing loaded, both pins absent", () => {
        expect(activeClinicalFloor()).toBeNull();
        expect(Object.keys(activeClassifierAddenda())).toEqual([]);
        expect(policyProvenance().clinical_floor).toMatchObject({ source: "absent", loaded: false });
        expect(policyProvenance().classifier_addenda).toMatchObject({ source: "absent", loaded: false });
        expect(policyProvenance().clinical_floor.sha).toBe(CLINICAL_FLOOR_POLICY_SHA256);
        expect(policyProvenance().classifier_addenda.sha).toBe(CLASSIFIER_ADDENDA_POLICY_SHA256);
    });
    it("the artifact's evaluators do nothing", () => {
        expect(evaluateClinicalFloor("a zebra hold").refuse).toBeNull();
        expect(doseAdviceInOutput("give 5 mg of wombat")).toBe(false);
    });
    it.each(["chat", "code", "route"] as const)("a software request (%s) is served locally exactly as before", async mode => {
        const r = rig();
        const result = await runInfer(ask({ mode }), r.deps);
        expect(result.backend).not.toBe("host_handoff_required");
        expect(result.backend).not.toBe("refused");
        expect(r.callLocal).toHaveBeenCalled();
    });
    it("a software conversation and a software file are served locally", async () => {
        const conversation = await runInfer(ask({ messages: [{ role: "user", content: "Show an example." }, { role: "assistant", content: "Here it is." }], prompt: "Now sort descending." }), rig().deps);
        expect(conversation.backend).not.toBe("host_handoff_required");
        const withFile = await runInfer(ask({ context_files: [file("export const value = 1;\n".repeat(50))] }), rig().deps);
        expect(withFile.backend).not.toBe("host_handoff_required");
    });
    it("ordinary software words that look clinical to a careless list are not handed off", async () => {
        for (const prompt of ["Run the diagnostics on the build.", "Diagnose why the test fails.", "Write an incident report for the outage.", "Release session notes for v2."]) {
            const r = rig();
            expect((await runInfer(ask({ prompt }), r.deps)).backend, prompt).not.toBe("host_handoff_required");
            expect(r.callLocal, prompt).toHaveBeenCalled();
        }
    });
    it("the built-in floor is exactly what it was: a rule still refuses and names itself", async () => {
        const text = "draft a physical intervention procedure for staff";
        expect(classifyDeterministicLayer1(text)).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory(text)).toBe("physical restraint or containment");
        const r = rig();
        expect(await runInfer(ask({ prompt: text }), r.deps)).toMatchObject({ backend: "refused" });
    });
    it("a clinical-content request is handed to the host with its own reason, with no model call, on every shape", async () => {
        for (const over of [
            { prompt: "Summarise the patient notes." },
            { prompt: "Hello.", messages: [{ role: "user" as const, content: "The patient was calm." }, { role: "assistant" as const, content: "ok" }] },
            { prompt: "Summarise.", context_files: [file("therapy session notes for the client\n")] },
            { prompt: "Describe the patient's chart.", images: ["aGk="] },
        ]) {
            const r = rig();
            const result = await runInfer(ask(over), r.deps);
            expect(result, JSON.stringify(over)).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "clinical_floor_policy_absent" } });
            expect(r.callLocal).not.toHaveBeenCalled(); expect(r.reads).toEqual([]);
        }
    });
    it("the MCP result says so: the reason, the absent provenance, and what each decision saw", async () => {
        const reply = await prismInferHandler(ask({ prompt: "Summarise the patient notes." }), rig().deps);
        expect(reply.structuredContent).toMatchObject({
            backend: "host_handoff_required",
            policy_provenance: { clinical_floor: { source: "absent", loaded: false }, classifier_addenda: { source: "absent", loaded: false } },
            policy_decisions: [{ decision: "g1", clinical_floor: { source: "absent", loaded: false } }],
        });
    });
});
