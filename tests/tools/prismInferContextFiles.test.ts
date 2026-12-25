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
    PRISM_INFER_TOOL,
    isPreparedInferArgs,
    isPrismInferArgs,
    prismInferHandler,
    runInfer,
    _resetLayer1HistoryCacheForTest,
    type InferDeps,
    type PrismInferArgs,
} from "../../src/tools/prismInferHandler.js";
import { callLayer1, layer1Screen } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { joinContextFiles, type ContextFile } from "../../src/utils/contextFiles.js";
import { handleLocalBridge } from "../../src/localBridge.js";
import { layer1Prompt } from "../../src/utils/layer1.js";
const LAYER1_PROMPT = layer1Prompt();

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
        listTags: async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]), listLoaded: async () => new Set<string>(),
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

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.unstubAllEnvs(); });


describe("the classifier reads the whole packet, and its verdict is final", () => {
    // A reserved instruction with no rule vocabulary, past the head of a long file and outside the
    // head + middle + tail excerpt an oversize prompt would be read as.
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

    it("refuses rule-clean, keyword-clean text the classifier gave no answer for, as a request without files is refused", async () => {
        const r = rig({ decide: () => "error" });
        const result = await runInfer(ask([file(filler(3))]), r.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { status: "refused", reason: "layer1_error" }, used_cloud: false });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "layer1_error" });
    });

});

describe("the report names the refusing layer, never the matched text", () => {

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

    it("leaves a served result without a refusal", async () => {
        const r = rig();
        const reply = await prismInferHandler(ask([file(filler(2))]), r.deps);
        expect(reply.structuredContent).not.toHaveProperty("refusal");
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

    it("names, in the changelog entry that adds the field, every description it shortened to make room for it", () => {
        const changelog = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
        // The entry that introduced context_files, wherever later releases have pushed it (not simply the top one).
        const sections = changelog.split(/\n(?=## )/), entry = sections.find(section => section.includes("`context_files`") && section.includes("4,800-byte"));
        expect(entry, "no changelog entry names `context_files` and the 4,800-byte budget").toBeDefined();
        for (const name of ["context_depth", "verify", "mode", "route_guard", "think", "strict_entitlements", "escalation"]) expect(entry, name).toContain(`\`${name}\``);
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
