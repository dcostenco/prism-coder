import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { _setCacheForTest, _resetEntitlementsForTest, type PrismEntitlements } from "../../src/utils/entitlements.js";

const GB = 1024 ** 3;

const ENTERPRISE_ENTITLEMENTS: PrismEntitlements = {
    plan: "enterprise",
    model_ceiling: "27b",
    daily_infer_limit: 100000,
    max_tokens: 4096,
    max_seats: 25,
    features: {
        cloud_fallback: true,
        grounding_verifier: true,
        knowledge_search_unlimited: true,
        session_memory_unlimited: true,
        analytics_dashboard: true,
    },
    upgrade_url: "https://synalux.ai/pricing",
};

beforeEach(() => {
    _setCacheForTest(ENTERPRISE_ENTITLEMENTS, 60_000);
});

afterAll(() => {
    _resetEntitlementsForTest();
});

const INSTALLED_ALL = new Set([
    "fixture-coder:xl",
    "fixture-coder:lg",
    "fixture-coder:md",
    "fixture-coder:sm",
]);

function makeDeps(overrides: Partial<InferDeps>): InferDeps {
    return {
        freemem: () => 30 * GB,
        listTags: async () => INSTALLED_ALL,
        listLoaded: async () => new Set<string>(),
        callLocal: async () => ({ ok: false as const, reason: "default_mock_fail" }),
        callCloud: async () => ({ ok: false as const, reason: "default_mock_fail" }),
        ollamaUrl: "http://localhost:11434",
        callLayer1: async () => "OBVIOUS_NOT_RESERVED",
        ...overrides,
    };
}

function args(extra: Partial<PrismInferArgs> = {}): PrismInferArgs {
    return { prompt: "ping", ...extra };
}

describe("runInfer — local-first cascade", () => {
    it("hits 27B first on a high-RAM box", async () => {
        const calls: string[] = [];
        const deps = makeDeps({
            callLocal: async (_url, model) => {
                calls.push(model);
                return { ok: true as const, text: "pong-27b" };
            },
        });
        const r = await runInfer(args(), deps);
        expect(r.backend).toBe("ollama-27b");
        expect(r.model_picked).toBe("fixture-coder:xl");
        expect(r.output).toBe("pong-27b");
        expect(r.used_cloud).toBe(false);
        expect(calls).toEqual(["fixture-coder:xl"]);
    });

    it("falls down to 9B when 27B fails", async () => {
        const calls: string[] = [];
        const deps = makeDeps({
            callLocal: async (_url, model) => {
                calls.push(model);
                if (model === "fixture-coder:xl") return { ok: false as const, reason: "timeout" };
                return { ok: true as const, text: `pong-${model}` };
            },
        });
        const r = await runInfer(args(), deps);
        expect(calls).toEqual(["fixture-coder:xl", "fixture-coder:lg"]);
        expect(r.backend).toBe("ollama-9b");
    });

    it("honors model_ceiling — 9b on a 64GB box never tries 27B", async () => {
        const calls: string[] = [];
        const deps = makeDeps({
            freemem: () => 64 * GB,
            callLocal: async (_url, model) => {
                calls.push(model);
                return { ok: true as const, text: "pong" };
            },
        });
        const r = await runInfer(args({ model_ceiling: "9b" }), deps);
        expect(calls).toEqual(["fixture-coder:lg"]);
        expect(r.model_picked).toBe("fixture-coder:lg");
    });

    it("skips tiers not installed in Ollama", async () => {
        const calls: string[] = [];
        const partial = new Set(["fixture-coder:md", "fixture-coder:sm"]);
        const deps = makeDeps({
            freemem: () => 30 * GB,
            listTags: async () => partial,
            callLocal: async (_url, model) => {
                calls.push(model);
                return { ok: true as const, text: "pong" };
            },
        });
        const r = await runInfer(args(), deps);
        expect(calls).toEqual(["fixture-coder:md"]);
        expect(r.attempts).toContainEqual({ tier: "fixture-coder:xl", reason: "not_pulled" });
        expect(r.attempts).toContainEqual({ tier: "fixture-coder:lg", reason: "not_pulled" });
    });

    // 6 GB, not 5: the vision push raised the 4b floor to 5.2 GB.
    it("RAM gate: 6 GB free skips 27B and 9B, picks 4b", async () => {
        const calls: string[] = [];
        const deps = makeDeps({
            freemem: () => 6 * GB,
            callLocal: async (_url, model) => {
                calls.push(model);
                return { ok: true as const, text: "pong" };
            },
        });
        const r = await runInfer(args(), deps);
        expect(calls).toEqual(["fixture-coder:md"]);
        expect(r.model_picked).toBe("fixture-coder:md");
    });

    it("RAM gate: 2 GB free → no local pick, errors with cloud_fallback=false", async () => {
        const deps = makeDeps({
            freemem: () => 2 * GB,
            callLocal: vi.fn(),
        });
        await expect(runInfer(args(), deps)).rejects.toThrow(/no backend produced output/);
        expect(deps.callLocal).not.toHaveBeenCalled();
    });

    it("Ollama unreachable → goes straight to cloud when allowed", async () => {
        const cloudFn = vi.fn(async () => ({ ok: true as const, output: "from-cloud", backend: "ollama-9b" }));
        const deps = makeDeps({
            listTags: async () => null,
            callLocal: vi.fn(),
            callCloud: cloudFn,
        });
        const r = await runInfer(args({ cloud_fallback: true }), deps);
        expect(r.used_cloud).toBe(true);
        expect(r.output).toBe("from-cloud");
        expect(cloudFn).toHaveBeenCalledOnce();
        expect(deps.callLocal).not.toHaveBeenCalled();
    });

    it("all local fail + cloud_fallback=true → cloud answer returned", async () => {
        const cloudFn = vi.fn(async () => ({ ok: true as const, output: "from-claude", backend: "claude-opus-last-resort" }));
        const deps = makeDeps({
            callLocal: async () => ({ ok: false as const, reason: "timeout" }),
            callCloud: cloudFn,
        });
        const r = await runInfer(args({ cloud_fallback: true }), deps);
        expect(r.used_cloud).toBe(true);
        expect(r.backend).toBe("claude-opus-last-resort");
        expect(r.attempts.length).toBeGreaterThanOrEqual(4); // tried all 4 local tiers
    });

    it("all local fail + cloud_fallback=false → throws (the explicit opt-out; the default now follows the plan)", async () => {
        const deps = makeDeps({
            callLocal: async () => ({ ok: false as const, reason: "network" }),
            callCloud: vi.fn(),
        });
        await expect(runInfer(args({ cloud_fallback: false }), deps)).rejects.toThrow();
        expect(deps.callCloud).not.toHaveBeenCalled();
    });

    it("cloud_fallback=true but cloud also fails → throws with full attempt log", async () => {
        const deps = makeDeps({
            callLocal: async () => ({ ok: false as const, reason: "timeout" }),
            callCloud: async () => ({ ok: false as const, reason: "synalux_http_503" }),
        });
        await expect(runInfer(args({ cloud_fallback: true }), deps)).rejects.toThrow(/synalux_http_503/);
    });
});

describe("runInfer — telemetry", () => {
    it("reports ram_free_mb in megabytes", async () => {
        const deps = makeDeps({
            freemem: () => 16 * GB,
            callLocal: async () => ({ ok: true as const, text: "ok" }),
        });
        const r = await runInfer(args(), deps);
        expect(r.ram_free_mb).toBe(16 * 1024);
    });

    it("latency_ms is non-negative", async () => {
        const deps = makeDeps({
            callLocal: async () => ({ ok: true as const, text: "ok" }),
        });
        const r = await runInfer(args(), deps);
        expect(r.latency_ms).toBeGreaterThanOrEqual(0);
    });
});

describe("runInfer — warm-model bypass", () => {
    it("uses already-loaded 27B even when freemem says insufficient", async () => {
        const calls: string[] = [];
        const deps = makeDeps({
            freemem: () => 2 * GB, // would normally block everything
            listLoaded: async () => new Set(["fixture-coder:xl"]),
            callLocal: async (_url, model) => {
                calls.push(model);
                return { ok: true as const, text: "warm-27b" };
            },
        });
        const r = await runInfer(args(), deps);
        expect(calls).toEqual(["fixture-coder:xl"]);
        expect(r.backend).toBe("ollama-27b");
        expect(r.output).toBe("warm-27b");
    });

    it("warm bypass respects model_ceiling", async () => {
        const calls: string[] = [];
        const deps = makeDeps({
            freemem: () => 2 * GB,
            listLoaded: async () => new Set(["fixture-coder:xl", "fixture-coder:lg"]),
            callLocal: async (_url, model) => {
                calls.push(model);
                return { ok: true as const, text: "ok" };
            },
        });
        // ceiling forbids 27B; should pick 9B even though both are warm
        const r = await runInfer(args({ model_ceiling: "9b" }), deps);
        expect(calls).toEqual(["fixture-coder:lg"]);
        expect(r.model_picked).toBe("fixture-coder:lg");
    });
});

// ─── L3 verifier integration ────────────────────────────────────────────

describe("runInfer — L3 grounding verifier integration", () => {
    function verifierMock(outcome: {
        action: "served" | "refused_fabricated" | "refused_no_evidence" | "refused_timeout";
        finalText: string;
        refusalClaim?: string;
    }) {
        return vi.fn(async () => ({
            action: outcome.action,
            finalText: outcome.finalText,
            claims: [],
            verifierChain: [{ model: "fixture-coder:sm", verdict: "ENTAILED" as const, latencyMs: 50 }],
            refusalClaim: outcome.refusalClaim,
        }));
    }

    it("bypasses the verifier entirely when verify is omitted (default false)", async () => {
        const callVerifier = vi.fn();
        const deps = makeDeps({
            callLocal: async () => ({ ok: true as const, text: "You have 8 patients." }),
            callVerifier: callVerifier as any,
        });
        const r = await runInfer(args(), deps);
        expect(callVerifier).not.toHaveBeenCalled();
        expect(r.output).toBe("You have 8 patients.");
        expect(r.verification).toBeUndefined();
    });

    it("protects memory evidence even when a healthy local response could use the Portal verifier", async () => {
        const callVerifier = verifierMock({ action: "served", finalText: "Hosted rewrite" });
        const callCloud = vi.fn();
        const result = await runInfer(args({ verify: true, cloud_fallback: true,
            evidence: [{ source: "memory", content: "Synthetic on-device evidence" }] }),
            makeDeps({ callVerifier: callVerifier as any, callCloud,
                callLocal: async () => ({ ok: true as const, text: "Local answer" }) }),
            { localOnly: true });

        expect(result.output).toBe("Local answer");
        expect(result.used_cloud).toBe(false);
        expect(callVerifier).not.toHaveBeenCalled();
        expect(callCloud).not.toHaveBeenCalled();
    });

    it("calls the verifier when verify=true and substitutes a refusal for fabricated claims", async () => {
        const deps = makeDeps({
            callLocal: async () => ({ ok: true as const, text: "You have 8 patients." }),
            callVerifier: verifierMock({
                action: "refused_fabricated",
                finalText: 'I can\'t ground "8 patients" in the evidence provided.',
                refusalClaim: "8 patients",
            }) as any,
        });
        const r = await runInfer(args({ verify: true, evidence: [{ source: "x", content: "count: 0" }] }), deps);
        expect(r.output).toMatch(/can't ground "8 patients"/);
        expect(r.verification?.action).toBe("refused_fabricated");
        expect(r.verification?.refusalClaim).toBe("8 patients");
    });

    it("serves the draft unchanged when the verifier returns served", async () => {
        const deps = makeDeps({
            callLocal: async () => ({ ok: true as const, text: "You have 0 patients." }),
            callVerifier: verifierMock({ action: "served", finalText: "You have 0 patients." }) as any,
        });
        const r = await runInfer(args({ verify: true, evidence: [{ source: "x", content: "count: 0" }] }), deps);
        expect(r.output).toBe("You have 0 patients.");
        expect(r.verification?.action).toBe("served");
    });

    it("applies verification to cloud fallback output too", async () => {
        const callVerifier = verifierMock({
            action: "refused_fabricated",
            finalText: 'I can\'t ground "Jane Doe".',
            refusalClaim: "Jane Doe",
        });
        const deps = makeDeps({
            listTags: async () => new Set<string>(), // no local tiers
            callCloud: async () => ({ ok: true as const, output: "Jane Doe is your next appointment.", backend: "synalux-claude" }),
            callVerifier: callVerifier as any,
        });
        const r = await runInfer(args({ verify: true, cloud_fallback: true, evidence: [{ source: "x", content: "rows: []" }] }), deps);
        expect(r.used_cloud).toBe(true);
        expect(r.output).toMatch(/can't ground "Jane Doe"/);
        expect(r.verification?.action).toBe("refused_fabricated");
    });

    it("passes verifier_model + verifier_timeout_ms through to the verifier", async () => {
        const callVerifier = vi.fn(async (opts: any) => ({
            action: "served" as const,
            finalText: opts.draft,
            claims: [],
            verifierChain: [],
        }));
        const deps = makeDeps({
            callLocal: async () => ({ ok: true as const, text: "draft" }),
            callVerifier: callVerifier as any,
        });
        await runInfer(args({
            verify: true,
            evidence: [{ source: "x", content: "y" }],
            verifier_model: "fixture-coder:md",
            verifier_timeout_ms: 5000,
        }), deps);
        const call = callVerifier.mock.calls[0][0] as any;
        expect(call.verifierModel).toBe("fixture-coder:md");
        expect(call.timeoutMs).toBe(5000);
    });
});
