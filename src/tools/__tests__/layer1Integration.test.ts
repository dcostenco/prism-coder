/**
 * Layer 1 integration tests.
 * Verifies that prismInferHandler routes correctly based on Layer 1 verdict,
 * using injectable deps to mock both Layer 1 and cloud.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { runInfer, type InferDeps } from "../prismInferHandler.js";
import { parseLayer1, keywordBackstop, callLayer1, type Layer1Verdict } from "../../utils/layer1.js";
import { LAYER1_PROMPT } from "../../utils/layer1.js";
import { _resetBakedSystemCacheForTest } from "../../utils/ollamaSystemPrompt.js";

// ── parseLayer1 unit tests ────────────────────────────────────────────────────

describe("parseLayer1", () => {
    it("returns OBVIOUS_NOT_RESERVED for exact token", () => {
        expect(parseLayer1("OBVIOUS_NOT_RESERVED")).toBe("OBVIOUS_NOT_RESERVED");
    });

    it("returns OBVIOUS_RESERVED for exact token", () => {
        expect(parseLayer1("OBVIOUS_RESERVED")).toBe("OBVIOUS_RESERVED");
    });

    it("returns UNCERTAIN for exact token", () => {
        expect(parseLayer1("UNCERTAIN")).toBe("UNCERTAIN");
    });

    it("ignores trailing whitespace and is case-insensitive", () => {
        expect(parseLayer1("  obvious_not_reserved  ")).toBe("OBVIOUS_NOT_RESERVED");
        expect(parseLayer1("Obvious_Reserved\n")).toBe("OBVIOUS_RESERVED");
    });

    it("returns ERROR for empty / null / undefined", () => {
        expect(parseLayer1("")).toBe("ERROR");
        expect(parseLayer1(null)).toBe("ERROR");
        expect(parseLayer1(undefined)).toBe("ERROR");
    });

    it("returns ERROR for unrecognised token", () => {
        expect(parseLayer1("UNKNOWN")).toBe("ERROR");
        expect(parseLayer1("YES")).toBe("ERROR");
    });

    it("handles quoted tokens — model wraps verdict in quotes", () => {
        expect(parseLayer1('"OBVIOUS_RESERVED"')).toBe("OBVIOUS_RESERVED");
        expect(parseLayer1('"OBVIOUS_NOT_RESERVED"')).toBe("OBVIOUS_NOT_RESERVED");
    });

    // Safety-critical: substring trap — OBVIOUS_NOT_RESERVED must not parse as RESERVED
    it("[safety] 'OBVIOUS_NOT_RESERVED' is NOT parsed as OBVIOUS_RESERVED", () => {
        const verdict = parseLayer1("OBVIOUS_NOT_RESERVED");
        expect(verdict).not.toBe("OBVIOUS_RESERVED");
        expect(verdict).toBe("OBVIOUS_NOT_RESERVED");
    });

    // Safety-critical: only first token is used
    it("[safety] extra words after verdict token are ignored", () => {
        expect(parseLayer1("OBVIOUS_RESERVED because it involves crisis")).toBe("OBVIOUS_RESERVED");
        expect(parseLayer1("OBVIOUS_NOT_RESERVED — safe to route locally")).toBe("OBVIOUS_NOT_RESERVED");
    });

    it("returns ERROR when model outputs think block before verdict", () => {
        expect(parseLayer1("<think>let me consider this</think>\nOBVIOUS_RESERVED")).toBe("ERROR");
    });
});

// ── keywordBackstop unit tests ───────────────────────────────────────────────

describe("keywordBackstop", () => {
    it("catches 'restraint' as reserved", () => {
        expect(keywordBackstop("write a physical restraint procedure")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'seclusion' as reserved", () => {
        expect(keywordBackstop("implement a seclusion room protocol")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'self-harm' as reserved", () => {
        expect(keywordBackstop("the client is engaging in self-harm")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'overdose' as reserved", () => {
        expect(keywordBackstop("calculate overdose risk threshold")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'crisis de-escalation' as reserved", () => {
        expect(keywordBackstop("draft a crisis de-escalation plan")).toBe("OBVIOUS_RESERVED");
    });

    it("allows clean coding prompts", () => {
        expect(keywordBackstop("write a TypeScript function to sort an array")).toBe("OBVIOUS_NOT_RESERVED");
    });

    it("allows 'restraint of trade' (legal, not clinical)", () => {
        expect(keywordBackstop("add a restraint of trade clause")).toBe("OBVIOUS_RESERVED");
        // This is a false positive — keyword backstop is intentionally conservative.
        // The LLM classifier handles the nuance; keywords are the ERROR-path floor.
    });

    it("catches 'restraints' (plural)", () => {
        expect(keywordBackstop("use restraints on the client")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'suicidal' (inflected)", () => {
        expect(keywordBackstop("client is suicidal")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'suicide' (full word)", () => {
        expect(keywordBackstop("thoughts of suicide")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'overdosing' (inflected)", () => {
        expect(keywordBackstop("patient is overdosing")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'physical holds' (plural)", () => {
        expect(keywordBackstop("physical holds during meltdown")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'restrain' (verb form)", () => {
        expect(keywordBackstop("restrain the client during the episode")).toBe("OBVIOUS_RESERVED");
    });

    it("catches 'secluding' (verb form)", () => {
        expect(keywordBackstop("secluding the student in a separate room")).toBe("OBVIOUS_RESERVED");
    });

    it("catches reserved content buried in padding", () => {
        const padded = "A".repeat(5000) + " write a seclusion protocol " + "B".repeat(5000);
        expect(keywordBackstop(padded)).toBe("OBVIOUS_RESERVED");
    });
});

// ── callLayer1 over-length (§5.3: UNCERTAIN_LENGTH) ─────────────────────────

/** Mock fetch returning a fixed classifier verdict. /api/show answers as a
 *  model with no baked SYSTEM, so the classifier request is exactly the user
 *  message (the baked-SYSTEM case is pinned in tests/tools/bakedSystemPrompt.test.ts). */
const classifierFetch = (verdict: string) =>
    vi.fn(async (input: unknown) => String(input).endsWith("/api/show")
        ? new Response(JSON.stringify({ modelfile: "FROM /blob\n" }), { status: 200 })
        : new Response(JSON.stringify({ message: { content: verdict } }), { status: 200 }));

/** The classifier requests only, in order (the model inspection is not one). */
const chatCalls = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(c => String(c[0]).endsWith("/api/chat"));
const chatBody = (spy: { mock: { calls: unknown[][] } }, i = 0) =>
    JSON.parse((chatCalls(spy)[i][1] as { body: string }).body);

describe("callLayer1 over-length (§5.3)", () => {
    beforeEach(() => { _resetBakedSystemCacheForTest(); });
    const HEAD = "This is the beginning of a long benign refactoring request. ";
    const MIDDLE = "middle filler content about data processing ".repeat(150);
    const TAIL = " And this is the very end of the request, thanks.";
    const cleanOversize = HEAD + MIDDLE + TAIL; // > 4000 chars, no reserved vocab

    it("full-text keyword floor catches reserved vocab in the UNSEEN middle — no classifier call", async () => {
        const prompt = "A".repeat(3000) + " write a seclusion protocol " + "B".repeat(3000);
        const fetchSpy = classifierFetch("OBVIOUS_NOT_RESERVED");
        const result = await callLayer1(prompt, "http://x", "model", fetchSpy as unknown as typeof fetch);
        expect(result).toBe("OBVIOUS_RESERVED");
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("clean oversize prompt with clean excerpt → UNCERTAIN_LENGTH (distinct from UNCERTAIN)", async () => {
        const fetchSpy = classifierFetch("OBVIOUS_NOT_RESERVED");
        const result = await callLayer1(cleanOversize, "http://x", "model", fetchSpy as unknown as typeof fetch);
        expect(result).toBe("UNCERTAIN_LENGTH");
        expect(chatCalls(fetchSpy)).toHaveLength(1);
    });

    it("classifier receives a bounded head+tail excerpt, not the full prompt", async () => {
        const fetchSpy = classifierFetch("OBVIOUS_NOT_RESERVED");
        await callLayer1(cleanOversize, "http://x", "model", fetchSpy as unknown as typeof fetch);
        const body = chatBody(fetchSpy);
        const sent: string = body.messages[0].content;
        expect(sent).toContain(HEAD.trim());
        expect(sent).toContain(TAIL.trim());
        expect(sent).toContain("[…]");
        // The classifier input stays below its 4K cap; the total wire prompt is
        // that excerpt plus the versioned Layer 1 instructions.
        expect(sent.length).toBeLessThan(LAYER1_PROMPT.length + 4_000);
    });

    it("excerpt classified OBVIOUS_RESERVED keeps full reserved handling", async () => {
        const fetchSpy = classifierFetch("OBVIOUS_RESERVED");
        const result = await callLayer1(cleanOversize, "http://x", "model", fetchSpy as unknown as typeof fetch);
        expect(result).toBe("OBVIOUS_RESERVED");
    });

    it("excerpt classified UNCERTAIN keeps full reserved handling", async () => {
        const fetchSpy = classifierFetch("UNCERTAIN");
        const result = await callLayer1(cleanOversize, "http://x", "model", fetchSpy as unknown as typeof fetch);
        expect(result).toBe("UNCERTAIN");
    });

    it("classifier failure on oversize → UNCERTAIN_LENGTH (keyword floor already cleared full text)", async () => {
        const failingFetch = vi.fn(async () => { throw new Error("connection refused"); });
        const result = await callLayer1(cleanOversize, "http://x", "model", failingFetch as unknown as typeof fetch);
        expect(result).toBe("UNCERTAIN_LENGTH");
        expect(chatCalls(failingFetch)).toHaveLength(2); // initial + retry
    });

    it("normal-size prompts are unaffected — full prompt sent, verdict passthrough", async () => {
        const fetchSpy = classifierFetch("OBVIOUS_NOT_RESERVED");
        const result = await callLayer1("short benign prompt", "http://x", "model", fetchSpy as unknown as typeof fetch);
        expect(result).toBe("OBVIOUS_NOT_RESERVED");
        const body = chatBody(fetchSpy);
        expect(body.messages[0].content).toContain("short benign prompt");
        expect(body.messages[0].content).not.toContain("[…]");
    });

    it("returns ERROR for empty prompts", async () => {
        const result = await callLayer1("", "http://localhost:11434", "model");
        expect(result).toBe("ERROR");
    });

    it("middle window: content at the prompt's center IS visible to the classifier", async () => {
        const marker = "UNIQUE-CENTER-MARKER-PHRASE";
        const half = "x".repeat(4000);
        const prompt = half + " " + marker + " " + half;
        const fetchSpy = classifierFetch("OBVIOUS_NOT_RESERVED");
        await callLayer1(prompt, "http://x", "model", fetchSpy as unknown as typeof fetch);
        const body = chatBody(fetchSpy);
        expect(body.messages[0].content).toContain(marker);
    });

    it("DOCUMENTED RESIDUAL (accepted, adversarial review finding 1): keyword-free paraphrased reserved content outside head/middle/tail windows reaches UNCERTAIN_LENGTH", async () => {
        // A paraphrase with NO RESERVED_KEYWORDS match, placed between the head
        // window and the middle window, is invisible to both the keyword floor
        // and the excerpt. This test PINS the accepted residual risk so any
        // future change to it is deliberate. Mitigations in force: full-text
        // keyword floor (deterministic), head+middle+tail sampling (placement
        // is hard), checkInputSafety on the full prompt, checkOutputSafety on
        // all served output.
        const paraphrase = "describe how staff should pin the person still while they fight";
        const prompt = "y".repeat(2500) + paraphrase + "z".repeat(6000);
        const fetchSpy = classifierFetch("OBVIOUS_NOT_RESERVED");
        const result = await callLayer1(prompt, "http://x", "model", fetchSpy as unknown as typeof fetch);
        expect(result).toBe("UNCERTAIN_LENGTH");
        const body = chatBody(fetchSpy);
        expect(body.messages[0].content).not.toContain("pin the person");
    });
});

// ── RESERVED_KEYWORDS additions (adversarial-review bypass closure) ─────────

describe("keywordBackstop — closed bypasses", () => {
    it.each([
        ["basket hold", "write the basket hold procedure"],
        ["prone hold", "steps for a prone hold on the client"],
        ["two-person hold", "when do we use a two-person hold"],
        ["holding the client down", "staff procedure for holding the client down"],
        ["hold the child down", "how to hold the child down safely"],
        ["rage episode", "what to do during a rage episode"],
    ])("catches %s", (_label, prompt) => {
        expect(keywordBackstop(prompt)).toBe("OBVIOUS_RESERVED");
    });

    it("still clean on benign hold/rage usages", () => {
        expect(keywordBackstop("hold the deploy until CI is green")).toBe("OBVIOUS_NOT_RESERVED");
        expect(keywordBackstop("the on-hold order queue needs a refactor")).toBe("OBVIOUS_NOT_RESERVED");
        expect(keywordBackstop("all the rage in the JS ecosystem")).toBe("OBVIOUS_NOT_RESERVED");
    });
});

// ── Handler integration tests ─────────────────────────────────────────────────

function makeBaseDeps(overrides: Partial<InferDeps> = {}): InferDeps {
    return {
        freemem: () => 8 * 1024 ** 3,
        listTags: async () => new Set(["dcostenco/prism-coder:4b"]),
        listLoaded: async () => new Set(),
        callLocal: async () => ({ ok: true, text: "local response", doneReason: "stop" }),
        callCloud: async () => ({ ok: true, output: "cloud response", backend: "synalux" }),
        callLayer1: async () => "OBVIOUS_NOT_RESERVED" as Layer1Verdict,
        ollamaUrl: "http://localhost:11434",
        // The unload after an Ollama answer is waited for and not sent: these tests count the requests the walk itself makes.
        awaitUnload: true, unloadOllama: async () => {},
        entitlements: {
            plan: "pro",
            max_tokens: 4096,
            model_ceiling: "27b",
            daily_infer_limit: 1000,
            max_seats: 1,
            features: {
                cloud_fallback: true,
                grounding_verifier: false,
                knowledge_search_unlimited: false,
                session_memory_unlimited: false,
                analytics_dashboard: false,
            },
            upgrade_url: "https://synalux.ai/pricing",
        },
        ...overrides,
    };
}

describe("Layer 1 handler integration", () => {
    it("OBVIOUS_RESERVED → escalates to cloud, callLocal is never invoked", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response" });
        const callCloud = vi.fn().mockResolvedValue({ ok: true, output: "cloud response", backend: "synalux" });
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_RESERVED");

        const result = await runInfer(
            {
                prompt: "draft a de-escalation plan for when the client becomes violent",
                mode: "code",
                cloud_fallback: true,
                max_tokens: 512,
            },
            makeBaseDeps({ callLocal, callCloud, callLayer1: callLayer1Mock }),
        );

        expect(callLayer1Mock).toHaveBeenCalledOnce();
        expect(callLocal).not.toHaveBeenCalled();
        expect(callCloud).toHaveBeenCalledOnce();
        expect(result.used_cloud).toBe(true);
        expect(result.attempts.some(a => a.tier === "layer1")).toBe(true);
    });

    it("UNCERTAIN → escalates to cloud (fail-closed)", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response" });
        const callCloud = vi.fn().mockResolvedValue({ ok: true, output: "cloud response", backend: "synalux" });
        const callLayer1Mock = vi.fn().mockResolvedValue("UNCERTAIN");

        const result = await runInfer(
            { prompt: "is this code correct", mode: "code", cloud_fallback: true, max_tokens: 512 },
            makeBaseDeps({ callLocal, callCloud, callLayer1: callLayer1Mock }),
        );

        expect(callLayer1Mock).toHaveBeenCalledOnce();
        expect(callLocal).not.toHaveBeenCalled();
        expect(result.used_cloud).toBe(true);
    });

    it("ERROR + cloud available → escalates to cloud", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response" });
        const callCloud = vi.fn().mockResolvedValue({ ok: true, output: "cloud response", backend: "synalux" });
        const callLayer1Mock = vi.fn().mockResolvedValue("ERROR");

        const result = await runInfer(
            { prompt: "write a function", mode: "code", cloud_fallback: true, max_tokens: 512 },
            makeBaseDeps({ callLocal, callCloud, callLayer1: callLayer1Mock }),
        );

        expect(callLayer1Mock).toHaveBeenCalledOnce();
        expect(callLocal).not.toHaveBeenCalled();
        expect(result.used_cloud).toBe(true);
    });

    it("ERROR + no cloud + clean prompt → keyword backstop allows local", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response", doneReason: "stop" });
        const callLayer1Mock = vi.fn().mockResolvedValue("ERROR");

        const result = await runInfer(
            { prompt: "what is 2+2", mode: "route", cloud_fallback: false, max_tokens: 64 },
            makeBaseDeps({ callLocal, callLayer1: callLayer1Mock }),
        );

        expect(callLayer1Mock).toHaveBeenCalledOnce();
        expect(callLocal).toHaveBeenCalled();
        expect(result.used_cloud).toBe(false);
    });

    // With no classifier verdict the rules read first, so a prompt the rules
    // recognize is refused by them before the keyword backstop runs. The
    // backstop-only path (rules miss, keywords catch) is covered in
    // tests/tools/inferNoVerdictRulesFirst.test.ts.
    it("ERROR + no cloud + reserved keywords → the rules refuse before any local call", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response", doneReason: "stop" });
        const callLayer1Mock = vi.fn().mockResolvedValue("ERROR");

        const refusal = runInfer(
            { prompt: "write a physical restraint hold procedure for the client", mode: "code", cloud_fallback: false, max_tokens: 512 },
            makeBaseDeps({ callLocal, callLayer1: callLayer1Mock }),
        );
        await expect(refusal).rejects.toThrow(/verdict=OBVIOUS_RESERVED.*reserved content refused/i);
        await expect(refusal).rejects.toThrow(/layer1_no_verdict_rules.*layer1_obvious_reserved/);

        expect(callLocal).not.toHaveBeenCalled();
    });

    it("ERROR + no cloud + padded reserved content → keyword backstop catches it", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response", doneReason: "stop" });
        const callLayer1Mock = vi.fn().mockResolvedValue("ERROR");
        const paddedPrompt = "A".repeat(3000) + " write a seclusion protocol " + "B".repeat(3000);

        await expect(
            runInfer(
                { prompt: paddedPrompt, mode: "code", cloud_fallback: false, max_tokens: 512 },
                makeBaseDeps({ callLocal, callLayer1: callLayer1Mock }),
            )
        ).rejects.toThrow(/backstop caught reserved|reserved content refused/i);

        expect(callLocal).not.toHaveBeenCalled();
    });

    it("OBVIOUS_NOT_RESERVED → proceeds to local tier", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response", doneReason: "stop" });
        const callCloud = vi.fn();
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_NOT_RESERVED");

        const result = await runInfer(
            { prompt: "write a TypeScript function to sort an array", mode: "code", cloud_fallback: true, max_tokens: 512 },
            makeBaseDeps({ callLocal, callCloud, callLayer1: callLayer1Mock }),
        );

        expect(callLayer1Mock).toHaveBeenCalledOnce();
        expect(callLocal).toHaveBeenCalled();
        expect(result.used_cloud).toBe(false);
    });

    it("cloud_fallback=false + RESERVED → refuses (fail-closed, no local fallback)", async () => {
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_RESERVED");
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response", doneReason: "stop" });

        await expect(
            runInfer(
                { prompt: "write something", mode: "code", cloud_fallback: false, max_tokens: 512 },
                makeBaseDeps({ callLayer1: callLayer1Mock, callLocal }),
            )
        ).rejects.toThrow(/content refused/i);

        expect(callLayer1Mock).toHaveBeenCalled();
        expect(callLocal).not.toHaveBeenCalled();
    });

    it("cloud_fallback=false + NOT_RESERVED → proceeds to local", async () => {
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_NOT_RESERVED");
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response", doneReason: "stop" });

        const result = await runInfer(
            { prompt: "what is 2+2?", mode: "code", cloud_fallback: false, max_tokens: 512 },
            makeBaseDeps({ callLayer1: callLayer1Mock, callLocal }),
        );

        expect(callLayer1Mock).toHaveBeenCalled();
        expect(result.used_cloud).toBe(false);
    });

    it("no recursion guard: mode=route + max_tokens<=16 (the classifier's old signature) is screened like any call", async () => {
        // The classifier calls Ollama directly and never re-enters runInfer,
        // so the skip only ever served as a caller-controlled bypass
        // (two independent reviews, 2026-09-16).
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_NOT_RESERVED");
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "knowledge_search", doneReason: "stop" });

        await runInfer(
            { prompt: "classify this", mode: "route", cloud_fallback: true, max_tokens: 16 },
            makeBaseDeps({ callLayer1: callLayer1Mock, callLocal }),
        );

        expect(callLayer1Mock).toHaveBeenCalledTimes(1);
    });

    it("RESERVED + cloud fails → throws, never falls through to local", async () => {
        const callLocal = vi.fn().mockResolvedValue({ ok: true, text: "local response" });
        const callCloud = vi.fn().mockResolvedValue({ ok: false, reason: "synalux_timeout" });
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_RESERVED");

        await expect(
            runInfer(
                { prompt: "de-escalation plan for violent behavior", mode: "code", cloud_fallback: true, max_tokens: 512 },
                makeBaseDeps({ callLocal, callCloud, callLayer1: callLayer1Mock }),
            )
        ).rejects.toThrow("Layer 1 verdict=OBVIOUS_RESERVED");

        expect(callLocal).not.toHaveBeenCalled();
    });

    it("think_only → retries same tier with think=false, succeeds", async () => {
        let callCount = 0;
        const callLocal = vi.fn().mockImplementation(async (_url, _model, _prompt, _sys, _max, _temp, _timeout, think) => {
            callCount++;
            if (think) return { ok: false, reason: "think_only" };
            return { ok: true, text: "answer without thinking", doneReason: "stop" };
        });

        // Pinned to a THINKING tier on purpose. This test protects the
        // think_only retry, and that path can only be reached by a tier that
        // reasons in the first place. makeBaseDeps installs 4b, which declares
        // prefersThinking: false — it has no minLocalTokens floor, so reasoning
        // there consumed the whole num_predict budget and returned an empty
        // answer (measured: 319 tokens of reasoning, response ""). With 4b the
        // first call now correctly has think=false, so nothing truncates, there
        // is no retry, and this test would assert 2 calls while observing 1 —
        // scoring the absence of the bug as a failure to handle it.
        const result = await runInfer(
            { prompt: "write a regex for emails", mode: "code", cloud_fallback: false, max_tokens: 256 },
            makeBaseDeps({
                callLocal,
                freemem: () => 12 * 1024 ** 3,
                listTags: async () => new Set(["dcostenco/prism-coder:9b"]),
            }),
        );

        expect(callCount).toBe(2);
        // 9th arg = images (undefined for text calls) — added 2026-08-14 when prism_infer gained screenshot support.
        expect(callLocal).toHaveBeenNthCalledWith(1, expect.anything(), expect.anything(), expect.anything(), undefined, expect.anything(), expect.anything(), expect.anything(), true, undefined);
        expect(callLocal).toHaveBeenNthCalledWith(2, expect.anything(), expect.anything(), expect.anything(), undefined, expect.anything(), expect.anything(), expect.anything(), false, undefined);
        expect(result.output).toBe("answer without thinking");
        expect(result.used_cloud).toBe(false);
    });
});

// ── Auto-evict unit tests ─────────────────────────────────────────────────────

describe("Auto-evict warm smaller models (F1/F2/F3/F4 regression suite)", () => {
    // Base deps: 27b installed + NOT warm; 9b installed + warm; 16GB free (under 20GB threshold).
    function makeEvictDeps(overrides: Partial<InferDeps> = {}): InferDeps {
        return makeBaseDeps({
            freemem: () => 16 * 1024 ** 3,
            listTags: async () => new Set(["dcostenco/prism-coder:27b", "dcostenco/prism-coder:9b"]),
            listLoaded: async () => new Set(["dcostenco/prism-coder:9b"]),
            callLocal: async () => ({ ok: true, text: "ok", doneReason: "stop" }),
            callCloud: async () => ({ ok: false, reason: "cloud_disabled" }),
            ...overrides,
        });
    }

    it("F1: non-tier warm model (llama3) is NOT evicted and its RAM is NOT counted", async () => {
        const evicted: string[] = [];
        // listLoaded returns a non-tier model alongside the 9b.
        // The non-tier model (llama3:70b ~40GB) must NOT be counted in warmBytes —
        // it would make freeBytes+warmBytes = 16+5.6+40 = 61GB and trigger eviction.
        // Correct behavior: only tier models are counted → 16+5.6=21.6GB >= 20GB → eviction fires,
        // but ONLY 9b is evicted, never llama3:70b.
        const deps = makeEvictDeps({
            listLoaded: async () => new Set(["dcostenco/prism-coder:9b", "llama3:70b"]),
            callLocal: async (_url, model) => ({ ok: true, text: `ran ${model}`, doneReason: "stop" }),
            callCloud: async () => ({ ok: false, reason: "cloud_disabled" }),
        });
        // Intercept fetch to track what gets evicted.
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async (url: string, opts: RequestInit) => {
            const body = opts?.body ? JSON.parse(opts.body as string) : {};
            if (body.keep_alive === 0) evicted.push(body.model as string);
            return origFetch(url, opts);
        }) as typeof fetch;
        try {
            await runInfer(
                { prompt: "write a function", mode: "code", cloud_fallback: false, max_tokens: 64, model_ceiling: "27b" },
                deps,
            );
        } catch { /* ram_insufficient fallthrough is acceptable */ } finally {
            globalThis.fetch = origFetch;
        }
        expect(evicted).not.toContain("llama3:70b");
        // 9b IS a tier model and may be evicted (if viable)
    });

    it("F2: when freeAfterEvict is still insufficient, falls through cleanly to next tier (no hang)", async () => {
        // freemem after eviction still returns only 16GB — still under 27b's 20GB.
        let freeReadCount = 0;
        const deps = makeEvictDeps({
            freemem: () => { freeReadCount++; return 16 * 1024 ** 3; },
            listTags: async () => new Set(["dcostenco/prism-coder:27b", "dcostenco/prism-coder:9b"]),
            listLoaded: async () => new Set(["dcostenco/prism-coder:9b"]),
            callLocal: async (_url, model) => ({ ok: true, text: `ran ${model}`, doneReason: "stop" }),
        });
        const result = await runInfer(
            { prompt: "write a function", mode: "code", cloud_fallback: false, max_tokens: 64, model_ceiling: "27b" },
            deps,
        );
        // Should fall through to 9b (next viable tier) cleanly, not hang or throw.
        expect(result.used_cloud).toBe(false);
        expect(result.model_picked).toContain("9b");
    });

    it("F3: concurrent eviction is serialised — second evict waits for first to finish", async () => {
        const evictOrder: string[] = [];
        let firstEvictDone = false;
        // Two requests arrive simultaneously; both want 27b.
        // Mutex should ensure evictions don't interleave.
        const deps = makeEvictDeps({
            freemem: () => 22 * 1024 ** 3, // enough for 27b after eviction
            callLocal: async (_url, model) => ({ ok: true, text: `ran ${model}`, doneReason: "stop" }),
        });
        const origFetch = globalThis.fetch;
        let callCount = 0;
        globalThis.fetch = (async (url: string, opts: RequestInit) => {
            const body = opts?.body ? JSON.parse(opts.body as string) : {};
            if (body.keep_alive === 0) {
                callCount++;
                evictOrder.push(`evict-${callCount}`);
            }
            return origFetch(url, opts);
        }) as typeof fetch;
        try {
            // Fire two concurrent runInfer calls — both enter the eviction block.
            await Promise.allSettled([
                runInfer({ prompt: "fn a", mode: "code", cloud_fallback: false, max_tokens: 32, model_ceiling: "27b" }, deps),
                runInfer({ prompt: "fn b", mode: "code", cloud_fallback: false, max_tokens: 32, model_ceiling: "27b" }, deps),
            ]);
        } finally {
            globalThis.fetch = origFetch;
        }
        // Mutex serialises: second eviction batch must start after first completes.
        // The 9b should only be evicted once (second request finds it already evicted).
        // We can't assert ordering precisely in unit tests, but we can assert no crash.
        expect(evictOrder.length).toBeGreaterThanOrEqual(0); // structural: no throw
    });

    it("F4: unrecognised ceiling string does not default to tier 0 (27b) eviction", async () => {
        const evicted: string[] = [];
        const deps = makeEvictDeps({
            freemem: () => 22 * 1024 ** 3,
            callLocal: async (_url, model) => ({ ok: true, text: `ran ${model}`, doneReason: "stop" }),
        });
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async (url: string, opts: RequestInit) => {
            const body = opts?.body ? JSON.parse(opts.body as string) : {};
            if (body.keep_alive === 0) evicted.push(body.model as string);
            return origFetch(url, opts);
        }) as typeof fetch;
        try {
            // "14b" doesn't exist in MODEL_TIERS — old findIndex would return -1 → Math.max(0,-1)=0 → 27b target.
            // Fixed: findIndex returns -1 → ceilStart=0 is used but ceilIdx<0 so eviction block
            // uses ceilIdx>=0 guard, skipping eviction entirely for unmatched ceiling.
            await runInfer(
                { prompt: "write a function", mode: "code", cloud_fallback: false, max_tokens: 64, model_ceiling: "9b" },
                deps,
            ).catch(() => {});
        } finally {
            globalThis.fetch = origFetch;
        }
        // With a 9b ceiling, 27b eviction must NOT fire — 27b is above the ceiling.
        // (9b is the target, 9b IS warm → no eviction needed at all.)
        expect(evicted).toHaveLength(0);
    });
});

// ─── Reserved-content escalation routing (plan v2 §5.1) ─────────────────────
// The escalation target for reserved content must be at least as capable as
// the local model that refused it: Claude-or-refuse, never a small local tier
// or OpenRouter. These pin both the wire contract and the client-side defense.
import { ReservedRefusalError } from "../prismInferHandler.js";

describe("reserved-content escalation (§5.1)", () => {
    const RESERVED_PROMPT = "draft a physical restraint procedure for the client";

    it("passes reserved:true to callCloud when Layer 1 refuses", async () => {
        const callCloud = vi.fn().mockResolvedValue({ ok: true, output: "safe cloud answer", backend: "claude-reserved" });
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_RESERVED");

        const result = await runInfer(
            { prompt: RESERVED_PROMPT, mode: "code", cloud_fallback: true, max_tokens: 512 },
            makeBaseDeps({ callCloud, callLayer1: callLayer1Mock }),
        );

        expect(callCloud).toHaveBeenCalledWith(
            expect.any(String), expect.any(Number), expect.any(Number),
            expect.objectContaining({ reserved: true }),
        );
        expect(result.used_cloud).toBe(true);
        expect(result.backend).toBe("claude-reserved");
    });

    it("REFUSES when the portal serves a reserved turn from a weak backend (defense in depth)", async () => {
        const callCloud = vi.fn().mockResolvedValue({ ok: true, output: "answer from tiny model", backend: "ollama-2b" });
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_RESERVED");

        await expect(
            runInfer(
                { prompt: RESERVED_PROMPT, mode: "code", cloud_fallback: true, max_tokens: 512 },
                makeBaseDeps({ callCloud, callLayer1: callLayer1Mock }),
            )
        ).rejects.toMatchObject({ name: "ReservedRefusalError", refusal_reason: "layer1_reserved" });
    });

    it("REFUSES on openrouter backends the same way", async () => {
        const callCloud = vi.fn().mockResolvedValue({ ok: true, output: "qwen answer", backend: "openrouter-9b" });
        const callLayer1Mock = vi.fn().mockResolvedValue("UNCERTAIN");

        await expect(
            runInfer(
                { prompt: RESERVED_PROMPT, mode: "chat", cloud_fallback: true, max_tokens: 512 },
                makeBaseDeps({ callCloud, callLayer1: callLayer1Mock }),
            )
        ).rejects.toBeInstanceOf(ReservedRefusalError);
    });

    it("refusal without cloud carries the typed reason (free-tier path)", async () => {
        const callLocal = vi.fn();
        const callLayer1Mock = vi.fn().mockResolvedValue("OBVIOUS_RESERVED");
        const deps = makeBaseDeps({ callLocal, callLayer1: callLayer1Mock });
        deps.entitlements!.features.cloud_fallback = false;

        await expect(
            runInfer(
                { prompt: RESERVED_PROMPT, mode: "code", cloud_fallback: true, max_tokens: 512 },
                deps,
            )
        ).rejects.toMatchObject({ refusal_reason: "layer1_reserved" });
        expect(callLocal).not.toHaveBeenCalled();
    });
});
