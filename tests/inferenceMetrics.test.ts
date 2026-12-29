import { describe, it, expect, beforeEach } from "vitest";
import {
    recordInference,
    getInferenceSnapshot,
    resetInferenceMetrics,
    formatInferenceMetrics,
    inferenceMetricsHandler,
    estimateTokens,
} from "../src/utils/inferenceMetrics.js";

beforeEach(() => {
    resetInferenceMetrics();
});

describe("recordInference", () => {
    it("increments localCalls for local backend", () => {
        recordInference({ backend: "ollama-27b", model_picked: "fixture-coder:xl", used_cloud: false, latency_ms: 100 });
        const snap = getInferenceSnapshot();
        expect(snap.localCalls).toBe(1);
        expect(snap.cloudCalls).toBe(0);
    });

    it("increments cloudCalls for cloud backend", () => {
        recordInference({ backend: "synalux", model_picked: null, used_cloud: true, latency_ms: 200 });
        const snap = getInferenceSnapshot();
        expect(snap.localCalls).toBe(0);
        expect(snap.cloudCalls).toBe(1);
    });

    it("skips safety_gate intercepts entirely", () => {
        recordInference({ backend: "safety_gate", model_picked: null, used_cloud: false, latency_ms: 1 });
        const snap = getInferenceSnapshot();
        expect(snap.totalCalls).toBe(0);
    });

    it("accumulates token counts", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 100, completion_tokens: 50 });
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 60, prompt_tokens: 200, completion_tokens: 80 });
        const snap = getInferenceSnapshot();
        expect(snap.promptTokensEvaluated).toBe(300);
        expect(snap.totalCompletionTokens).toBe(130);
        expect(snap.totalTokens).toBe(430);
    });

    it("handles undefined token counts as 0", () => {
        recordInference({ backend: "ollama-2b", model_picked: "fixture-coder:sm", used_cloud: false, latency_ms: 10 });
        const snap = getInferenceSnapshot();
        expect(snap.promptTokensEvaluated).toBe(0);
        expect(snap.totalCompletionTokens).toBe(0);
    });

    it("keys byModel on model_picked when available", () => {
        recordInference({ backend: "ollama-27b", model_picked: "fixture-coder:xl", used_cloud: false, latency_ms: 100, prompt_tokens: 50, completion_tokens: 25 });
        const snap = getInferenceSnapshot();
        expect(snap.byModel["fixture-coder:xl"]).toBeDefined();
        expect(snap.byModel["fixture-coder:xl"].calls).toBe(1);
    });

    it("keys byModel on backend when model_picked is null", () => {
        recordInference({ backend: "synalux-27b", model_picked: null, used_cloud: true, latency_ms: 200 });
        const snap = getInferenceSnapshot();
        expect(snap.byModel["synalux-27b"]).toBeDefined();
    });

    it("accumulates per-model stats across multiple calls", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 100, completion_tokens: 50 });
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 70, prompt_tokens: 150, completion_tokens: 60 });
        recordInference({ backend: "synalux", model_picked: null, used_cloud: true, latency_ms: 200, prompt_tokens: 80, completion_tokens: 40 });
        const snap = getInferenceSnapshot();
        expect(snap.byModel["fixture-coder:lg"].calls).toBe(2);
        expect(snap.byModel["fixture-coder:lg"].promptTokensEvaluated).toBe(250);
        expect(snap.byModel["synalux"].calls).toBe(1);
    });
});

describe("getInferenceSnapshot", () => {
    it("returns zeroed snapshot when no calls recorded", () => {
        const snap = getInferenceSnapshot();
        expect(snap.totalCalls).toBe(0);
        expect(snap.localPct).toBe(0);
        expect(snap.cloudPct).toBe(0);
        expect(Object.keys(snap.byModel)).toHaveLength(0);
    });

    it("percentages always sum to 100", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50 });
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50 });
        recordInference({ backend: "synalux", model_picked: null, used_cloud: true, latency_ms: 200 });
        const snap = getInferenceSnapshot();
        expect(snap.localPct + snap.cloudPct).toBe(100);
    });

    it("100% local when no cloud calls", () => {
        recordInference({ backend: "ollama-4b", model_picked: "fixture-coder:md", used_cloud: false, latency_ms: 30 });
        const snap = getInferenceSnapshot();
        expect(snap.localPct).toBe(100);
        expect(snap.cloudPct).toBe(0);
    });

    it("deep-copies byModel", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 100, prompt_tokens: 50, completion_tokens: 25 });
        const snap1 = getInferenceSnapshot();
        snap1.byModel["fixture-coder:lg"].calls = 999;
        const snap2 = getInferenceSnapshot();
        expect(snap2.byModel["fixture-coder:lg"].calls).toBe(1);
    });
});

describe("cloudTokensSavedEst", () => {
    it("accumulates on local calls only", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 100, completion_tokens: 50 });
        recordInference({ backend: "ollama-27b", model_picked: "fixture-coder:xl", used_cloud: false, latency_ms: 80, prompt_tokens: 200, completion_tokens: 80 });
        const snap = getInferenceSnapshot();
        expect(snap.cloudTokensSavedEst).toBe(100 + 50 + 200 + 80);
    });

    it("does not accumulate on cloud calls", () => {
        recordInference({ backend: "synalux", model_picked: null, used_cloud: true, latency_ms: 200, prompt_tokens: 300, completion_tokens: 100 });
        const snap = getInferenceSnapshot();
        expect(snap.cloudTokensSavedEst).toBe(0);
    });

    it("resets to zero on session boundary", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 150, completion_tokens: 70 });
        expect(getInferenceSnapshot().cloudTokensSavedEst).toBe(220);
        resetInferenceMetrics();
        expect(getInferenceSnapshot().cloudTokensSavedEst).toBe(0);
    });

    it("displays in output when > 0", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 1000, completion_tokens: 500 });
        const out = formatInferenceMetrics();
        expect(out).toContain("Eligible local tokens (est.): 1,500");
    });

    it("shows zero when only cloud calls", () => {
        recordInference({ backend: "synalux", model_picked: null, used_cloud: true, latency_ms: 200, prompt_tokens: 100, completion_tokens: 50 });
        const snap = getInferenceSnapshot();
        expect(snap.cloudTokensSavedEst).toBe(0);
    });
});

describe("resetInferenceMetrics", () => {
    it("clears all state", () => {
        recordInference({ backend: "ollama-27b", model_picked: "fixture-coder:xl", used_cloud: false, latency_ms: 100, prompt_tokens: 500, completion_tokens: 200 });
        resetInferenceMetrics();
        const snap = getInferenceSnapshot();
        expect(snap.totalCalls).toBe(0);
        expect(snap.totalTokens).toBe(0);
        expect(Object.keys(snap.byModel)).toHaveLength(0);
    });

    it("allows recording after reset", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 100, completion_tokens: 50 });
        resetInferenceMetrics();
        recordInference({ backend: "ollama-4b", model_picked: "fixture-coder:md", used_cloud: false, latency_ms: 30, prompt_tokens: 40, completion_tokens: 20 });
        const snap = getInferenceSnapshot();
        expect(snap.totalCalls).toBe(1);
        expect(snap.byModel["fixture-coder:lg"]).toBeUndefined();
        expect(snap.byModel["fixture-coder:md"]).toBeDefined();
    });
});

describe("formatInferenceMetrics", () => {
    it("returns empty string when no calls", () => {
        expect(formatInferenceMetrics()).toBe("");
    });

    it("single model hides breakdown", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 100, prompt_tokens: 200, completion_tokens: 80 });
        const out = formatInferenceMetrics();
        expect(out).toContain("Total calls: 1");
        expect(out).toContain("Local: 1 (100%)");
        expect(out).not.toContain("By model:");
    });

    it("multi-model shows breakdown sorted by calls", () => {
        recordInference({ backend: "ollama-27b", model_picked: "fixture-coder:xl", used_cloud: false, latency_ms: 100, prompt_tokens: 100, completion_tokens: 50 });
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 80, completion_tokens: 40 });
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 60, prompt_tokens: 90, completion_tokens: 45 });
        const out = formatInferenceMetrics();
        expect(out).toContain("By model:");
        expect(out.indexOf("fixture-coder:lg")).toBeLessThan(out.indexOf("fixture-coder:xl"));
    });

    it("handler returns message when no calls", async () => {
        const result = await inferenceMetricsHandler();
        expect(result.content[0].text).toContain("No prism_infer calls");
        expect(result.content[0].text).toContain("local-model delegation");
    });

    it("handler returns metrics block when calls exist", async () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 100, prompt_tokens: 200, completion_tokens: 80 });
        const result = await inferenceMetricsHandler();
        expect(result.content[0].text).toContain("Total calls: 1");
        expect(result.content[0].text).toContain("Local: 1 (100%)");
    });

    it("mixed local and cloud", () => {
        recordInference({ backend: "ollama-9b", model_picked: "fixture-coder:lg", used_cloud: false, latency_ms: 50, prompt_tokens: 100, completion_tokens: 50 });
        recordInference({ backend: "synalux", model_picked: null, used_cloud: true, latency_ms: 200, prompt_tokens: 80, completion_tokens: 40 });
        const out = formatInferenceMetrics();
        expect(out).toContain("Local: 1 (50%)");
        expect(out).toContain("Cloud: 1 (50%)");
    });
});

describe("estimateTokens never undercounts the ctx gate", () => {
    // The estimate feeds the ctx gate, so UNDERCOUNTING is the dangerous
    // direction: the model accepts the request, ollama silently drops whatever
    // does not fit, and the answer comes back confident and wrong.
    //
    // A large JSON payload with a marker on the first line must not clear the
    // gate on an underestimate: it would be served with most of the input
    // discarded and answered wrongly.
    //
    // The punctuation test cannot see this: base64 and minified payloads have
    // almost no code punctuation, so they would take the PROSE divisor while
    // really tokenising far denser. Whitespace density separates them where
    // punctuation cannot.
    const ratios: Array<[string, string, number]> = [
        ["base64", Buffer.from("x".repeat(30000)).toString("base64").slice(0, 40000), 1.31],
        ["dense JSON", JSON.stringify(Array.from({ length: 900 }, (_v, i) => ({ id: i, sku: "SKU-" + i, r: "north" }))), 1.58],
        ["minified source", "function a(b,c){return b?c:[b,c].map(x=>x*2).filter(Boolean)};".repeat(600), 2.44],
        ["typescript", "    const value = compute(input);\n    if (value > 0) { return { ok: true }; }\n".repeat(700), 3.68],
        ["prose", "The quarterly reconciliation report indicates the balance was adjusted. ".repeat(600), 4.0],
    ];

    for (const [name, text, chPerTok] of ratios) {
        it(`overcounts rather than undercounts ${name}`, () => {
            const truth = Math.ceil(text.length / chPerTok);
            const est = estimateTokens(text);
            expect(est, `${name}: estimated ${est} for a payload that tokenises to ~${truth}`)
                .toBeGreaterThanOrEqual(truth);
        });
    }

    it("does not inflate ordinary prose into a refusal", () => {
        // The other direction still matters: overcounting costs an unnecessary
        // escalation, and a gate that refuses normal work gets routed around.
        const prose = "The quarterly reconciliation report indicates the balance was adjusted. ".repeat(600);
        expect(estimateTokens(prose)).toBeLessThan(prose.length / 3);
    });
});

describe("usage and estimated displacement are separate", () => {
    const draft = { backend: "omlx", model_picked: "fixture", used_cloud: false,
        prompt_tokens: 1081, completion_tokens: 1024, latency_ms: 18123 };
    it.each([
        { gate_outcome: { status: "degraded" as const, reason: "hard_truncation", served_anyway: true } },
        { output_origin: "replaced" as const, gate_outcome: { status: "success" as const, served_anyway: false } },
        { edit_validation: { status: "invalid" as const } },
        { quality_gate_failed: true },
        { quality_gate_failed: true, gate_outcome: { status: "success" as const, served_anyway: false } },
    ])("retains the discarded draft in usage but credits zero (%#)", flags => {
        recordInference({ ...draft, ...flags });
        expect(getInferenceSnapshot()).toMatchObject({
            localCalls: 1, totalTokens: 2105, totalCompletionTokens: 1024, cloudTokensSavedEst: 0,
            localPromptTokensEst: 0, localCompletionTokens: 0,
            byModel: { fixture: { calls: 1, completionTokens: 1024 } },
        });
        expect(formatInferenceMetrics(true)).toContain("0 eligible local tok (est.)");
        expect(formatInferenceMetrics()).not.toMatch(/saved.*2,?105/i);
        recordInference({ ...draft, prompt_tokens: 8, completion_tokens: 5 });
        expect(getInferenceSnapshot().cloudTokensSavedEst).toBe(13);
    });
});

it("an unchecked edit is usage only even when inference succeeded", () => {
    const draft = { backend: "omlx", model_picked: "fixture", used_cloud: false,
        prompt_tokens: 1081, completion_tokens: 1024, latency_ms: 123 };
    for (const gate of [{}, { gate_outcome: { status: "success" as const, served_anyway: false } }]) {
        resetInferenceMetrics();
        recordInference({ ...draft, ...gate, edit_validation: { status: "unchecked" } });
        expect(getInferenceSnapshot()).toMatchObject({
            localCalls: 1, totalTokens: 2105, cloudTokensSavedEst: 0,
            byModel: { fixture: { calls: 1, completionTokens: 1024 } },
            byModelLocal: { fixture: { calls: 1, promptTokensEvaluated: 0, completionTokens: 0 } },
        });
        recordInference({ ...draft, ...gate });
        expect(getInferenceSnapshot().cloudTokensSavedEst).toBe(2105);
    }
});
