/**
 * The saved Ollama coder thinking choice, through runInfer: what the FIRST generation call carries.
 * callLocal's 8th argument is the think flag sent to Ollama.
 */
import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from "vitest";
import { runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { passingAnswerCheck } from "../fixtures/answerCheckPolicy.js";
import { closeOllamaShow, ollamaShow } from "../fixtures/ollamaShow.js";
import { _setCacheForTest, _resetEntitlementsForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";

const GB = 1024 ** 3;
const CODER = "fixture-coder:lg";
const REVIEWER = "fixture-coder:md";
const PLAIN = "synthetic-plain-coder:7b";

const ent: PrismEntitlements = {
    plan: "plan-synthetic-a",
    model_ceiling: "27b",
    daily_infer_limit: 100_000,
    max_tokens: 4096,
    max_seats: 3,
    features: {
        cloud_fallback: false,
        grounding_verifier: false,
        knowledge_search_unlimited: true,
        session_memory_unlimited: true,
        analytics_dashboard: true,
    },
    upgrade_url: "https://synalux.ai/pricing",
};

beforeEach(() => _setCacheForTest(ent, 60_000));
afterAll(() => _resetEntitlementsForTest());

type Choice = "auto" | "on" | "off";
type Reply = { ok: true; text: string; doneReason: string } | { ok: false; reason: string };
const ANSWER: Reply = { ok: true, text: "export function add(a, b) { return a + b; }", doneReason: "stop" };

/** A saved Ollama coder (and reviewer) and a saved thinking choice. Replies may depend on the think flag. */
function deps(choice: Choice, reply: (think: boolean) => Reply = () => ANSWER, extra: { prefersThinking?: boolean; reviewer?: string; probeThinking?: InferDeps["probeThinking"]; ollamaUrl?: string } = {}) {
    const thinkFlags: boolean[] = [];
    const callLocal = vi.fn(async (...a: unknown[]) => {
        const think = a[7] as boolean;
        thinkFlags.push(think);
        return reply(think);
    });
    const d = {
        freemem: () => 30 * GB,
        listTags: async () => new Set([CODER, REVIEWER, PLAIN]),
        listLoaded: async () => new Set<string>(),
        callLocal,
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        ollamaUrl: extra.ollamaUrl ?? "http://localhost:11434",
        // A model that can think, unless a test says otherwise (an ollamaUrl means the real check against that server).
        ...(extra.ollamaUrl ? {} : { probeThinking: extra.probeThinking ?? vi.fn(async () => true) }),
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED" as const),
        probeNumCtx: async () => null,
        probeTemplateOverhead: async () => 64,
        codingPreference: async () => ({ saved: "ollama", effective: "ollama", configured: true, envOverride: null,
            models: { ollama: { coder: CODER, reviewer: extra.reviewer ?? REVIEWER } } }),
        selectedOllamaModel: async (_url: string, id: string) => ({ tag: id, ctxTokens: 32_768, weightsGb: 1, minFreeGb: 3,
            ...(extra.prefersThinking === undefined ? {} : { prefersThinking: extra.prefersThinking }) }),
        coderThinking: vi.fn(async () => choice),
        ...passingAnswerCheck,
    } as unknown as InferDeps;
    return { d, thinkFlags };
}

const code = (extra: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Write add(a, b) in JavaScript.", mode: "code", ...extra });

describe("the saved Ollama coder thinking choice", () => {
    it("off: a saved-role coder call that omits think sends think=false", async () => {
        const { d, thinkFlags } = deps("off");
        await runInfer(code(), d);
        expect(thinkFlags[0]).toBe(false);
    });

    it("off: an explicit Ollama backend and model still get the saved choice (explicit model overrides only the model)", async () => {
        const { d, thinkFlags } = deps("off");
        await runInfer(code({ local_backend: "ollama", local_model: CODER }), d);
        expect(thinkFlags[0]).toBe(false);
    });

    it("on: thinking is requested for a model whose own default is no thinking", async () => {
        const auto = deps("auto", undefined, { prefersThinking: false }), on = deps("on", undefined, { prefersThinking: false });
        await runInfer(code(), auto.d);
        await runInfer(code(), on.d);
        expect(auto.thinkFlags[0], "the automatic rule follows the model's default here, or this test proves nothing").toBe(false);
        expect(on.thinkFlags[0]).toBe(true);
    });

    it("on: a reasoning-only answer still gets its one think=false retry", async () => {
        const { d, thinkFlags } = deps("on", think => think ? { ok: false, reason: "think_only" } : ANSWER);
        const r = await runInfer(code(), d);
        expect(thinkFlags).toEqual([true, false]);
        expect((r.attempts ?? []).map(a => a.reason)).toContain("think_only_retry");
    });

    it("auto leaves today's behaviour: the first call carries what the automatic rule decides", async () => {
        // The synthetic automatic rule thinks in code mode unless the model prefers not to.
        for (const [prefersThinking, expected] of [[undefined, true], [true, true], [false, false]] as const) {
            const { d, thinkFlags } = deps("auto", undefined, { prefersThinking });
            await runInfer(code(), d);
            expect(thinkFlags[0]).toBe(expected);
        }
    });

    it("an explicit think always wins", async () => {
        const { d, thinkFlags } = deps("off");
        await runInfer(code({ think: true }), d);
        expect(thinkFlags[0]).toBe(true);
    });

    it("the reviewer, on the very model the coder uses, and chat calls are unaffected", async () => {
        for (const extra of [{ local_role: "reviewer" as const }, { mode: "chat" as const }]) {
            const off = deps("off", undefined, { reviewer: CODER }), auto = deps("auto", undefined, { reviewer: CODER });
            await runInfer(code(extra), off.d);
            await runInfer(code(extra), auto.d);
            expect(off.thinkFlags[0], JSON.stringify(extra)).toBe(auto.thinkFlags[0]);
        }
    });
});

describe("On and an Ollama model without the thinking capability", () => {
    afterEach(closeOllamaShow);
    /** What Ollama does with such a model: a call that asks it to think is refused before it runs. */
    const cannotThink = (think: boolean): Reply => think ? { ok: false, reason: "ollama_http_400" } : ANSWER;
    const notApplied = (r: { attempts?: Array<{ tier: string; reason: string }> }) => (r.attempts ?? []).filter(a => a.reason.startsWith("saved_thinking_not_applied"));

    it("runs as Auto and says so in the result, instead of being refused by Ollama", async () => {
        const probeThinking = vi.fn(async () => false);
        const { d, thinkFlags } = deps("on", cannotThink, { prefersThinking: false, probeThinking });
        const r = await runInfer(code(), d);
        expect(r.output).toContain("return a + b");
        expect(thinkFlags).toEqual([false]);
        expect(notApplied(r)).toEqual([{ tier: CODER, reason: "saved_thinking_not_applied:no_thinking_capability" }]);
        expect(probeThinking.mock.calls.map(call => (call as unknown[]).slice(0, 2))).toEqual([["http://localhost:11434", CODER]]);
    });
    it("asks the real capability route of the configured Ollama, for the model the call names", async () => {
        const ollama = await ollamaShow({ [PLAIN]: ["completion"] });
        const { d, thinkFlags } = deps("on", cannotThink, { prefersThinking: false, ollamaUrl: ollama.url });
        const r = await runInfer(code({ local_backend: "ollama", local_model: PLAIN }), d);
        expect(thinkFlags).toEqual([false]);
        expect(notApplied(r)).toEqual([{ tier: PLAIN, reason: "saved_thinking_not_applied:no_thinking_capability" }]);
        expect(ollama.requests).toContainEqual({ path: "/api/show", model: PLAIN });
    });
    it("a check that fails leaves think to the automatic rule and says so", async () => {
        const { d, thinkFlags } = deps("on", undefined, { prefersThinking: true, probeThinking: async () => { throw new Error("show_http_500"); } });
        const r = await runInfer(code(), d);
        expect(thinkFlags).toEqual([true]);
        expect(notApplied(r)).toEqual([{ tier: CODER, reason: "saved_thinking_not_applied:capability_unknown" }]);
    });
    it("a failure that is thrown carries the note too", async () => {
        const { d } = deps("on", () => ({ ok: false, reason: "ollama_http_500" }), { prefersThinking: false, probeThinking: async () => false });
        await expect(runInfer(code(), d)).rejects.toThrow("saved_thinking_not_applied:no_thinking_capability");
    });
    it.each([["the caller's cancel", { signal: true }], ["the call's own time limit", { timeout_ms: 200 }]] as const)(
        "an Ollama that never answers the check holds the call no longer than %s", async (_what, limit) => {
            const ollama = await ollamaShow({}, () => new Promise<never>(() => {}));
            const { d, thinkFlags } = deps("on", undefined, { prefersThinking: false, ollamaUrl: ollama.url });
            const cancel = new AbortController(), began = Date.now();
            if ("signal" in limit) setTimeout(() => cancel.abort(), 100);
            const call = runInfer(code("timeout_ms" in limit ? limit : {}), d, "signal" in limit ? { signal: cancel.signal } : undefined);
            if ("signal" in limit) { await expect(call).rejects.toThrow(/cancel/); expect(thinkFlags).toEqual([]); }
            else expect(notApplied(await call)).toEqual([{ tier: CODER, reason: "saved_thinking_not_applied:capability_unknown" }]);
            expect(Date.now() - began).toBeLessThan(2_500);   // the check's own limit is 5 seconds
        });
    it("a slow automatic model choice leaves the check the time that remains, not less", async () => {
        const ollama = await ollamaShow({ [CODER]: ["completion", "thinking"] });
        const { d, thinkFlags } = deps("on", undefined, { prefersThinking: false, ollamaUrl: ollama.url });
        // No saved coder model: Prism chooses one, and that takes more than half of the call's time limit.
        d.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: true, envOverride: null, models: {} });
        d.codingModel = async () => { await new Promise(resolve => setTimeout(resolve, 1_100)); return CODER; };
        const r = await runInfer(code({ timeout_ms: 2_000 }), d);
        expect(thinkFlags).toEqual([true]);
        expect(notApplied(r)).toEqual([]);
    });
    it("nothing is asked or noted for an explicit think, Off, Auto or the reviewer", async () => {
        for (const [choice, extra] of [["on", { think: true }], ["on", { think: false }], ["off", {}], ["auto", {}], ["on", { local_role: "reviewer" }]] as const) {
            const probeThinking = vi.fn(async () => false);
            const { d, thinkFlags } = deps(choice, undefined, { prefersThinking: false, probeThinking });
            const r = await runInfer(code(extra), d);
            expect(probeThinking, JSON.stringify([choice, extra])).not.toHaveBeenCalled();
            expect(notApplied(r)).toEqual([]);
            expect(thinkFlags[0]).toBe("think" in extra ? extra.think : false);
        }
    });
    it("a model that can think is asked to, with nothing to note", async () => {
        const { d, thinkFlags } = deps("on", undefined, { prefersThinking: false });
        const r = await runInfer(code(), d);
        expect(thinkFlags).toEqual([true]);
        expect(notApplied(r)).toEqual([]);
    });
});
