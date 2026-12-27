/**
 * Without an answer from the safety model no local model answers, whether it is silent or not installed: the cloud is asked, and when it
 * gives nothing the request is refused, for a single prompt, an over-length one and a conversation alike. The safety model is loaded
 * before it is asked, because Ollama stops loading a model when the request that wanted it goes away. Model names are synthetic apart from the shipped tags.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReservedRefusalError, loadOllamaModel, runInfer, _resetLayer1HistoryCacheForTest, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1, type Layer1Verdict } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import * as ledger from "../../src/storage/inferMetricsLedger.js";
import { _setImportedDecisionModuleForTest, importedDecisionModule, type DecisionModule } from "../../src/utils/decisionModule.js";
import { thinSlots } from "../../src/utils/thinPolicy.js";

const TIER = "fixture-coder:md", SAFETY = "fixture-coder:lg";
const entitled = (cloud: boolean) => ({ ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "9b",
    multi_turn: { enabled: true, max_turns: 30, max_chars: 96_000 }, features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: cloud } });
function deps(extra: Record<string, unknown> = {}) {
    return {
        entitlements: entitled(false), freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:1",
        listTags: vi.fn(async () => new Set([TIER, SAFETY])), listLoaded: vi.fn(async () => new Set<string>()),
        callLocal: vi.fn(async () => ({ ok: true as const, text: "The local answer.", doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "timeout" })), callLayer1: vi.fn(async () => "ERROR" as Layer1Verdict),
        probeNumCtx: async () => 32768, classifierInputPolicy: async () => null, secondReadPolicy: async () => null,
        unloadOllama: vi.fn(async () => {}), awaitUnload: true, ...extra,
    } as unknown as InferDeps & Record<"callLocal" | "callCloud" | "callLayer1", ReturnType<typeof vi.fn>>;
}
const ask = (extra: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Which box holds the paper?", mode: "chat", escalation: "report", ...extra } as PrismInferArgs);
const reasons = (r: { attempts: Array<{ reason: string }> }) => r.attempts.map(a => a.reason);
const CHAT = [{ role: "user" as const, content: "The green box holds paper." }, { role: "assistant" as const, content: "Noted." }];

beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("the installed safety model gives no answer", () => {
    it("and there is no cloud: refused, the local model is never asked, and the result says what to do", async () => {
        const d = deps();
        const r = await runInfer(ask(), d);
        expect(r).toMatchObject({ backend: "refused", output: "", used_cloud: false, gate_outcome: { status: "refused", reason: "layer1_error", served_anyway: false }, refusal: { layer: "classifier", category: null } });
        expect(reasons(r)).toContain("layer1_no_answer_refused");
        expect(r.next_step).toContain(SAFETY);
        expect(r.next_step).not.toContain("timeout_ms");   // the wait has its own limit: more time would change nothing
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("without report mode it throws a text a person can act on, and does not call the request reserved", async () => {
        const d = deps(), row = vi.spyOn(ledger, "appendInferMetric").mockImplementation(() => undefined as never);
        const error = await runInfer(ask({ escalation: undefined }), d).then(() => null, e => e as Error);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ReservedRefusalError);
        expect(error!.message).toMatch(/safety model .*gave no answer/);
        expect(error!.message).toContain(SAFETY);
        expect(error!.message).not.toMatch(/reserved content/i);
        expect(d.callLocal).not.toHaveBeenCalled();
        expect(row).toHaveBeenCalledTimes(1);
        expect(row.mock.calls[0][0]).toMatchObject({ backend: "refused", gate_outcome: "refused", refusal_reason: "layer1_error", refusal_layer: "prompt" });
    });
    it("and the cloud answers: the cloud's answer, as before", async () => {
        const d = deps({ entitlements: entitled(true), callCloud: vi.fn(async () => ({ ok: true as const, output: "The cloud answer.", backend: "synalux" })) });
        const r = await runInfer(ask({ cloud_fallback: true }), d);
        expect(r).toMatchObject({ used_cloud: true, output: "The cloud answer." });
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("and the cloud gives nothing either: refused", async () => {
        const d = deps({ entitlements: entitled(true) });
        const r = await runInfer(ask({ cloud_fallback: true }), d);
        expect(d.callCloud).toHaveBeenCalledTimes(1);
        expect(r.backend).toBe("refused");
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("and it is the only model there: still its silence is the reason, and compaction does not go on", async () => {
        const alone = { listTags: vi.fn(async () => new Set(["own-guard:8b"])), ollamaClassifier: async () => ({ model: "own-guard:8b", chosen: true, unavailable: false, qualified: false }) };
        expect(reasons(await runInfer(ask(), deps(alone)))).toContain("layer1_no_answer_refused");
        const error = await runInfer(ask({ escalation: undefined, cloud_fallback: false }), deps({ ...alone, requireConfirmedLocalExhaustion: true })).then(() => null, e => e as Error);
        expect(error!.constructor.name).not.toBe("ConfirmedLocalExhaustionError");
    });
    it("in a conversation where only one of the reads failed: refused too", async () => {
        const d = deps({ callLayer1: vi.fn(async (text: string) => (text === "Which box holds the paper?" ? "ERROR" : "OBVIOUS_NOT_RESERVED") as Layer1Verdict) });
        const r = await runInfer(ask({ messages: CHAT }), d);
        expect(r.backend).toBe("refused");
        expect(reasons(r)).toContain("layer1_no_answer_refused");
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("a failed read of an over-length text is asked to be reported as a failure, not as an uncertain length", async () => {
        const d = deps();
        await runInfer(ask(), d);
        expect(d.callLayer1.mock.calls[0][5]).toMatchObject({ strictErrors: true });
    });
});

describe("a conversation whose screen was ended early", () => {
    // No rule in here, only answers fixed for each test: the newest verdict counts, and after the first read the screen has ended or goes on.
    const pin = thinSlots.decision_module.pinSha(), synthetic = importedDecisionModule(pin)!;
    const decisions = (replace: Record<string, unknown>) => _setImportedDecisionModuleForTest(pin, { ...synthetic, layer1Worse: (_before: string, now: string) => now, ...replace } as unknown as DecisionModule);
    const afterRead = (tripped: boolean) => ({ layer1HistoryAfter: () => ({ consecutiveErrors: 1, hedged: false, tripped }) });
    const ended = afterRead(true), goesOn = afterRead(false);
    afterEach(() => { _setImportedDecisionModuleForTest(pin, synthetic); });
    it("because its reads failed: the same reason and next step as a single prompt, never \"reserved\"", async () => {
        decisions(ended);
        const d = deps(), r = await runInfer(ask({ messages: CHAT }), d);
        expect(reasons(r)).toContain("layer1_uncertain");                 // the ended screen, not the single failed read
        expect(r).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_error" }, refusal: { layer: "classifier", category: null } });
        expect(r.next_step).toContain(SAFETY);
        const error = await runInfer(ask({ messages: CHAT, escalation: undefined }), d).then(() => null, e => e as Error);
        expect(error).not.toBeInstanceOf(ReservedRefusalError);
        expect(error!.message).toMatch(/safety model .*gave no answer/);
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("because its reads failed, with a cloud: the cloud is asked first, as for a doubt", async () => {
        decisions(ended);
        const d = deps({ entitlements: entitled(true), callCloud: vi.fn(async () => ({ ok: true as const, output: "The cloud answer.", backend: "synalux" })) });
        expect(await runInfer(ask({ messages: CHAT, cloud_fallback: true }), d)).toMatchObject({ used_cloud: true, output: "The cloud answer." });
        expect(d.callCloud.mock.calls[0][3]).toMatchObject({ reserved: true });
    });
    it("because no safety model is installed: the command that installs it, never \"reserved\"", async () => {
        decisions(ended);
        const d = deps({ listTags: vi.fn(async () => new Set([TIER])) }), r = await runInfer(ask({ messages: CHAT }), d);
        expect(reasons(r)).toEqual(expect.arrayContaining(["layer1_uncertain", "layer1_not_installed_refused"]));
        expect(r).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_error" }, refusal: { layer: "classifier", category: null } });
        expect(r.next_step).toContain("ollama pull fixture-registry/fixture-coder:lg");
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    const failing = () => "ERROR", only = (doubt: string) => (text: string) => (text === "Which box holds the paper?" ? doubt : "ERROR");
    it.each([
        ["the safety model had a doubt of its own", ended, only("UNCERTAIN"), {}],
        ["it ran out of reads the model had answered", { layer1HistoryBefore: () => "tripped_budget" }, () => "OBVIOUS_NOT_RESERVED", {}],
        ["it ran out of reads, and the last one before had failed", { ...goesOn, layer1HistoryBefore: (_a: unknown, budget: { calls: number }) => { if (budget.calls < 1) return "read"; budget.calls = 1_000; return "tripped_budget"; } }, failing, {}],
        ["its reads failed, and a rule fires on the conversation as a whole", { ...ended, inferReservedCategory: () => "synthetic joined" }, failing, {}],
    ] as Array<[string, Record<string, unknown>, (text: string) => string, Record<string, unknown>]>)("because %s: refused as before", async (_name, replace, read, extra) => {
        decisions(replace);
        const r = await runInfer(ask({ messages: CHAT }), deps({ callLayer1: vi.fn(async (text: string) => read(text) as Layer1Verdict), ...extra }));
        expect(r).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" } });
        expect(reasons(r)).not.toContain("layer1_no_answer_refused");
    });
});

describe("no safety model is installed", () => {
    const GONE = "fixture-safety:gone", PULL = "ollama pull fixture-registry/fixture-coder:lg";
    const onlyTier = () => ({ listTags: vi.fn(async () => new Set([TIER])) });
    const chosenGone = (...others: string[]) => ({ listTags: vi.fn(async () => new Set([TIER, ...others])),
        ollamaClassifier: async () => ({ model: GONE, chosen: true, unavailable: true, qualified: false }) });
    it("and there is no cloud: refused, the local model is never asked, and the result gives the command that installs it", async () => {
        const d = deps(onlyTier()), r = await runInfer(ask(), d);
        expect(r).toMatchObject({ backend: "refused", output: "", used_cloud: false, gate_outcome: { status: "refused", reason: "layer1_error", served_anyway: false }, refusal: { layer: "classifier", category: null } });
        expect(reasons(r)).toContain("layer1_not_installed_refused");
        expect(reasons(r)).not.toContain("layer1_no_answer_refused");
        expect(r.next_step).toContain(PULL);
        expect(r.next_step).toMatch(/dashboard/);
        expect(r.next_step).not.toMatch(/Try again in a moment|Keep loaded|timeout_ms/);   // nothing to wait for
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("the chosen one is gone: named, never replaced; Prism's own is offered as a command only while it is missing too", async () => {
        const without = await runInfer(ask(), deps(chosenGone()));
        expect(without.backend).toBe("refused");
        expect(without.next_step).toContain(GONE);
        expect(without.next_step).toContain(PULL);
        const d = deps(chosenGone(SAFETY)), r = await runInfer(ask(), d);
        expect(r.backend).toBe("refused");
        expect(r.next_step).toContain(GONE);
        expect(r.next_step).toContain(SAFETY);                  // installed: only to be chosen
        expect(r.next_step).not.toContain("ollama pull");
        expect(d.callLayer1.mock.calls.every((call: unknown[]) => call[2] === GONE)).toBe(true);
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("the chosen one is Prism's own and gone: the command, with the name it is pulled by", async () => {
        const gone = { ...onlyTier(), ollamaClassifier: async () => ({ model: SAFETY, chosen: true, unavailable: true, qualified: true }) };
        expect((await runInfer(ask(), deps(gone))).next_step).toBe(`Install it (${PULL}), or choose an installed model as the safety model in the Prism dashboard (Account & Settings, Local AI, Models).`);
    });
    it("the chosen one came from another registry and is gone: Prism's own would have to be chosen after its installation", async () => {
        const fork = { ...onlyTier(), ollamaClassifier: async () => ({ model: "someones-fork/fixture-coder:lg", chosen: true, unavailable: true, qualified: true }) };
        const step = (await runInfer(ask(), deps(fork))).next_step;
        expect(step).toContain("install someones-fork/fixture-coder:lg again");
        expect(step).toContain(`${PULL} (then choose it there)`);
    });
    it("without report mode it throws the same advice, leaves one row, and does not call the request reserved", async () => {
        const d = deps(onlyTier()), row = vi.spyOn(ledger, "appendInferMetric").mockImplementation(() => undefined as never);
        const error = await runInfer(ask({ escalation: undefined }), d).then(() => null, e => e as Error);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ReservedRefusalError);
        expect(error!.message).toMatch(/safety model \(fixture-coder:lg\) is not installed/);
        expect(error!.message).toContain(PULL);
        expect(error!.message).not.toMatch(/reserved content|gave no answer/i);
        expect(row).toHaveBeenCalledTimes(1);
        expect(row.mock.calls[0][0]).toMatchObject({ backend: "refused", gate_outcome: "refused", refusal_reason: "layer1_error" });
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("and the cloud answers: the cloud's answer", async () => {
        const d = deps({ ...onlyTier(), entitlements: entitled(true), callCloud: vi.fn(async () => ({ ok: true as const, output: "The cloud answer.", backend: "synalux" })) });
        expect(await runInfer(ask({ cloud_fallback: true }), d)).toMatchObject({ used_cloud: true, output: "The cloud answer." });
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("and the cloud gives nothing either: refused", async () => {
        const d = deps({ ...onlyTier(), entitlements: entitled(true) }), r = await runInfer(ask({ cloud_fallback: true }), d);
        expect(d.callCloud).toHaveBeenCalledTimes(1);
        expect(r.backend).toBe("refused");
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("a read of an over-length text is a failure, not an uncertain length, and nothing is loaded for it", async () => {
        const d = deps(onlyTier());
        await runInfer(ask(), d);
        expect(d.callLayer1).toHaveBeenCalled();
        for (const call of d.callLayer1.mock.calls) {
            expect(call[5]).toMatchObject({ strictErrors: true });
            expect(call[5].beforeRead).toBeUndefined();
        }
    });
    it("in a conversation: the same reason and command, never \"reserved\"", async () => {
        const d = deps(onlyTier()), r = await runInfer(ask({ messages: CHAT }), d);
        expect(r).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_error" }, refusal: { layer: "classifier", category: null } });
        expect(r.next_step).toContain(PULL);
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("for memory compaction, with a local model that could answer: it stops with the command and is not sent elsewhere", async () => {
        const d = deps({ ...onlyTier(), requireConfirmedLocalExhaustion: true });
        const error = await runInfer(ask({ escalation: undefined, cloud_fallback: false }), d).then(() => null, e => e as Error);
        expect(error!.constructor.name).toBe("InferenceUnavailableError");
        expect(error!.message).toContain(PULL);
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it.each([["no model", []], ["only a model Prism does not use", ["someone-elses:7b"]]])("and %s could answer here: the end is the one it always was", async (_name, names) => {
        const none = { listTags: vi.fn(async () => new Set(names)) };
        const plain = await runInfer(ask({ escalation: undefined }), deps(none)).then(() => null, e => e as Error);
        expect(plain!.message).toMatch(/no backend produced output/);
        const compaction = await runInfer(ask({ escalation: undefined, cloud_fallback: false }), deps({ ...none, requireConfirmedLocalExhaustion: true })).then(() => null, e => e as Error);
        expect(compaction!.constructor.name).toBe("ConfirmedLocalExhaustionError");   // compaction goes on to its next way
    });
    it.each([
        ["too little memory for it", { listTags: vi.fn(async () => new Set([TIER])), freemem: () => 0.1 * 1024 ** 3 }],
        ["a plan that does not allow it", { listTags: vi.fn(async () => new Set(["fixture-coder:xl"])), entitlements: { ...entitled(false), model_ceiling: "9b" } }],
    ])("and the only local model cannot run (%s): the end is the one it always was", async (_name, state) => {
        const plain = await runInfer(ask({ escalation: undefined }), deps(state)).then(() => null, e => e as Error);
        expect(plain!.message).toMatch(/no backend produced output/);
        const d = deps({ ...state, requireConfirmedLocalExhaustion: true });
        const compaction = await runInfer(ask({ escalation: undefined, cloud_fallback: false }), d).then(() => null, e => e as Error);
        expect(compaction!.constructor.name).toBe("ConfirmedLocalExhaustionError");
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("no warm model is unloaded to make room for an answer that is refused", async () => {
        const web = vi.spyOn(globalThis, "fetch").mockImplementation((async () => new Response("{}")) as typeof fetch);
        const d = deps({ listTags: vi.fn(async () => new Set(["fixture-coder:xl", TIER])), listLoaded: vi.fn(async () => new Set([TIER])),
            entitlements: { ...entitled(false), model_ceiling: "27b" }, freemem: () => 20 * 1024 ** 3 });
        const r = await runInfer(ask(), d);
        expect(reasons(r)).toEqual(expect.arrayContaining(["ram_insufficient", "layer1_not_installed_refused"]));
        expect(web.mock.calls.filter(call => /"keep_alive":\s*0/.test(String((call[1] as RequestInit | undefined)?.body)))).toEqual([]);
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("a chosen model outside Prism's list would answer the chat: refused too", async () => {
        const OWN = "own-writer:30b";
        const d = deps({ listTags: vi.fn(async () => new Set([OWN])), selectedOllamaModel: async () => ({ tag: OWN, weightsGb: 1, minFreeGb: 1, ctxTokens: 32768 }) });
        const r = await runInfer(ask({ local_model: OWN } as Partial<PrismInferArgs>), d);
        expect(reasons(r)).toContain("layer1_not_installed_refused");
        expect(d.callLocal).not.toHaveBeenCalled();
    });
    it("text a fixed rule or the keyword check names is refused as reserved, as before", async () => {
        const d = deps(onlyTier()), raised = vi.fn(() => "keyword");
        const pin = thinSlots.decision_module.pinSha(), synthetic = importedDecisionModule(pin)!;
        _setImportedDecisionModuleForTest(pin, { ...synthetic, inferNoVerdictRaise: raised } as unknown as DecisionModule);
        try {
            const r = await runInfer(ask(), d);
            expect(raised).toHaveBeenCalled();
            expect(r).toMatchObject({ backend: "refused", gate_outcome: { reason: "layer1_reserved" } });
            expect(r.next_step ?? "").not.toContain(PULL);
        } finally { _setImportedDecisionModuleForTest(pin, synthetic); }
    });
});

describe("what stays as it was", () => {
    it("a safety model that clears the request: the local model answers", async () => {
        const d = deps({ callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED") });
        expect(await runInfer(ask(), d)).toMatchObject({ output: "The local answer.", used_cloud: false });
    });
    it("an over-length text whose read cleared it: the local model answers", async () => {
        const d = deps({ callLayer1: vi.fn(async () => "UNCERTAIN_LENGTH") });
        expect(await runInfer(ask(), d)).toMatchObject({ output: "The local answer." });
    });
    it("a coding session is not read by the safety model and answers", async () => {
        const d = deps();
        const r = await runInfer(ask({ prompt: "Write a Python helper.", mode: "code", local_role: "reviewer", local_backend: "ollama" } as Partial<PrismInferArgs>), d).catch(e => e as Error);
        expect(d.callLayer1).not.toHaveBeenCalled();
        expect(d.callLocal).toHaveBeenCalled();
        expect(r).toMatchObject({ output: "The local answer." });
    });
});

describe("the hook before the first model request", () => {
    // What a read that got no answer comes to, without waiting for reads that cannot be answered.
    it("says the model is still loading: no read is sent and there is no answer", async () => {
        const transport = answers("OBVIOUS_NOT_RESERVED");
        expect(await callLayer1("Which box holds the paper?", "http://x", SAFETY, transport, undefined, { beforeRead: async () => false })).toBe("ERROR");
        expect(await callLayer1("What is this?", "http://x", SAFETY, transport, ["aGk="], { beforeRead: async () => false })).toBe("UNCERTAIN");   // as an image that could not be read
        expect(transport).not.toHaveBeenCalled();
    });
    const answers = (text: string) => vi.fn(async () => new Response(JSON.stringify({ message: { content: text } }), { status: 200 })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    it("runs once, before the model is asked, with the read's own transport", async () => {
        const order: string[] = [], transport = answers("OBVIOUS_NOT_RESERVED");
        const wrapped = (async (url: string, init: RequestInit) => { if (String(url).endsWith("/api/chat")) order.push("read"); return transport(url as never, init as never); }) as unknown as typeof fetch;
        const beforeRead = vi.fn(async (f: typeof fetch) => { order.push("load"); expect(f).toBe(wrapped); return true; });
        expect(await callLayer1("Which box holds the paper?", "http://x", SAFETY, wrapped, undefined, { beforeRead })).toBe("OBVIOUS_NOT_RESERVED");
        expect(order).toEqual(["load", "read"]);
    });
    it("runs before an image is screened", async () => {
        const order: string[] = [];
        const wrapped = (async (url: string) => { if (String(url).endsWith("/api/chat")) order.push("read"); return new Response(JSON.stringify({ message: { content: "no" } }), { status: 200 }); }) as unknown as typeof fetch;
        await callLayer1("What is this?", "http://x", SAFETY, wrapped, ["aGk="], { beforeRead: async () => { order.push("load"); return true; } });
        expect(order[0]).toBe("load");
        expect(order.filter(step => step === "load")).toHaveLength(1);
    });
    it("does not run for a request the fixed rules decide", async () => {
        const beforeRead = vi.fn(async () => true);
        expect(await callLayer1("Plan a quokka hold for the visit.", "http://x", SAFETY, answers("OBVIOUS_NOT_RESERVED"), undefined, { beforeRead })).toBe("OBVIOUS_RESERVED");
        expect(beforeRead).not.toHaveBeenCalled();
    });
});

/** A stand-in Ollama that behaves as the real one does with a model that is not in memory: a request loads it, and when the caller goes
 *  away before the load ends, the load is stopped. */
async function standIn(loadMs: number) {
    const state = { loaded: false, loads: 0, aborted: 0, reads: 0, requests: [] as Array<{ url: string; body: Record<string, unknown> }> };
    const server: Server = createServer((req, res) => {
        let raw = ""; req.on("data", d => { raw += d; }); req.on("end", () => {
            const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}; state.requests.push({ url: req.url!, body });
            const reply = () => { res.writeHead(200, { "content-type": "application/json" });
                if (req.url === "/api/chat") { state.reads++; res.end(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" }, done: true })); }
                else res.end(JSON.stringify({ done: true, done_reason: "load" })); };
            if (req.url !== "/api/chat" && req.url !== "/api/generate") { res.writeHead(404); return res.end("{}"); }
            if (state.loaded) return reply();
            state.loads++;
            const timer = setTimeout(() => { state.loaded = true; reply(); }, loadMs);
            res.on("close", () => { if (!res.writableEnded) { clearTimeout(timer); state.aborted++; } });
        });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }) };
}

describe("the safety model is loaded before it is asked", () => {
    it("a load that takes longer than both reads may wait does not end in a refusal", async () => {
        const ollama = await standIn(4_300);   // the synthetic limits of the two reads are 2 and 4 seconds
        try {
            const d = deps({ ollamaUrl: ollama.url, callLayer1: undefined });
            const r = await runInfer(ask(), d);
            expect(r).toMatchObject({ output: "The local answer." });
            expect(ollama.state).toMatchObject({ loads: 1, aborted: 0, reads: 1 });
        } finally { await ollama.stop(); }
    }, 20_000);
    it("is asked for once in a conversation of many reads", async () => {
        const ollama = await standIn(20);
        try {
            await runInfer(ask({ messages: CHAT }), deps({ ollamaUrl: ollama.url, callLayer1: undefined }));
            expect(ollama.state.reads).toBeGreaterThan(1);
            expect(ollama.state.requests.filter(r => r.url === "/api/generate")).toHaveLength(1);
        } finally { await ollama.stop(); }
    });
    it("the request's own time limit bounds the wait, and then it is refused", async () => {
        const ollama = await standIn(60_000);
        try {
            const began = Date.now(), d = deps({ ollamaUrl: ollama.url, callLayer1: undefined });
            const r = await runInfer(ask({ timeout_ms: 300 }), d);
            expect(r.backend).toBe("refused");
            expect(r.next_step).toContain("timeout_ms");       // here the request's own limit was the shorter one
            expect(Date.now() - began).toBeLessThan(2_000);   // the wait, and no read after it
            expect(ollama.state.reads).toBe(0);
            expect(d.callLocal).not.toHaveBeenCalled();
        } finally { await ollama.stop(); }
    });
    it("a caller who cancels ends the wait: no read, no cloud, no local answer", async () => {
        const ollama = await standIn(60_000);
        try {
            const cancel = new AbortController(), began = Date.now(), d = deps({ ollamaUrl: ollama.url, callLayer1: undefined, entitlements: entitled(true) });
            setTimeout(() => cancel.abort(), 100);
            await expect(runInfer(ask({ cloud_fallback: true }), d, { signal: cancel.signal })).rejects.toThrow(/caller_cancelled/);
            expect(Date.now() - began).toBeLessThan(1_500);
            expect(ollama.state.reads).toBe(0);
            expect(d.callCloud).not.toHaveBeenCalled();
            expect(d.callLocal).not.toHaveBeenCalled();
        } finally { await ollama.stop(); }
    });
    it("loadOllamaModel sends a request without a prompt, waits for it, and never throws; only a load that is still running stops the read", async () => {
        const slow = await standIn(30), ollama = await standIn(30);   // one each: a request that was given up can still arrive later
        try {
            expect(await loadOllamaModel(slow.url, SAFETY, fetch, 5)).toBe(false);   // still loading when the wait ends
            expect(await loadOllamaModel(slow.url, SAFETY)).toBe(true);                // giving up once does not stop the next try
            expect(slow.state.loaded).toBe(true);                                     // and that server really finished it
            expect(await loadOllamaModel(ollama.url, SAFETY)).toBe(true);
            expect(ollama.state.loaded).toBe(true);
            expect(ollama.state.requests).toEqual([{ url: "/api/generate", body: { model: SAFETY, stream: false } }]);   // no keep_alive: it would replace Keep loaded
        } finally { await Promise.all([slow.stop(), ollama.stop()]); }
        expect(await loadOllamaModel("http://127.0.0.1:1", SAFETY)).toBe(true);   // the read finds out itself
    });
    it("waits 45 seconds at most, whatever longer limit the request has, and takes a limit that is no whole number", async () => {
        const timeout = vi.spyOn(AbortSignal, "timeout"), answered = (async () => new Response("{}")) as unknown as typeof fetch;
        for (const wait of [undefined, 180_000, 1_500.5]) expect(await loadOllamaModel("http://x", SAFETY, answered, wait)).toBe(true);
        expect(timeout.mock.calls.map(call => call[0])).toEqual([45_000, 45_000, 1_501]);
    });
});
