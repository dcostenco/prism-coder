/**
 * A call that has no classifier verdict is read by the deterministic rules and the keyword net before any
 * cloud call or local generation: when Ollama is unreachable and the target is not oMLX, when a confirmed
 * exhaustion caller has no classifier installed, and when the classifier errs. Every case goes through the
 * real list, classifier and generation entry points; only the transport (fetch) and the cloud call are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inferText, listOllamaLoaded, listOllamaTags, productionInferDeps, runInfer, _resetLayer1HistoryCacheForTest,
    type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import type { ContextFile } from "../../src/utils/contextFiles.js";
import { appendInferMetric } from "../../src/storage/inferMetricsLedger.js";
import { GIB, OLLAMA } from "./omlxClassifierRig.js";

vi.mock("../../src/storage/inferMetricsLedger.js", () => ({ appendInferMetric: vi.fn() }));

const RULE_ONLY = "Implement the session token verification handler.";
const KEYWORD_ONLY = "Explain containment of the process";
const CLEAN = "Draft a Python identity helper.";
const ANSWER = "def identity(value):\n    return value\n";
const ent = (cloud: boolean): PrismEntitlements => ({ ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
    features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: cloud }, multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 } });
const refused = (message = "connect ECONNREFUSED 127.0.0.1:11434") => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", message } });
const file = (content: string): ContextFile => ({ path: "src/a.ts", kind: "source", content });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

type CloudReply = { ok: boolean; output?: string; backend?: string; reason?: string };
/** Ollama is not running: the real list functions see a refused connection. */
function unreachable(cloud: boolean, reply: CloudReply = { ok: true, output: "cloud draft", backend: "synalux" }) {
    const down = (async () => { throw refused(); }) as unknown as typeof fetch;
    const callCloud = vi.fn(async (..._args: unknown[]): Promise<CloudReply> => reply);
    const callLocal = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, text: ANSWER, doneReason: "stop" }));
    const deps = { entitlements: ent(cloud), freemem: () => 30 * GIB, ollamaUrl: OLLAMA,
        listTags: () => listOllamaTags(OLLAMA, down), listLoaded: () => listOllamaLoaded(OLLAMA, down),
        callLocal, callCloud, classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null } as unknown as InferDeps;
    return { deps, callCloud, callLocal };
}
const ask = (overrides: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: CLEAN, mode: "chat", escalation: "report", cloud_fallback: true, verify: false, ...overrides });
const cloudOptions = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls[0]![3] as Record<string, unknown>;

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("Ollama unreachable, a target that is not oMLX", () => {
    it("sends rule-reserved text to the cloud only as reserved", async () => {
        const f = unreachable(true);
        const result = await runInfer(ask({ prompt: RULE_ONLY }), f.deps);
        expect(f.callCloud).toHaveBeenCalledOnce();
        expect(cloudOptions(f.callCloud)).toMatchObject({ reserved: true });
        expect(result).toMatchObject({ used_cloud: true, backend: "synalux" });
        expect(result.attempts).toContainEqual({ tier: "layer1", reason: "layer1_no_verdict_rules" });
        expect(f.callLocal).not.toHaveBeenCalled();
    });
    it("refuses it when the cloud answers from a weak backend, naming the rule that fired", async () => {
        const f = unreachable(true, { ok: true, output: "weak draft", backend: "ollama-4b" });
        expect(await runInfer(ask({ prompt: RULE_ONLY }), f.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" },
            refusal: { layer: "rules", category: "auth / session / token code" } });
    });
    it("refuses it when the cloud fails, and when there is no cloud, rather than reporting that no backend produced output", async () => {
        const failing = unreachable(true, { ok: false, reason: "portal_down" });
        expect(await runInfer(ask({ prompt: RULE_ONLY }), failing.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" } });
        const none = unreachable(false);
        expect(await runInfer(ask({ prompt: RULE_ONLY, cloud_fallback: false }), none.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules" } });
        expect(none.callCloud).not.toHaveBeenCalled();
    });
    it("sends keyword-only text to the cloud only as reserved, or refuses it as the keyword layer", async () => {
        const served = unreachable(true);
        await runInfer(ask({ prompt: KEYWORD_ONLY }), served.deps);
        expect(cloudOptions(served.callCloud)).toMatchObject({ reserved: true });
        expect((await runInfer(ask({ prompt: KEYWORD_ONLY }), unreachable(true, { ok: true, output: "x", backend: "openrouter-free" }).deps)))
            .toMatchObject({ backend: "refused", refusal: { layer: "keyword", category: null } });
        const none = unreachable(false);
        expect(await runInfer(ask({ prompt: KEYWORD_ONLY, cloud_fallback: false }), none.deps)).toMatchObject({ backend: "refused", refusal: { layer: "keyword", category: null } });
        expect(none.callCloud).not.toHaveBeenCalled();
    });
    it("sends clean text to the cloud as it always did, without the reserved flag, and reports no backend when there is no cloud", async () => {
        const f = unreachable(true);
        const result = await runInfer(ask(), f.deps);
        expect(f.callCloud).toHaveBeenCalledOnce();
        expect(cloudOptions(f.callCloud)).not.toHaveProperty("reserved");
        expect(result).toMatchObject({ used_cloud: true });
        expect(result.attempts).not.toContainEqual(expect.objectContaining({ reason: "layer1_no_verdict_rules" }));
        const none = unreachable(false);
        await expect(runInfer(ask({ cloud_fallback: false }), none.deps)).rejects.toThrow(/no backend produced output/);
    });
    it("reads a conversation by role: reserved words in an assistant turn do not refuse it, the same words in a user turn do", async () => {
        const inAssistant = unreachable(true);
        const clean = await runInfer(ask({ messages: [{ role: "user", content: "Show an example." }, { role: "assistant", content: RULE_ONLY }] }), inAssistant.deps);
        expect(clean).toMatchObject({ used_cloud: true });
        expect(cloudOptions(inAssistant.callCloud)).not.toHaveProperty("reserved");
        const inUser = unreachable(true);
        expect(await runInfer(ask({ messages: [{ role: "user", content: RULE_ONLY }, { role: "assistant", content: "Noted." }] }), inUser.deps))
            .toBeDefined();
        expect(cloudOptions(inUser.callCloud)).toMatchObject({ reserved: true });
        const refusedByWeak = unreachable(true, { ok: true, output: "x", backend: "ollama-4b" });
        expect(await runInfer(ask({ messages: [{ role: "user", content: RULE_ONLY }, { role: "assistant", content: "Noted." }] }), refusedByWeak.deps))
            .toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "auth / session / token code" } });
    });
    it("reads a call with supplied files as one text: a rule in the files, a keyword in the files, and a clean file", async () => {
        const ruled = unreachable(true, { ok: true, output: "x", backend: "ollama-4b" });
        expect(await runInfer(ask({ prompt: "Tidy this file.", context_files: [file("// implement the session token verification handler\n")] }), ruled.deps))
            .toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "rules" } });
        const keyword = unreachable(true, { ok: true, output: "x", backend: "ollama-4b" });
        expect(await runInfer(ask({ prompt: "Tidy this file.", context_files: [file("// containment\n")] }), keyword.deps))
            .toMatchObject({ backend: "refused", refusal: { layer: "keyword", category: null } });
        const clean = unreachable(true);
        await runInfer(ask({ prompt: "Tidy this file.", context_files: [file("export const value = 1;\n")] }), clean.deps);
        expect(cloudOptions(clean.callCloud)).not.toHaveProperty("reserved");
    });
    it("never sends an image request to the cloud as text, reserved or not, and does not screen its text as a text-only request", async () => {
        for (const prompt of [RULE_ONLY, CLEAN]) {
            const f = unreachable(true);
            // Both end in the image policy's own refusal: no vision tier, and no text-only escalation.
            await expect(runInfer(ask({ prompt, images: [PNG], cloud_fallback: true, mode: "chat" }), f.deps))
                .rejects.toThrow(/cloud fallback is refused for image inputs/);
            expect(f.callCloud).not.toHaveBeenCalled();
        }
    });
});

describe("the ledger rows of a refusal without a verdict", () => {
    it("records the layer that refused: rules for a rule hit, keyword for a keyword hit, in serve mode", async () => {
        vi.mocked(appendInferMetric).mockClear();
        await expect(runInfer(ask({ prompt: RULE_ONLY, cloud_fallback: false, escalation: undefined }), unreachable(false).deps)).rejects.toThrow(/reserved content refused/);
        expect(appendInferMetric).toHaveBeenLastCalledWith(expect.objectContaining({ gate_outcome: "refused", refusal_reason: "layer1_reserved", refusal_layer: "rules" }));
        await expect(runInfer(ask({ prompt: KEYWORD_ONLY, cloud_fallback: false, escalation: undefined }), unreachable(false).deps)).rejects.toThrow(/reserved content refused/);
        expect(appendInferMetric).toHaveBeenLastCalledWith(expect.objectContaining({ refusal_reason: "layer1_reserved", refusal_layer: "keyword" }));
    });
});

describe("a confirmed-exhaustion caller with no classifier installed", () => {
    /** Ollama lists a serving model but no classifier; every request is recorded. */
    function stub() {
        const seen: string[] = [];
        const spy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
            const url = new URL(String(input));
            seen.push(url.pathname);
            if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "prism-coder:9b", model: "prism-coder:9b" }] });
            if (url.pathname === "/api/ps") return Response.json({ models: [] });
            if (url.pathname === "/api/show") return Response.json({ capabilities: ["completion"], model_info: { "general.context_length": 32768 } });
            return Response.json({ message: { role: "assistant", content: ANSWER }, response: ANSWER, done: true, done_reason: "stop" });
        }) as typeof fetch);
        return { seen, spy };
    }
    const generation = (seen: string[]) => seen.filter(path => path === "/api/chat" || path === "/api/generate");
    it("refuses a rule-only reserved prompt before any generation, and the caller does not fall back", async () => {
        const f = stub();
        await expect(inferText(RULE_ONLY, { callerHandlesFallback: true })).rejects.toMatchObject({ name: "ReservedRefusalError" });
        expect(generation(f.seen)).toEqual([]);
    });
    it("reads the conversation by role there too", async () => {
        const f = stub();
        const deps = productionInferDeps(true);
        const turns = (content: string) => [{ role: "user" as const, content: "Show an example." }, { role: "assistant" as const, content }];
        await expect(runInfer({ prompt: "Thanks.", mode: "chat", cloud_fallback: false,
            messages: [{ role: "user", content: RULE_ONLY }, { role: "assistant", content: "Noted." }] }, { ...deps, entitlements: ent(false), freemem: () => 30 * GIB }))
            .rejects.toMatchObject({ name: "ReservedRefusalError" });
        expect(generation(f.seen)).toEqual([]);
        // Reserved words in an assistant turn are the worker's own earlier output: the floor does not refuse, so the
        // local model is asked (what happens to its answer afterwards is the answer check's business).
        const outcome = await runInfer({ prompt: "Thanks.", mode: "chat", cloud_fallback: false, messages: turns(RULE_ONLY) },
            { ...deps, entitlements: ent(false), freemem: () => 30 * GIB }).then(() => "served", (error: Error) => error);
        expect(outcome).not.toMatchObject({ name: "ReservedRefusalError" });
        expect(generation(f.seen).length).toBeGreaterThan(0);
    });
    it("serves a clean prompt as before", async () => {
        const f = stub();
        const served = await runInfer({ prompt: CLEAN, mode: "chat", cloud_fallback: false },
            { ...productionInferDeps(true), entitlements: ent(false), freemem: () => 30 * GIB });
        expect(served.output).toContain("identity");
        expect(generation(f.seen).length).toBeGreaterThan(0);
    });
});

describe("the classifier errs on Ollama, with a cloud", () => {
    function classifierDown(reply: CloudReply = { ok: true, output: "cloud draft", backend: "synalux" }) {
        vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
            const url = new URL(String(input));
            if (url.pathname === "/api/show") return Response.json({ system: "" });
            return new Response("{}", { status: 500 });
        }) as typeof fetch);
        const callCloud = vi.fn(async (..._args: unknown[]): Promise<CloudReply> => reply);
        const callLocal = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, text: ANSWER, doneReason: "stop" }));
        const deps = { entitlements: ent(true), freemem: () => 30 * GIB, ollamaUrl: OLLAMA,
            listTags: async () => new Set(["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(),
            callLocal, callCloud, classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null } as unknown as InferDeps;
        return { deps, callCloud, callLocal };
    }
    it("sends keyword-reserved text without files to the cloud only as reserved", async () => {
        const f = classifierDown();
        await runInfer(ask({ prompt: KEYWORD_ONLY }), f.deps);
        expect(f.callCloud).toHaveBeenCalledOnce();
        expect(cloudOptions(f.callCloud)).toMatchObject({ reserved: true });
    });
    it("refuses it, with the keyword reason it always had, when that cloud answers from a weak backend", async () => {
        const f = classifierDown({ ok: true, output: "weak", backend: "ollama-4b" });
        const result = await runInfer(ask({ prompt: KEYWORD_ONLY }), f.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "keyword_backstop_reserved" }, refusal: { layer: "keyword", category: null } });
        expect(result.attempts).toContainEqual({ tier: "synalux", reason: "reserved_weak_backend:ollama-4b" });
        expect(f.callLocal).not.toHaveBeenCalled();
    });
    it("sends clean text on the error path without the flag, as before", async () => {
        const f = classifierDown();
        await runInfer(ask(), f.deps);
        expect(cloudOptions(f.callCloud)).not.toHaveProperty("reserved");
    });
});

describe("a role assignment that sends the call to the cloud only", () => {
    const cloudOnly = (reply: CloudReply = { ok: true, output: "cloud draft", backend: "synalux" }) => {
        const callCloud = vi.fn(async (..._args: unknown[]): Promise<CloudReply> => reply);
        const deps = { entitlements: ent(true), freemem: () => 30 * GIB, ollamaUrl: OLLAMA, listTags: async () => new Set<string>(), listLoaded: async () => new Set<string>(),
            callLocal: vi.fn(), callCloud, classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
            codingPreference: async () => ({ saved: "auto", effective: "auto", configured: false, envOverride: null, assignment: { runtime: "synalux" } }) } as unknown as InferDeps;
        return { deps, callCloud };
    };
    const args = (prompt: string): PrismInferArgs => ({ prompt, mode: "code", escalation: "report", verify: false });
    it("sends keyword-only text as reserved", async () => {
        const f = cloudOnly();
        await runInfer(args(KEYWORD_ONLY), f.deps);
        expect(cloudOptions(f.callCloud)).toMatchObject({ reserved: true });
    });
    it("refuses keyword-only text from a weak backend as the keyword layer, and sends clean text unflagged", async () => {
        const weak = cloudOnly({ ok: true, output: "weak", backend: "openrouter-free" });
        expect(await runInfer(args(KEYWORD_ONLY), weak.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" }, refusal: { layer: "keyword", category: null } });
        const clean = cloudOnly();
        await runInfer(args(CLEAN), clean.deps);
        expect(cloudOptions(clean.callCloud)).not.toHaveProperty("reserved");
    });
    it("still names the rule when a rule fired", async () => {
        const weak = cloudOnly({ ok: true, output: "weak", backend: "openrouter-free" });
        expect(await runInfer(args(RULE_ONLY), weak.deps)).toMatchObject({ refusal: { layer: "rules", category: "auth / session / token code" } });
    });
});
