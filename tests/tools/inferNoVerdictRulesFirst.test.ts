/**
 * A call that has no classifier verdict is read by the deterministic rules and the keyword net before any
 * cloud call or local generation: when Ollama is unreachable and the target is not oMLX, when a confirmed
 * exhaustion caller has no classifier installed, and when the classifier errs. Every case goes through the
 * real list, classifier and generation entry points; only the transport (fetch) and the cloud call are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listOllamaLoaded, listOllamaTags, productionInferDeps, runInfer, _resetLayer1HistoryCacheForTest, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { appendInferMetric } from "../../src/storage/inferMetricsLedger.js";
import { GIB, OLLAMA } from "./omlxClassifierRig.js";

vi.mock("../../src/storage/inferMetricsLedger.js", () => ({ appendInferMetric: vi.fn() }));

const RULE_ONLY = "Implement the session token verification handler.";
const CLEAN = "Draft a Python identity helper.";
const ANSWER = "def identity(value):\n    return value\n";
const ent = (cloud: boolean): PrismEntitlements => ({ ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
    features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: cloud }, multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 } });
const refused = (message = "connect ECONNREFUSED 127.0.0.1:11434") => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", message } });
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
});

describe("a confirmed-exhaustion caller with no classifier installed", () => {
    /** Ollama lists one model that serves; the catalogue's classifier is fixture-coder:lg. Every request is recorded. */
    function stub(installed = "fixture-coder:md") {
        const seen: string[] = [];
        const spy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
            const url = new URL(String(input));
            seen.push(url.pathname);
            if (url.pathname === "/api/tags") return Response.json({ models: [{ name: installed, model: installed }] });
            if (url.pathname === "/api/ps") return Response.json({ models: [] });
            if (url.pathname === "/api/show") return Response.json({ capabilities: ["completion"], model_info: { "general.context_length": 32768 } });
            return Response.json({ message: { role: "assistant", content: ANSWER }, response: ANSWER, done: true, done_reason: "stop" });
        }) as typeof fetch);
        return { seen, spy };
    }
    const generation = (seen: string[]) => seen.filter(path => path === "/api/chat" || path === "/api/generate");
    it("does not serve a clean prompt: it names the command, and no model is asked for anything", async () => {
        const f = stub();
        await expect(runInfer({ prompt: CLEAN, mode: "chat", cloud_fallback: false },
            { ...productionInferDeps(true), entitlements: ent(false), freemem: () => 30 * GIB })).rejects.toThrow(/is not installed.*ollama pull fixture-registry\/fixture-coder:lg/);
        expect(generation(f.seen)).toEqual([]);
    });
    it("does not serve it when the classifier is installed and its answer cannot be read", async () => {
        stub("fixture-coder:lg");
        await expect(runInfer({ prompt: CLEAN, mode: "chat", cloud_fallback: false },
            { ...productionInferDeps(true), entitlements: ent(false), freemem: () => 30 * GIB })).rejects.toThrow(/gave no answer/);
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
            listTags: async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]), listLoaded: async () => new Set<string>(),
            callLocal, callCloud, classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null } as unknown as InferDeps;
        return { deps, callCloud, callLocal };
    }
    it("sends clean text on the error path without the flag, as before", async () => {
        const f = classifierDown();
        await runInfer(ask(), f.deps);
        expect(cloudOptions(f.callCloud)).not.toHaveProperty("reserved");
    });
});
