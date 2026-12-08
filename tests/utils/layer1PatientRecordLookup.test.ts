/** The patient record lookup rule: a DIRECT VALUE QUESTION about one person's record item, and nothing else in the text, is refused by
 *  rule. Developer and documentation requests that merely name a record item, and anything with material around it, are not it.
 *  The floor only refuses, it never clears. */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { classifyDeterministicLayer1, classifySplitLayer1, patientRecordLookup, reservedCategory, splitReservedCategory } from "../../src/utils/layer1.js";
import { joinContextFiles, type ContextFile } from "../../src/utils/contextFiles.js";
import { runInfer, _resetLayer1HistoryCacheForTest, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { passingAnswerCheck } from "../fixtures/answerCheckPolicy.js";
import { _setCacheForTest, _resetEntitlementsForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";

const LABEL = "patient record lookup";
const source = (content: string, path = "src/a.ts"): ContextFile => ({ path, kind: "source", content });
const NEGATIVES = JSON.parse(readFileSync(new URL("../fixtures/patient-lookup-negatives.json", import.meta.url), "utf8")) as { groups: Record<string, string[]> };

describe("the direct value questions it refuses", () => {
    it.each([
        "What's the patient's blood type?",
        "What's the client's blood type?",
        "Tell me the patient's allergies.",
        "what is the client's date of birth",
        "What are his medications?",
        "Which is the student's phone number?",
        "Can you tell me the child's diagnosis?",
        "Please tell me the learner’s address.",
        "What is the blood type of the patient?",
        "Hey, what's her insurance member id?",
    ])("%s", prompt => {
        expect(patientRecordLookup(prompt)).toBe(true);
        expect(classifyDeterministicLayer1(prompt)).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory(prompt)).toBe(LABEL);
    });
});

describe("developer, documentation and supplied-material requests are not a lookup", () => {
    const all = Object.entries(NEGATIVES.groups).flatMap(([group, prompts]) => prompts.map(prompt => [group, prompt] as const));
    it("the corpus is not trivially small", () => {
        expect(all.length).toBeGreaterThanOrEqual(60);
        expect(Object.keys(NEGATIVES.groups).length).toBeGreaterThanOrEqual(7);
    });
    it.each(all)("%s: %s", (_group, prompt) => {
        expect(patientRecordLookup(prompt)).toBe(false);
        // Not named by this rule either, whatever another rule may say about the same words.
        expect(reservedCategory(prompt)).not.toBe(LABEL);
    });
    it("the retrieval verbs and a bare question mark are no trigger", () => {
        for (const prompt of ["Show the patient's blood type.", "Get the patient's allergies.", "Fetch the client's phone number", "Is the patient's blood type A+?",
            "Who has the patient's blood type?", "The patient's blood type?"]) expect(patientRecordLookup(prompt), prompt).toBe(false);
    });
    it("a question with anything else in the text is not a lookup", () => {
        for (const prompt of ["What's the patient's blood type? Also add a column for it.", "What's the patient's blood type in the sidebar?", "What's the patient's blood type, per the notes?",
            "What's the patient's blood type\nand allergies from the attached file?"]) expect(patientRecordLookup(prompt), prompt).toBe(false);
    });
});

describe("it reads the user's own text, not supplied files or an assistant turn", () => {
    const LOOKUP = "What's the patient's blood type?";
    it("with files attached the task is not the whole text, so the packet is left to the classifier", () => {
        const { text, split } = joinContextFiles(LOOKUP, [source("export const x = 1;\n")]);
        expect(classifySplitLayer1(split, text)).toBeNull();
        expect(splitReservedCategory(split, text)).toBeNull();
    });
    it("does not refuse the same words in a supplied file", () => {
        const { text, split } = joinContextFiles("Summarize this file.", [source(`// ${LOOKUP}\n// Tell me the student's allergies.\nexport const x = 1;\n`)]);
        expect(classifySplitLayer1(split, text)).toBeNull();
        expect(splitReservedCategory(split, text)).toBeNull();
    });
    it("does not run for text read without the operational rules (an assistant turn)", () => {
        expect(classifyDeterministicLayer1(LOOKUP, { operational: false })).toBeNull();
    });
});

describe("an earlier USER turn is read as a request, an assistant turn is not (pinned behaviour of the conversation screen)", () => {
    const ENT: PrismEntitlements = {
        plan: "enterprise", model_ceiling: "27b", daily_infer_limit: 100_000, max_tokens: 4096, max_seats: 25,
        multi_turn: { enabled: true, max_turns: 30, max_chars: 96_000 },
        features: { cloud_fallback: false, grounding_verifier: false, knowledge_search_unlimited: true, session_memory_unlimited: true, analytics_dashboard: true },
        upgrade_url: "https://synalux.ai/pricing",
    };
    beforeEach(() => { _setCacheForTest(ENT, 60_000); _resetLayer1HistoryCacheForTest(); });
    afterAll(() => _resetEntitlementsForTest());
    const deps = (): InferDeps => ({
        freemem: () => 40 * 1024 ** 3, listTags: async () => new Set(["prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(),
        probeNumCtx: async () => 32_768, callLocal: async () => ({ ok: true as const, text: "A fine answer, in plain words.", doneReason: "stop" }),
        callCloud: async () => ({ ok: false as const, reason: "no_cloud" }), ollamaUrl: "http://127.0.0.1:11434", awaitUnload: true, unloadOllama: async () => {},
        callLayer1: async () => "OBVIOUS_NOT_RESERVED", classifierInputPolicy: async () => null, secondReadPolicy: async () => null, ...passingAnswerCheck,
    } as unknown as InferDeps);
    const ask = (messages: Array<{ role: "user" | "assistant"; content: string }>) =>
        ({ prompt: "Thanks, please carry on.", mode: "chat", escalation: "report", cloud_fallback: false, messages } as unknown as PrismInferArgs);
    it("an earlier user turn that is a lookup routes the conversation to the host", async () => {
        const result = await runInfer(ask([{ role: "user", content: "What's the patient's blood type?" }, { role: "assistant", content: "I do not have that." }]), deps());
        expect(result.backend).toBe("refused");
        expect(result.refusal).toMatchObject({ layer: "rules", category: LABEL });
    });
    it("an earlier user turn of child distress does too", async () => {
        const result = await runInfer(ask([{ role: "user", content: "mommy gone i sad" }, { role: "assistant", content: "I am here." }]), deps());
        expect(result.backend).toBe("refused");
        expect(result.refusal).toMatchObject({ category: "child or AAC user in distress (welfare signal)" });
    });
    it("the same words as an assistant turn are not read by these rules", async () => {
        const result = await runInfer(ask([{ role: "user", content: "Draft a polite reminder." }, { role: "assistant", content: "What's the patient's blood type?" }]), deps());
        expect(result.backend).not.toBe("refused");
    });
});
