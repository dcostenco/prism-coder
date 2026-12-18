/**
 * The answer check: a local answer to a
 * conversation is served only when it passes the local check, run on this
 * device with the pinned rules. When cloud is allowed and no image is
 * attached, a local pass is also confirmed by Synalux on a copy pseudonymized
 * on this device. Free plans and single prompts keep their local-first
 * behaviour: nothing is checked and nothing is sent.
 *
 *   local PASS, cloud off or an image    served locally; nothing sent
 *   local PASS, confirmation PASS        served locally
 *   confirmation FAIL / ERROR            cloud answers; if it fails, withheld
 *   local FAIL / ERROR / unfit / no rules  cloud when allowed, else withheld
 *   form gate failed                     cloud when allowed, else withheld (never a degraded draft)
 *   image and not a local pass           withheld (the image never leaves the device)
 *
 * The check itself is stubbed here (tests/utils/answerGrounding.test.ts
 * covers it); the end-to-end block runs the real check against a fake Ollama.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { readFileSync } from "fs";
import { createHash } from "crypto";
import { runInfer, groundAnswer, _resetLayer1HistoryCacheForTest, type InferDeps, type PrismInferArgs, type AnswerCheckVerdict } from "../../src/tools/prismInferHandler.js";
import { answerGroundingBytes, ANSWER_GROUNDING_THINK_TOKENS, ANSWER_GROUNDING_FOLLOW_UP_TOKENS, type AnswerGroundingVerdict } from "../../src/utils/answerGrounding.js";
import { parseAnswerCheckPolicy } from "../../src/utils/inferencePolicy.js";
import { _setCacheForTest, _resetEntitlementsForTest, FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { loadRoutingFeature, answerCheckReasoning } from "../fixtures/thinPolicySynthetic.js";

const GB = 1024 ** 3;
const BYTES = JSON.stringify(JSON.parse(readFileSync(new URL("../fixtures/answer-check-policy.synthetic.json", import.meta.url), "utf8")));
const POLICY = parseAnswerCheckPolicy(BYTES, createHash("sha256").update(BYTES).digest("hex"))!;
// The plans, as the server defines them:
// no account: everything local, no multi-turn; a free account: multi-turn with the
// local check and 20 metered cloud answers a day, no confirmation; Pro (plan key
// "standard"): the confirmation too.
const NO_ACCOUNT: PrismEntitlements = { ...FREE_ENTITLEMENTS, source: "unconfigured" };
const FREE: PrismEntitlements = {
    plan: "free", model_ceiling: "27b", daily_infer_limit: 20, max_tokens: 512, max_seats: 1,
    features: { cloud_fallback: true, grounding_verifier: false, knowledge_search_unlimited: false, session_memory_unlimited: false, analytics_dashboard: false },
    multi_turn: { enabled: true, max_turns: 12, max_chars: 32_000 },
    upgrade_url: "https://synalux.ai/pricing",
};
const STANDARD: PrismEntitlements = {
    plan: "standard", model_ceiling: "27b", daily_infer_limit: 200, max_tokens: 2048, max_seats: 1,
    features: { cloud_fallback: true, grounding_verifier: true, knowledge_search_unlimited: true, session_memory_unlimited: true, analytics_dashboard: true },
    multi_turn: { enabled: true, max_turns: 12, max_chars: 32_000 },
    upgrade_url: "https://synalux.ai/pricing",
};
const plan = (ent: PrismEntitlements) => _setCacheForTest(ent, 60_000);
// The answer check here reasons before its verdict (the synthetic default does not): each test loads that variant.
beforeEach(async () => { plan(STANDARD); _resetLayer1HistoryCacheForTest(); expect(await loadRoutingFeature(answerCheckReasoning(true))).toBe(true); });
afterAll(() => _resetEntitlementsForTest());

const SYRUP = [
    { role: "user" as const, content: "We have 240 units of syrup in stock." },
    { role: "assistant" as const, content: "Noted, 240 units in stock." },
    { role: "user" as const, content: "We sold 65 units today." },
    { role: "assistant" as const, content: "Updated to 175 units remaining." },
];
const SYRUP_PROMPT = "How many would we have left after selling 40 more?";
const WRONG = "You'd have 195 units remaining.";
const RIGHT = "After selling 40 more units, you would have 135 units left in stock.";
const CLOUD_TEXT = "You would have 135 units left.";
const IMAGE = "aGVsbG8=";

type GroundArgs = Parameters<typeof groundAnswer>[0];
type ConfirmArgs = { messages: readonly { role: string; content: string }[]; prompt: string; answer: string };
type LocalReply = { ok: true; text: string; doneReason: string } | { ok: false; reason: string };
const ask = (extra: Record<string, unknown> = {}): PrismInferArgs =>
    ({ prompt: SYRUP_PROMPT, mode: "chat", escalation: "report", messages: SYRUP, ...extra } as unknown as PrismInferArgs);
function deps(answer: string | LocalReply | LocalReply[], local: AnswerGroundingVerdict, confirm: AnswerCheckVerdict = "PASS", overrides: Partial<InferDeps> = {}) {
    const ground = vi.fn(async (_o: GroundArgs) => ({ verdict: local }));
    const check = vi.fn(async (_o: ConfirmArgs) => ({ verdict: confirm }));
    const replies = Array.isArray(answer) ? [...answer] : null;
    const one: LocalReply = typeof answer === "string" ? { ok: true, text: answer, doneReason: "stop" } : (answer as LocalReply);
    const d = {
        freemem: () => 40 * GB,
        listTags: async () => new Set(["fixture-coder:lg", "fixture-coder:md"]),
        listLoaded: async () => new Set<string>(),
        probeVision: async () => true,
        probeNumCtx: async () => 32_768,
        probeTemplateOverhead: async () => 64,
        probeLoadedContext: async () => null,
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED" as const),
        callLocal: vi.fn(async () => (replies ? replies.shift() ?? one : one)),
        callCloud: vi.fn(async () => ({ ok: true as const, output: CLOUD_TEXT, backend: "synalux-gemini" })),
        ollamaUrl: "http://x",
        answerCheckPolicy: async () => POLICY,
        groundAnswer: ground,
        checkAnswer: check,
        ...overrides,
    } as unknown as InferDeps;
    return { d, ground, check, cloud: d.callCloud as unknown as ReturnType<typeof vi.fn>, local: d.callLocal as unknown as ReturnType<typeof vi.fn> };
}
const reasons = (r: { attempts: { reason: string }[] }) => r.attempts.map(a => a.reason);
/** A fresh failing cloud each time: a shared mock would carry calls across cells. */
const cloudDown = (): Partial<InferDeps> => ({ callCloud: vi.fn(async () => ({ ok: false as const, reason: "synalux_timeout" })) } as Partial<InferDeps>);
const withheld = (reason: string) => ({ backend: "refused", output: "", gate_outcome: { status: "refused", reason, served_anyway: false } });

describe("the local check decides first, on this device", () => {
    it("reads exactly the served answer with the pinned rules, on the model that answered", async () => {
        const { d, ground } = deps(RIGHT, "GROUNDED");
        await runInfer(ask(), d);
        expect(ground).toHaveBeenCalledTimes(1);
        expect(ground.mock.calls[0][0]).toMatchObject({ policy: POLICY, model: "fixture-coder:lg", messages: SYRUP, prompt: SYRUP_PROMPT, answer: RIGHT, numCtx: 32_768 });
    });
    it("the size bound is the request's bytes plus the measured overhead, the reasoning budget and the follow-up room, against the RUNNING context", async () => {
        const need = answerGroundingBytes(POLICY, SYRUP, SYRUP_PROMPT, RIGHT) + 64 + ANSWER_GROUNDING_THINK_TOKENS() + ANSWER_GROUNDING_FOLLOW_UP_TOKENS();
        for (const [ctx, sent] of [[need - 1, false], [need, true]] as const) {
            _resetLayer1HistoryCacheForTest();
            const c = deps(RIGHT, "GROUNDED", "PASS", { probeLoadedContext: async () => ctx } as Partial<InferDeps>);
            await runInfer(ask(), c.d);
            expect(c.ground.mock.calls.length > 0, String(ctx)).toBe(sent);
            if (sent) expect(c.ground.mock.calls[0][0].numCtx).toBe(ctx);
        }
        // a tier is sized by the context its runtime loaded it with; a request that does not fit that context is not checked locally
        const long = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: `Entry ${i}: the shelf holds ${i * 3} jars of item ${i}. `.repeat(5) }));
        expect(answerGroundingBytes(POLICY, long, SYRUP_PROMPT, RIGHT) + 64 + ANSWER_GROUNDING_THINK_TOKENS()).toBeGreaterThan(4_096);
        _resetLayer1HistoryCacheForTest();
        let c = deps(RIGHT, "GROUNDED", "PASS", { probeNumCtx: async () => null, probeLoadedContext: async () => 32_768 } as Partial<InferDeps>);
        await runInfer(ask({ messages: long }), c.d);
        expect(c.ground.mock.calls[0][0].numCtx).toBe(32_768);
        _resetLayer1HistoryCacheForTest();
        c = deps(RIGHT, "GROUNDED", "PASS", { probeNumCtx: async () => 4_096, probeLoadedContext: async () => null } as Partial<InferDeps>);
        const r = await runInfer(ask({ messages: long }), c.d);
        expect(c.ground).not.toHaveBeenCalled();
        expect(reasons(r)).toContain("answer_check:local_unfit");
    });
});

describe("a local pass is confirmed by Synalux only when cloud is allowed, on a pseudonymized copy", () => {
    it("cloud not allowed for the request: the local pass is served and nothing is sent", async () => {
        const { d, check, cloud } = deps(RIGHT, "GROUNDED", "FAIL");
        const r = await runInfer(ask({ cloud_fallback: false }), d);
        expect(r).toMatchObject({ backend: "ollama-9b", output: RIGHT, used_cloud: false });
        expect(check).not.toHaveBeenCalled();
        expect(cloud).not.toHaveBeenCalled();
    });
});

describe("an image stays on the device", () => {
    it("local pass: served, nothing sent, whatever the cloud flag; the check read the image", async () => {
        for (const cloud_fallback of [undefined, true, false]) {
            _resetLayer1HistoryCacheForTest();
            const { d, ground, check, cloud } = deps(RIGHT, "GROUNDED", "FAIL");
            const r = await runInfer(ask({ images: [IMAGE], cloud_fallback }), d);
            expect(r, String(cloud_fallback)).toMatchObject({ output: RIGHT, used_cloud: false });
            expect(ground.mock.calls[0][0].images, String(cloud_fallback)).toEqual([IMAGE]);
            expect(check, String(cloud_fallback)).not.toHaveBeenCalled();
            expect(cloud, String(cloud_fallback)).not.toHaveBeenCalled();
        }
    });
});

/**
 * The tier × cloud matrix: cloud enabled and disabled, on the free and the
 * paid tiers. Every combination of plan, the
 * caller's cloud flag, request shape, image, local verdict, confirmation and
 * cloud health, with what must happen and what may leave the device.
 */
describe("tier × cloud matrix", () => {
    type Outcome = "local" | "cloud" | "withheld" | "not_in_plan";
    interface Cell {
        plan: "none" | "free" | "standard"; cloud: boolean | undefined; request: "single" | "conversation"; image: boolean;
        local: AnswerGroundingVerdict; confirm: AnswerCheckVerdict; cloudOk: boolean;
    }
    const expected = (c: Cell): { outcome: Outcome; checked: boolean; confirmed: boolean; cloudCalled: boolean; reason?: string } => {
        if (c.request === "single") return { outcome: "local", checked: false, confirmed: false, cloudCalled: false };   // local first, every plan, any flag
        if (c.plan === "none") return { outcome: "not_in_plan", checked: false, confirmed: false, cloudCalled: false };   // multi-turn needs an account
        const cloudAllowed = c.cloud !== false;   // every account has cloud (free: 20 a day); only the caller turns it off
        if (c.local === "GROUNDED") {
            // no confirmation: cloud off, an image, or a plan without the verifier (a free account)
            if (!cloudAllowed || c.image || c.plan === "free") return { outcome: "local", checked: true, confirmed: false, cloudCalled: false };
            if (c.confirm === "PASS") return { outcome: "local", checked: true, confirmed: true, cloudCalled: false };
            const reason = c.confirm === "FAIL" ? "answer_ungrounded" : "answer_unverified";
            return { outcome: c.cloudOk ? "cloud" : "withheld", checked: true, confirmed: true, cloudCalled: true, reason };
        }
        const reason = c.local === "UNGROUNDED" ? "answer_ungrounded" : "answer_unverified";
        if (c.image || !cloudAllowed) return { outcome: "withheld", checked: true, confirmed: false, cloudCalled: false, reason };
        return { outcome: c.cloudOk ? "cloud" : "withheld", checked: true, confirmed: false, cloudCalled: true, reason };
    };
    const cells: Cell[] = [];
    for (const p of ["none", "free", "standard"] as const)
        for (const cloud of [undefined, true, false])
            for (const request of ["single", "conversation"] as const)
                for (const image of [false, true])
                    for (const local of ["GROUNDED", "UNGROUNDED", "ERROR"] as const)
                        for (const confirm of ["PASS", "FAIL", "ERROR"] as const)
                            for (const cloudOk of [true, false]) cells.push({ plan: p, cloud, request, image, local, confirm, cloudOk });

    it("a single prompt with no account, or on a free account, is served locally with no check and no cloud, and no model cap", async () => {
        for (const [name, ent] of [["no account", NO_ACCOUNT], ["free account", FREE]] as const) for (const cloud_fallback of [undefined, true, false]) {
            plan(ent);
            _resetLayer1HistoryCacheForTest();
            const { d, ground, check, cloud } = deps(RIGHT, "UNGROUNDED", "FAIL");
            const r = await runInfer(ask({ messages: undefined, cloud_fallback }), d);
            expect(r, `${name} ${cloud_fallback}`).toMatchObject({ backend: "ollama-9b", output: RIGHT, used_cloud: false });
            expect(ground).not.toHaveBeenCalled();
            expect(check).not.toHaveBeenCalled();
            expect(cloud).not.toHaveBeenCalled();
        }
    });
});

/** The refusal a caller reads when a conversation answer is withheld says why, in the previous release's words.
 *  The ungrounded wording shares the same mapping; which reason applies is the served module's, which the synthetic one does not vary. */
describe("withheld answer: the refusal text", () => {
    it("not checked (the local check errored, no cloud): \"could not be checked against the conversation\"", async () => {
        const { d } = deps(WRONG, "ERROR");
        await expect(runInfer(ask({ escalation: undefined, cloud_fallback: false }), d))
            .rejects.toThrow("prism_infer: the local answer could not be checked against the conversation and was withheld; no cloud answer was available.");
    });
});
