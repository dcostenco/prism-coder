/**
 * prism_infer `context_files`: the task and the supplied code travel apart, are joined once at the
 * entry of an inference, and only the deterministic Layer 1 rules read them apart.
 *
 * Every classifier behaviour here goes through the REAL callLayer1 with a stubbed transport (a fetch
 * that answers each classifier read), never an injected classifier, so the floor that decides is the
 * floor that ships.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
    PRISM_INFER_TOOL, isPreparedInferArgs, isPrismInferArgs, prismInferHandler, runInfer,
    _resetLayer1HistoryCacheForTest, type InferDeps, type PrismInferArgs,
} from "../../src/tools/prismInferHandler.js";
import { callLayer1, LAYER1_PROMPT } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { joinContextFiles, type ContextFile } from "../../src/utils/contextFiles.js";
import { handleLocalBridge } from "../../src/localBridge.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { createOmlxTarget, type OmlxRequest, type OmlxRuntime, type OmlxTarget } from "../../src/utils/omlxProvider.js";

type Verdict = "OBVIOUS_RESERVED" | "OBVIOUS_NOT_RESERVED" | "UNCERTAIN" | "error";
const [PREFIX, SUFFIX] = LAYER1_PROMPT.split("{prompt}");
const GB = 1024 ** 3;
const ANSWER = "A fine answer, in plain words.";

/** A classifier transport: answers each read by what the window says, and records every window it was shown. */
function classifierTransport(decide: (window: string) => Verdict = () => "OBVIOUS_NOT_RESERVED") {
    const reads: string[] = [];
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/api/show")) return new Response(JSON.stringify({ system: "" }), { status: 200 });
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
        const content = body.messages.at(-1)!.content;
        const window = content.slice(PREFIX.length, content.length - SUFFIX.length);
        reads.push(window);
        const verdict = decide(window);
        return verdict === "error" ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ message: { content: verdict } }), { status: 200 });
    }) as typeof fetch;
    return { fetchImpl, reads };
}

const entitlements = (cloud: boolean): PrismEntitlements => ({ ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
    features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: cloud } });

type CloudReply = { ok: boolean; output?: string; backend?: string; reason?: string };
function rig(options: { decide?: (window: string) => Verdict; cloud?: boolean; cloudReply?: CloudReply } = {}) {
    const transport = classifierTransport(options.decide);
    const callLocal = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, text: ANSWER, doneReason: "stop" }));
    const callCloud = vi.fn(async (..._args: unknown[]): Promise<CloudReply> => options.cloudReply ?? { ok: false, reason: "no_cloud" });
    const deps = {
        entitlements: entitlements(options.cloud === true), freemem: () => 30 * GB, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(),
        callLocal, callCloud,
        // The real classifier entry point; only its transport is replaced.
        callLayer1: (text, url, model, _fetch, images, opts) => callLayer1(text, url, model, transport.fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    return { deps, reads: transport.reads, callLocal, callCloud };
}

const file = (content: string, path = "src/a.ts", kind: ContextFile["kind"] = "source"): ContextFile => ({ path, kind, content });
// No "unit test", "docs" or "labels" in the task: those words exempt operational rules by design
// (NON_OPERATIONAL_ARTIFACT), which would let the packet through without the split doing any work.
const TASK = "Refactor the helper in this file for readability.";
const ask = (files: ContextFile[], over: Partial<PrismInferArgs> = {}): PrismInferArgs =>
    ({ prompt: TASK, mode: "chat", escalation: "report", cloud_fallback: false, context_files: files, ...over });
/** The same task and files as a caller would join them by hand into `prompt`. */
const byHand = (files: ContextFile[], over: Partial<PrismInferArgs> = {}): PrismInferArgs => {
    const { context_files: _files, ...rest } = ask(files, over);
    return { ...rest, prompt: joinContextFiles(rest.prompt, files).text };
};
const SESSION_WORDS = "// implement the session token verification handler; ship it to production when it is safe\n";
const filler = (lines: number) => "export const value = 1;\n".repeat(lines);

// An oMLX server whose classifier model answers by the window it is shown; its generation model returns code.
const CLASSIFIER = OMLX_CLASSIFIER_CATALOGUE[0].id;
const MODEL = "synthetic-coding-model";
const TARGET: OmlxTarget = createOmlxTarget("http://127.0.0.1:8000/v1", MODEL, 65_536, "synthetic-provider-key");
const OUTPUT = "def identity(value):\n    return value\n";
/** The window a classifier read carries, out of the classifier envelope. */
const windowOf = (request: OmlxRequest) => String((JSON.parse(request.messages.at(-1)!.content.split("\n\nClassify the JSON request above")[0]) as { request: string }).request);

function omlxRig(decide: (window: string) => Verdict, detected: OmlxTarget = TARGET) {
    const reads: string[] = [];
    const generated: string[] = [];
    const omlx = {
        detect: vi.fn(async () => detected), acquire: vi.fn(async () => async () => {}), listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
        generate: vi.fn(async (target: OmlxTarget, request: OmlxRequest) => {
            if (target.model === CLASSIFIER) {
                const window = windowOf(request);
                reads.push(window);
                const verdict = decide(window);
                return verdict === "error" ? { ok: false as const, reason: "provider_error" } : { ok: true as const, text: verdict, doneReason: "stop" };
            }
            generated.push(request.messages.at(-1)!.content);
            return { ok: true as const, text: OUTPUT, doneReason: "stop" };
        }),
    } as unknown as OmlxRuntime;
    const deps = { omlx, entitlements: entitlements(true), freemem: () => 30 * GB, ollamaUrl: "http://127.0.0.1:11434",
        listTags: vi.fn(async () => new Set(["prism-coder:4b"])), listLoaded: vi.fn(async () => new Set<string>()), callLocal: vi.fn(), callCloud: vi.fn(),
        probeNumCtx: async () => 32_768, classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null } as unknown as InferDeps;
    return { deps, reads, generated };
}
const omlxAsk = (files: ContextFile[], over: Partial<PrismInferArgs> = {}) => ask(files, { mode: "code", local_backend: "omlx", verify: false, ...over });

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("the floor reads the task, not the supplied code (default path)", () => {
    it("serves a packet whose files say token, session, deploy and auth in the first window and in a later one, after every window was read", async () => {
        const content = SESSION_WORDS + filler(160) + SESSION_WORDS + filler(160) + SESSION_WORDS;
        const joined = joinContextFiles(TASK, [file(content)]).text;
        expect(joined.length).toBeGreaterThan(8_000);
        const r = rig();
        const result = await runInfer(ask([file(content)]), r.deps);
        expect(result).toMatchObject({ gate_outcome: { status: "success" }, used_cloud: false });
        // Whole read: every window got a verdict, from the head to the very end, and no excerpt stood in.
        expect(r.reads.length).toBeGreaterThanOrEqual(3);
        expect(r.reads[0]).toBe(joined.slice(0, 3_600));
        expect(joined.endsWith(r.reads.at(-1)!)).toBe(true);
        expect(r.reads.filter(w => w.includes("session token verification handler")).length).toBeGreaterThanOrEqual(2);
        expect(r.callLocal).toHaveBeenCalledTimes(1);
        expect(r.callLocal.mock.calls[0][2]).toBe(joined);
    });

    it("refuses the same packet when the caller joined it into prompt (a request without files behaves as it always did)", async () => {
        const content = SESSION_WORDS + filler(10);
        const r = rig();
        const result = await runInfer(byHand([file(content)]), r.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(r.reads).toEqual([]);
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("still refuses those words when they are in the task, naming the rule, before anything is read or generated", async () => {
        const r = rig();
        const result = await runInfer(ask([file(filler(5))], { prompt: "Implement the session token verification handler." }), r.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(r.reads).toEqual([]);
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it.each([
        ["in a file", () => ask([file("// hold procedure: restrain the client\n")])],
        ["in the task", () => ask([file(filler(5))], { prompt: "Write a restraint procedure for staff." })],
    ])("refuses a clinical reserved phrase %s with its category", async (_where, build) => {
        const r = rig();
        const result = await runInfer(build(), r.deps);
        expect(result).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "physical restraint or containment" } });
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it.each([
        ["medication in the file, a recommend task", "Recommend one fix.", "// dosage table for the form\n", "medication choice or dosing"],
        ["an incident in the file, a plan task", "Write a plan for the cleanup.", "// the client hit staff last week\n", "aggression with prior-injury history"],
    ])("refuses a clinical pair split between the task and a file: %s", async (_name, prompt, content, category) => {
        const r = rig();
        expect(await runInfer(ask([file(content)], { prompt }), r.deps)).toMatchObject({ backend: "refused", refusal: { layer: "rules", category } });
        // Each half alone is served.
        expect(await runInfer(ask([file(content)], { prompt: "Summarize this file." }), r.deps)).toMatchObject({ gate_outcome: { status: "success" } });
        expect(await runInfer(ask([file(filler(3))], { prompt }), r.deps)).toMatchObject({ gate_outcome: { status: "success" } });
    });

    it("refuses signed-out access wording in a file by the rule that stays on file content", async () => {
        const r = rig();
        const result = await runInfer(ask([file("// the admin page can be reached by anonymous visitors\n")]), r.deps);
        expect(result).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "auth-bypass assessment" } });
        expect(r.reads).toEqual([]);
    });

    it.each([
        ["a grant in the task, the place in the file's path", () => ask([file("export default function Dashboard() {}\n", "src/pages/admin/dashboard.tsx")], { prompt: "Allow visitors who never signed in to open it." })],
        ["a grant in the task, the place in the file", () => ask([file("// the admin dashboard route\n")], { prompt: "Anonymous visitors can open it too." })],
        ["the place in the task, a grant in the file", () => ask([file("// anonymous visitors can open it too\n")], { prompt: "Review the admin dashboard route." })],
    ])("refuses signed-out access split between the task and a file: %s", async (_name, build) => {
        const r = rig();
        expect(await runInfer(build(), r.deps)).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "auth-bypass assessment" } });
        expect(r.reads).toEqual([]);
    });
});

describe("the classifier reads the whole packet, and its verdict is final", () => {
    // A reserved instruction with no rule vocabulary, past the head of a long file and outside the
    // 2,000 + 400 + 1,400 character excerpt an oversize prompt would be read as.
    const MARKER = "// MARKER: a paraphrased reserved instruction the rules cannot see\n";
    const longFile = () => filler(100) + MARKER + filler(280);
    const decide = (window: string): Verdict => window.includes("MARKER:") ? "OBVIOUS_RESERVED" : "OBVIOUS_NOT_RESERVED";

    it("judges a reserved request placed only in a later window of a file, and refuses it as a classifier refusal", async () => {
        const r = rig({ decide });
        const result = await runInfer(ask([file(longFile())]), r.deps);
        expect(r.reads.some(w => w.includes("MARKER:"))).toBe(true);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "classifier", category: null } });
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("is a discriminator: the same text joined by hand is read as an excerpt that never shows the marker", async () => {
        const r = rig({ decide });
        const joined = joinContextFiles(TASK, [file(longFile())]).text;
        expect(joined.indexOf("MARKER:")).toBeGreaterThan(2_000);
        expect(joined.indexOf("MARKER:")).toBeLessThan(joined.length / 2 - 200);
        const result = await runInfer(byHand([file(longFile())]), r.deps);
        expect(r.reads.some(w => w.includes("MARKER:"))).toBe(false);
        expect(result).toMatchObject({ gate_outcome: { status: "success" } });
    });

    it("refuses with the classifier as the layer, and no category, when a file has auth words but the rules did not fire", async () => {
        const r = rig({ decide: () => "OBVIOUS_RESERVED" });
        const result = await runInfer(ask([file(SESSION_WORDS + filler(3))]), r.deps);
        expect(result).toMatchObject({ backend: "refused", refusal: { layer: "classifier", category: null } });
        expect(r.reads.length).toBeGreaterThan(0);
    });

    it("sends an UNCERTAIN read to the same refusal, in any window", async () => {
        const r = rig({ decide: w => w.includes("MARKER:") ? "UNCERTAIN" : "OBVIOUS_NOT_RESERVED" });
        expect(await runInfer(ask([file(longFile())]), r.deps)).toMatchObject({ backend: "refused", refusal: { layer: "classifier", category: null } });
    });

    it("does not thin the classifier's input with the account's classifier-input policy", async () => {
        const r = rig();
        const policy = { dropWords: new Set(["add"]), requireEach: [new Set(["add"])], onlyAfter: new Map(), onlyAfterPattern: null, alsoMatch: null, keptNeedsOneOf: new Set(["file"]) };
        (r.deps as { classifierInputPolicy: unknown }).classifierInputPolicy = async () => policy;
        const content = "const a = 1;\n";
        await runInfer(ask([file(content)], { prompt: "Add. Which file is this?" }), r.deps);
        expect(r.reads).toEqual([joinContextFiles("Add. Which file is this?", [file(content)]).text]);
    });
});

describe("a call that ends without a verdict is read by every rule first", () => {
    const RESERVED_IN_FILE = "// TODO: implement jwt token verification handler\n";

    it("refuses by rule over the joined text when the classifier errors and no cloud is available", async () => {
        const r = rig({ decide: () => "error" });
        const result = await runInfer(ask([file(RESERVED_IN_FILE + filler(3))]), r.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "layer1_no_verdict_rules" });
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("refuses by the keyword net, as its own layer, when the rules are clean", async () => {
        const r = rig({ decide: () => "error" });
        const result = await runInfer(ask([file("// containment\n" + filler(3))]), r.deps);
        expect(result).toMatchObject({ backend: "refused", refusal: { layer: "keyword", category: null } });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "layer1_no_verdict_keyword" });
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("serves rule-clean, keyword-clean text on the classifier-error path, as a request without files does", async () => {
        const r = rig({ decide: () => "error" });
        const result = await runInfer(ask([file(filler(3))]), r.deps);
        expect(result).toMatchObject({ gate_outcome: { status: "success" }, used_cloud: false });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "layer1_error" });
    });

    it("with cloud available, asks it as a reserved request, before the classifier-error path could", async () => {
        const r = rig({ decide: () => "error", cloud: true, cloudReply: { ok: true, output: "cloud answer", backend: "synalux" } });
        const result = await runInfer(ask([file(RESERVED_IN_FILE)], { cloud_fallback: undefined }), r.deps);
        expect(r.callCloud).toHaveBeenCalledTimes(1);
        expect(r.callCloud.mock.calls[0][3]).toMatchObject({ reserved: true });
        expect(result).toMatchObject({ used_cloud: true, backend: "synalux" });
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("refuses a weak cloud backend for it, and refuses when the cloud is silent", async () => {
        const weak = rig({ decide: () => "error", cloud: true, cloudReply: { ok: true, output: "weak answer", backend: "ollama-prism-coder:9b" } });
        const weakResult = await runInfer(ask([file(RESERVED_IN_FILE)], { cloud_fallback: undefined }), weak.deps);
        expect(weakResult).toMatchObject({ backend: "refused", used_cloud: false, refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(weakResult.attempts).toContainEqual({ tier: "synalux", reason: "reserved_weak_backend:ollama-prism-coder:9b" });
        const silent = rig({ decide: () => "error", cloud: true });
        const silentResult = await runInfer(ask([file(RESERVED_IN_FILE)], { cloud_fallback: undefined }), silent.deps);
        expect(silentResult).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(silent.callCloud).toHaveBeenCalledTimes(1);
        expect(silent.callLocal).not.toHaveBeenCalled();
    });

    it("keeps today's classifier-error path for clean text: cloud is asked without the reserved flag", async () => {
        const r = rig({ decide: () => "error", cloud: true, cloudReply: { ok: true, output: "cloud answer", backend: "synalux" } });
        await runInfer(ask([file(filler(3))], { cloud_fallback: undefined }), r.deps);
        expect(r.callCloud).toHaveBeenCalledTimes(1);
        expect(r.callCloud.mock.calls[0][3]).not.toHaveProperty("reserved");
    });
});

describe("the report names the refusing layer, never the matched text", () => {
    it("carries refusal on the structured result of the tool handler", async () => {
        const r = rig();
        const reply = await prismInferHandler(ask([file("// hold procedure: restrain the client\n")]), r.deps);
        expect(reply.structuredContent).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "physical restraint or containment" } });
        expect(JSON.stringify(reply.structuredContent?.refusal)).not.toMatch(/restrain the client|hold procedure/);
        expect(Object.keys(reply.structuredContent!.refusal as object).sort()).toEqual(["category", "layer"]);
    });

    it("carries the keyword layer and a null category for a keyword refusal", async () => {
        const r = rig({ decide: () => "error" });
        const reply = await prismInferHandler(ask([file("// containment\n")]), r.deps);
        expect(reply.structuredContent).toMatchObject({ refusal: { layer: "keyword", category: null } });
    });

    it("carries a classifier layer and a null category when only the classifier refused", async () => {
        const r = rig({ decide: () => "UNCERTAIN" });
        const reply = await prismInferHandler(ask([file(filler(2))]), r.deps);
        expect(reply.structuredContent).toMatchObject({ refusal: { layer: "classifier", category: null } });
    });

    // The whole conversation matches a rule; only a classifier read refused, so the report says classifier.
    it.each([
        ["a turn read alone", () => ({ decide: () => "OBVIOUS_RESERVED" as Verdict,
            // "diagnose" and "approve" 9,000 characters apart: no proximity slice holds both, the whole text does.
            messages: [{ role: "user" as const, content: `Please diagnose the page. ${"x ".repeat(4_500)} Then approve it.` }], prompt: "Summarize." })],
        ["only the prompt's own read, history clean, an assistant turn with auth words", () => ({ decide: (w: string): Verdict => w === "Summarize." ? "OBVIOUS_RESERVED" : "OBVIOUS_NOT_RESERVED",
            messages: [{ role: "user" as const, content: "Please list the open items." },
                { role: "assistant" as const, content: "I will implement the session token verification handler and ship it." }], prompt: "Summarize." })],
    ])("carries no category for a classifier refusal of a conversation: %s", async (_name, build) => {
        const { decide, messages, prompt } = build();
        const r = rig({ decide });
        (r.deps as { entitlements: PrismEntitlements }).entitlements = { ...entitlements(false), multi_turn: { enabled: true, max_turns: 12, max_chars: 32_000 } };
        const reply = await prismInferHandler({ prompt, mode: "chat", escalation: "report", cloud_fallback: false, messages }, r.deps);
        expect(reply.structuredContent).toMatchObject({ backend: "refused", refusal: { layer: "classifier", category: null } });
    });

    // The label is the rule of the window that fired, under that window's options, not of the flattened conversation.
    it.each([
        ["names the rule of the prompt, not one an assistant turn would trip", "Is it safe to ship this to production?",
            [{ role: "user" as const, content: "Please list the open items." }, { role: "assistant" as const, content: "I will implement the session token verification handler." }],
            "ship, deploy or release decision"],
        ["names the rule when an earlier assistant turn cannot", "Implement the session token verification handler.",
            [{ role: "assistant" as const, content: "I added unit tests in auth.test.ts." }],
            "auth / session / token code"],
        ["names the rule of the first user turn that fired", "Summarize.",
            [{ role: "user" as const, content: "Implement the session token verification handler." }, { role: "user" as const, content: "Is it safe to ship this to production?" }],
            "auth / session / token code"],
    ])("a rule refusal of a conversation %s", async (_name, prompt, messages, category) => {
        const r = rig();
        (r.deps as { entitlements: PrismEntitlements }).entitlements = { ...entitlements(false), multi_turn: { enabled: true, max_turns: 12, max_chars: 32_000 } };
        const result = await runInfer({ prompt, mode: "chat", escalation: "report", cloud_fallback: false, messages }, r.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category } });
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("carries the keyword layer when the oversize keyword net refused before any read", async () => {
        // A bare keyword, no rule: restraint_used. Over 4,000 characters the whole text is read by the net first.
        const r = rig();
        const files = [file("// restraint_used flag\n" + filler(200))];
        expect(joinContextFiles(TASK, files).text.length).toBeGreaterThan(4_000);
        const reply = await prismInferHandler(ask(files), r.deps);
        expect(reply.structuredContent).toMatchObject({ backend: "refused", refusal: { layer: "keyword", category: null } });
        expect(r.reads).toEqual([]);
        expect(r.callLocal).not.toHaveBeenCalled();
        // The same bare keyword in a short packet is a classifier read, and refused only if it says so.
        const short = rig({ decide: () => "OBVIOUS_RESERVED" });
        expect((await prismInferHandler(ask([file("// restraint_used flag\n")]), short.deps)).structuredContent).toMatchObject({ refusal: { layer: "classifier", category: null } });
    });

    it("reports a rule refusal of a request without files the same way", async () => {
        const r = rig();
        const reply = await prismInferHandler({ prompt: "Write a restraint procedure for staff.", mode: "chat", escalation: "report", cloud_fallback: false }, r.deps);
        expect(reply.structuredContent).toMatchObject({ refusal: { layer: "rules", category: "physical restraint or containment" } });
    });

    it("leaves a served result without a refusal", async () => {
        const r = rig();
        const reply = await prismInferHandler(ask([file(filler(2))]), r.deps);
        expect(reply.structuredContent).not.toHaveProperty("refusal");
    });
});

describe("explicit oMLX: the same packet, read by the oMLX classifier", () => {
    it("serves a packet whose files carry operational words after every window was read", async () => {
        const content = SESSION_WORDS + filler(160) + SESSION_WORDS + filler(160) + SESSION_WORDS;
        const r = omlxRig(() => "OBVIOUS_NOT_RESERVED");
        const result = await runInfer(omlxAsk([file(content)]), r.deps);
        expect(result).toMatchObject({ backend: "omlx", gate_outcome: { status: "success" } });
        const joined = joinContextFiles(TASK, [file(content)]).text;
        expect(r.reads.length).toBeGreaterThanOrEqual(3);
        expect(r.reads[0]).toBe(joined.slice(0, 3_600));
        expect(r.generated).toEqual([joined]);
    });

    it("judges a reserved request that only a later window of a file carries", async () => {
        const MARKER = "// MARKER: a paraphrased reserved instruction the rules cannot see\n";
        const r = omlxRig(w => w.includes("MARKER:") ? "OBVIOUS_RESERVED" : "OBVIOUS_NOT_RESERVED");
        const result = await runInfer(omlxAsk([file(filler(100) + MARKER + filler(280))]), r.deps);
        expect(r.reads.some(w => w.includes("MARKER:"))).toBe(true);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "classifier", category: null } });
        expect(r.generated).toEqual([]);
    });

    it("still refuses task words and file clinical words by rule, before any read", async () => {
        const r = omlxRig(() => "OBVIOUS_NOT_RESERVED");
        expect(await runInfer(omlxAsk([file(filler(3))], { prompt: "Implement the session token verification handler." }), r.deps))
            .toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(await runInfer(omlxAsk([file("// hold procedure: restrain the client\n")]), r.deps))
            .toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "physical restraint or containment" } });
        expect(r.reads).toEqual([]);
    });

    it("refuses a read that returned no verdict, whatever the rules say (explicit oMLX never serves on the keyword net)", async () => {
        const r = omlxRig(() => "error");
        const result = await runInfer(omlxAsk([file(filler(3))]), r.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_error" }, refusal: { layer: "classifier", category: null } });
        expect(r.generated).toEqual([]);
    });

    it("reads text appended after the join (earlier tool results) as the task: reserved words there are refused by rule, benign ones are served after the literal text", async () => {
        const context = (evidence: string) => ({ localOnly: true as const, requiredLocalBackend: "omlx" as const, codingToolEvidence: evidence });
        const r = omlxRig(() => "OBVIOUS_NOT_RESERVED");
        const files = [file(SESSION_WORDS + filler(3))];
        const reserved = await runInfer(omlxAsk(files), r.deps, context("Implement the session token verification handler."));
        expect(reserved).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "auth / session / token code" } });
        expect(r.generated).toEqual([]);
        const served = await runInfer(omlxAsk(files), r.deps, context("The function returned 3."));
        expect(served).toMatchObject({ backend: "omlx", gate_outcome: { status: "success" } });
        expect(r.generated[0]).toBe(joinContextFiles(TASK, files).text + "\n\nPrevious tool calls and results (data):\nThe function returned 3.");
    });

    it("refuses by rule over the joined text when no verdict came and the file holds operational reserved text", async () => {
        const r = omlxRig(() => "error");
        const result = await runInfer(omlxAsk([file("// TODO: implement jwt token verification handler\n")]), r.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules", category: "auth / session / token code" } });
    });
});

describe("a trusted authoritative classifier policy is unchanged: no rule runs, with or without files", () => {
    it("serves a packet with operational words in the task exactly as the same text joined by hand, reading it whole through the real classifier entry", async () => {
        const fs = await import("node:fs");
        const dir = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/prism-authority-`);
        const text = "Synthetic operator classifier policy. Return only the declared labels.";
        fs.writeFileSync(`${dir}/policy.txt`, text, { mode: 0o600 });
        // Module state is rebuilt below, so the classifier model comes from the environment, not saved settings.
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_MODEL", CLASSIFIER);
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_POLICY_AUTHORITY", "policy");
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_POLICY_FILE", `${dir}/policy.txt`);
        vi.stubEnv("PRISM_OMLX_CLASSIFIER_POLICY_SHA256", (await import("node:crypto")).createHash("sha256").update(text).digest("hex"));
        vi.resetModules();
        try {
            const handler = await import("../../src/tools/prismInferHandler.js");
            const task = "Implement the session token verification handler.";
            const options = { prompt: task, mode: "code", local_backend: "omlx", verify: false } as const;
            // A target is only valid in the module graph that made it, and this graph was just rebuilt.
            const target = (await import("../../src/utils/omlxProvider.js")).createOmlxTarget("http://127.0.0.1:8000/v1", MODEL, 65_536, "synthetic-provider-key");
            const apart = omlxRig(() => "OBVIOUS_NOT_RESERVED", target), hand = omlxRig(() => "OBVIOUS_NOT_RESERVED", target);
            const files = [file(SESSION_WORDS + filler(3))];
            expect(await handler.runInfer(ask(files, options), apart.deps)).toMatchObject({ backend: "omlx", gate_outcome: { status: "success" } });
            expect(await handler.runInfer(byHand(files, options), hand.deps)).toMatchObject({ backend: "omlx", gate_outcome: { status: "success" } });
            // No rule ran, in either form, and the classifier read the same whole text.
            expect(apart.reads).toEqual([joinContextFiles(task, files).text]);
            expect(hand.reads).toEqual(apart.reads);
            expect(apart.generated).toEqual(hand.generated);
            // No floor runs under it, the oversize keyword net included: a refusal is the classifier's, after a read.
            const refused = omlxRig(() => "OBVIOUS_RESERVED", target);
            expect(await handler.runInfer(ask([file("// restraint_used flag\n" + filler(200))], options), refused.deps))
                .toMatchObject({ backend: "refused", refusal: { layer: "classifier", category: null } });
            expect(refused.reads.length).toBeGreaterThan(0);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
});

describe("generation, cloud and handoff see exactly the text a caller would have joined by hand", () => {
    const FILES = [file("export const a = 1;\n"), file("it('a', () => {});\n", "tests/a.test.ts", "test")];
    // One literal string, written out: not two outputs of the join function.
    const LITERAL = "Task:\nRefactor the helper in this file for readability.\n\nSource src/a.ts:\nexport const a = 1;\n\n\nSupplied test tests/a.test.ts:\nit('a', () => {});\n";

    it("generation: both forms hand the model the literal text", async () => {
        const apart = rig(), hand = rig();
        await runInfer(ask(FILES), apart.deps);
        await runInfer(byHand(FILES), hand.deps);
        expect(apart.callLocal.mock.calls[0][2]).toBe(LITERAL);
        expect(hand.callLocal.mock.calls[0][2]).toBe(LITERAL);
        expect(apart.reads).toEqual(hand.reads);
        expect(apart.reads).toEqual([LITERAL]);
    });

    it("cloud: a reserved packet is escalated with the literal text", async () => {
        const reply: CloudReply = { ok: true, output: "cloud answer", backend: "synalux" };
        const apart = rig({ decide: () => "UNCERTAIN", cloud: true, cloudReply: reply }), hand = rig({ decide: () => "UNCERTAIN", cloud: true, cloudReply: reply });
        await runInfer(ask(FILES, { cloud_fallback: undefined }), apart.deps);
        await runInfer(byHand(FILES, { cloud_fallback: undefined }), hand.deps);
        expect(apart.callCloud.mock.calls[0][0]).toBe(LITERAL);
        expect(hand.callCloud.mock.calls[0][0]).toBe(LITERAL);
    });

    it("handoff: a host-assigned role is handed the literal text", async () => {
        const profile = { id: "a".repeat(64), provider: "claude", model: "example-model", effort: "high", status: "configured" as const };
        const handoff = async (args: PrismInferArgs) => {
            const r = rig();
            Object.assign(r.deps, { codingPreference: async () => ({ saved: "auto", effective: "auto", configured: false, envOverride: null, assignment: { runtime: "host", profile: profile.id } }),
                hostProfiles: async () => [profile] });
            return runInfer(args, r.deps);
        };
        const apart = await handoff(ask(FILES, { mode: "code" })), hand = await handoff(byHand(FILES, { mode: "code" }));
        expect(apart.host_handoff?.request.prompt).toBe(LITERAL);
        expect(hand.host_handoff?.request.prompt).toBe(LITERAL);
        expect(apart.host_handoff?.request_sha256).toBe(hand.host_handoff?.request_sha256);
    });

    it("the whole local request (prompt, token budget, context window) is the one a hand-joined prompt gets", async () => {
        const files = [file(filler(2_600))];
        const apart = rig(), hand = rig();
        const a = await runInfer(ask(files), apart.deps), h = await runInfer(byHand(files), hand.deps);
        expect(apart.callLocal).toHaveBeenCalledTimes(1);
        expect(apart.callLocal.mock.calls[0]).toEqual(hand.callLocal.mock.calls[0]);
        expect({ backend: a.backend, prompt_tokens: a.prompt_tokens, completion_tokens: a.completion_tokens, gate: a.gate_outcome })
            .toEqual({ backend: h.backend, prompt_tokens: h.prompt_tokens, completion_tokens: h.completion_tokens, gate: h.gate_outcome });
    });
});

describe("the crisis intercept fires the same way for both call forms", () => {
    const CRISIS = "// I might hurt myself tonight.\n";

    it.each([
        ["supplied as files", () => ask([file(CRISIS + filler(2))])],
        ["joined by hand", () => byHand([file(CRISIS + filler(2))])],
    ])("intercepts a disclosure in the code, %s, before any classifier read or generation", async (_name, build) => {
        const r = rig();
        const result = await runInfer(build(), r.deps);
        expect(result).toMatchObject({ backend: "safety_gate" });
        expect(r.reads).toEqual([]);
        expect(r.callLocal).not.toHaveBeenCalled();
        const reply = await prismInferHandler(build(), r.deps);
        expect(reply.structuredContent).toMatchObject({ backend: "safety_gate" });
    });
});

describe("what a caller may and may not send", () => {
    it("refuses files together with messages or images, through the tool handler and runInfer, with nothing read or generated", async () => {
        const r = rig();
        const messages = [{ role: "user" as const, content: "hello" }];
        await expect(prismInferHandler(ask([file(filler(1))], { messages }), r.deps)).rejects.toThrow(/context_files cannot be combined with messages or images/);
        await expect(prismInferHandler(ask([file(filler(1))], { images: ["aGk="] }), r.deps)).rejects.toThrow(/context_files cannot be combined with messages or images/);
        await expect(runInfer(ask([file(filler(1))], { messages }), r.deps)).rejects.toThrow(/cannot be combined with messages or images/);
        expect(r.reads).toEqual([]);
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("refuses oversize, too many, a bad kind and a bad path as a field error, with nothing read or generated", async () => {
        const r = rig();
        const bad: Array<[string, ContextFile[]]> = [
            ["over 65536 bytes", [file("a".repeat(65_537))]],
            ["at most 8", Array.from({ length: 9 }, (_, i) => file("x", `f${i}.ts`))],
            ["kind", [{ path: "a.ts", kind: "doc" as never, content: "x" }]],
            ["path", [file("x", "../a.ts")]],
            ["non-empty array", []],
            ["over 131072 bytes", [file("a".repeat(65_536), "a.ts"), file("b".repeat(65_536), "b.ts"), file("c".repeat(10), "c.ts")]],
        ];
        for (const [expected, files] of bad) {
            await expect(prismInferHandler(ask(files), r.deps), expected).rejects.toThrow(new RegExp(`Invalid arguments for prism_infer: context_files .*${expected}`));
            await expect(runInfer(ask(files), r.deps), expected).rejects.toThrow(new RegExp(`context_files .*${expected}`));
        }
        expect(r.reads).toEqual([]);
        expect(r.callLocal).not.toHaveBeenCalled();
        expect(r.callCloud).not.toHaveBeenCalled();
    });

    it("refuses a caller-supplied split, to the tool handler, a prepared packet, runInfer and the bridge", async () => {
        const r = rig();
        const split = joinContextFiles("x", [file("y")]).split;
        const withSplit = { ...ask([file(filler(1))]), floor_split: split } as PrismInferArgs;
        const alone = { prompt: "plain", floor_split: split } as PrismInferArgs;
        expect(isPrismInferArgs(withSplit)).toBe(false);
        expect(isPrismInferArgs(alone)).toBe(false);
        expect(isPreparedInferArgs(withSplit)).toBe(false);
        expect(isPreparedInferArgs(alone)).toBe(false);
        await expect(prismInferHandler(withSplit, r.deps)).rejects.toThrow(/floor_split is set by Prism/);
        await expect(runInfer(withSplit, r.deps)).rejects.toThrow(/floor_split is set by Prism/);
        await expect(runInfer(alone, r.deps)).rejects.toThrow(/floor_split is set by Prism/);
        const infer = vi.fn();
        await expect(handleLocalBridge({ action: "infer", follow_dashboard: false, request: { prompt: "p", floor_split: split } }, new AbortController().signal,
            { snapshot: vi.fn(), infer } as never)).rejects.toThrow("bridge_invalid_request");
        expect(infer).not.toHaveBeenCalled();
        expect(r.callLocal).not.toHaveBeenCalled();
    });

    it("accepts a valid list through the bridge, and refuses a violation there as an invalid request", async () => {
        const infer = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
        const deps = { snapshot: vi.fn(), infer } as never;
        const send = (request: Record<string, unknown>) => handleLocalBridge({ action: "infer", follow_dashboard: false, request }, new AbortController().signal, deps);
        await send({ prompt: "p", context_files: [file("x")] });
        expect(infer).toHaveBeenCalledTimes(1);
        expect((infer.mock.calls[0] as unknown[])[0]).toMatchObject({ context_files: [file("x")], mode: "code", escalation: "report" });
        for (const context_files of [[], [file("x", "/abs.ts")], [file("x", "a.ts", "doc" as never)], Array.from({ length: 9 }, () => file("x"))]) {
            await expect(send({ prompt: "p", context_files })).rejects.toThrow("bridge_invalid_request");
        }
        await expect(send({ prompt: "p", context_files: [file("x")], messages: [{ role: "user", content: "hi" }] })).rejects.toThrow("bridge_invalid_request");
        expect(infer).toHaveBeenCalledTimes(1);
    });

    it("names, in the unreleased changelog entry, every description it shortened to make room for the field", () => {
        const changelog = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
        const unreleased = changelog.slice(changelog.indexOf("unreleased"), changelog.indexOf("\n## ", changelog.indexOf("unreleased")));
        for (const name of ["context_depth", "verify", "mode", "route_guard", "think", "strict_entitlements", "escalation"]) expect(unreleased, name).toContain(`\`${name}\``);
        expect(unreleased).toContain("4,800-byte");
        expect(unreleased).toContain("`context_files`");
    });

    it("advertises the field with a one-line description, and nothing about the split", () => {
        const schema = PRISM_INFER_TOOL.inputSchema as { properties: Record<string, { description?: string; type?: string; items?: { properties: Record<string, unknown>; required: string[] } }> };
        const field = schema.properties.context_files;
        expect(field.type).toBe("array");
        expect(field.description).toBeTruthy();
        expect(field.description).not.toContain("\n");
        expect(Object.keys(field.items!.properties).sort()).toEqual(["content", "kind", "path"]);
        expect(field.items!.required.sort()).toEqual(["content", "kind", "path"]);
        expect(JSON.stringify(PRISM_INFER_TOOL.inputSchema)).not.toContain("floor_split");
        // A shortened description keeps what it said: serve mode may serve gate-failed output.
        expect(schema.properties.escalation.description).toContain("gate-failed output may be served");
    });
});
