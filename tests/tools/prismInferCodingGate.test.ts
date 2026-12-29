import * as safety from "../../src/utils/safetyGate.js";
import { describe, expect, it, vi } from "vitest";
import {
    inferResponseHeader, inferStructuredResult, runInfer,
    type InferDeps,
    type PrismInferArgs,
} from "../../src/tools/prismInferHandler.js";
import type { PrismEntitlements } from "../../src/utils/entitlements.js";


const GB = 1024 ** 3;
const INSTALLED = new Set(["fixture-coder:lg"]);
const ENTITLEMENTS: PrismEntitlements = {
    plan: "enterprise",
    model_ceiling: "27b",
    daily_infer_limit: 100_000,
    max_tokens: 4_096,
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

const PROMPT =
    "Implement class TrieNode with a valid Python constructor. " +
    "Return only the implementation source code.";
const BAD_DRAFT =
    "class TrieNode:\n" +
    "    def __init__():\n" +
    "        self.children = {}";
const GOOD_DRAFT =
    "class TrieNode:\n" +
    "    def __init__(self):\n" +
    "        self.children = {}";

function args(extra: Partial<PrismInferArgs> = {}): PrismInferArgs {
    return {
        prompt: PROMPT,
        mode: "code",
        model_ceiling: "9b",
        escalation: "report",
        ...extra,
    };
}

function deps(overrides: Partial<InferDeps> = {}): InferDeps {
    return {
        freemem: () => 16 * GB,
        listTags: async () => INSTALLED,
        listLoaded: async () => new Set<string>(),
        callLocal: vi.fn(async () => ({ ok: true as const, text: GOOD_DRAFT })),
        callCloud: vi.fn(async () => ({
            ok: true,
            output: GOOD_DRAFT,
            backend: "gemini-3.6-flash",
        })),
        ollamaUrl: "http://127.0.0.1:11434",
        entitlements: ENTITLEMENTS,
        callLayer1: vi.fn(async () => "OBVIOUS_NOT_RESERVED" as const),
        ...overrides,
    };
}

describe("prism_infer coding quality gate", () => {

    it("does not apply implementation checks to route mode", async () => {
        const callLocal = vi.fn(async () => ({ ok: true as const, text: BAD_DRAFT }));
        const result = await runInfer(
            args({ mode: "route", max_tokens: 32 }),
            deps({ callLocal }),
        );

        expect(callLocal).toHaveBeenCalledOnce();
        expect(result.quality_gate_failed).toBeUndefined();
    });
});



describe("edit validation follows the served bytes", () => {
    for (const language of ["python", "typescript"]) {
        for (const stage of ["initial", "fallback", "deterministic", "repair"]) {
            for (const status of ["valid", "invalid", "unchecked"] as const) {
                it([language, stage, status].join(" "), async () => {
                    const good = language === "python" ? GOOD_DRAFT : "export const answer = 42;";
                    const broken = language === "python" ? "def broken(:\n    pass" : "```typescript\nexport const n: number = ;\n```";
                    const first = stage === "repair" ? broken :
                        stage === "deterministic" && language === "python" ? "def walk(node):\n    for key, child in node.children.keys():\n        pass" :
                        stage === "deterministic" ? "```typescript\nexport const ids: Array = [];\n```" : good;
                    let generated = 0;
                    const callLocal = vi.fn(async () => stage === "fallback"
                        ? { ok: false as const, reason: "timeout" }
                        : { ok: true as const, text: generated++ === 0 ? first : good });
                    const callCloud = vi.fn(async () => ({ ok: true as const, output: good, backend: "synalux-9b" }));
                    const reason = status === "valid" ? "parsed" : status === "invalid" ? "syntax_error" : "parser_unavailable";
                    const inspectEdits = vi.fn(() => [{ id: 0, status, reason }]);
                    const r = await runInfer(args({ prompt: "zzsyn238", cloud_fallback: stage === "fallback" }),
                        deps({ callLocal, callCloud, inspectEdits }));
                    expect(callLocal).toHaveBeenCalledTimes(stage === "repair" ? 2 : 1);
                    expect(callCloud).toHaveBeenCalledTimes(stage === "fallback" ? 1 : 0);
                    if (stage === "deterministic") expect(r.output).toContain(language === "python" ? "children.items()" : "Array<");
                    else expect(r.output).toBe(good);
                    expect(inspectEdits).toHaveBeenCalledExactlyOnceWith(r.output);
                    expect(inferStructuredResult(r).edit_validation).toEqual({
                        version: 1, status, targets: [{ id: 0, status, reason }],
                    });
                    expect(inferResponseHeader(r)).toContain("edit_validation=" + status);
                });
            }
        }
    }
});

it("does not diagnose or restore a draft replaced by output safety", async () => {
    const safetyCheck = vi.spyOn(safety, "checkOutputSafety").mockReturnValue({ text: "Replacement notice." });
    try {
        const inspectEdits = vi.fn(() => [{ id: 0, status: "valid" as const, reason: "parsed" }]);
        const r = await runInfer(args(), deps({ inspectEdits }));
        expect(r.output_origin).toBe("replaced");
        expect(r.output).toBe("Replacement notice.");
        expect(inspectEdits).not.toHaveBeenCalled();
        expect(inferStructuredResult(r)).not.toHaveProperty("edit_validation");
    } finally { safetyCheck.mockRestore(); }
});

describe("served edit diagnostics without an injected inspector", () => {
    const edit = (file: string, code: string, old = "") => "<<<<<<< FILE " + file + "\n" +
        (old ? old + "\n" : "") + "=======\n" + code + "\n>>>>>>>";
    const prompt = "zzsyn238\nFiles that may change: a.ts, b.py, c.sql";
    async function serve(outputs: string[]) {
        let i = 0;
        const callLocal = vi.fn(async () => ({ok:true as const, text:outputs[i++] ?? "unexpected"}));
        const r = await runInfer(args({prompt,cloud_fallback:false}), deps({callLocal}));
        expect(callLocal).toHaveBeenCalledTimes(outputs.length);
        expect(r.output).toBe(outputs.at(-1));
        return inferStructuredResult(r).edit_validation;
    }
    it("reports actual creation checks and unsupported modes separately", async () => {
        const out = [edit("a.ts","export const value = 1;"),edit("b.py","value = 1"),edit("c.sql","SELECT 1;")].join("\n");
        expect(await serve([out])).toEqual({version:1,status:"unchecked",targets:[
            {id:0,status:"valid",reason:"parsed"},{id:1,status:"valid",reason:"parsed"},
            {id:2,status:"unchecked",reason:"unsupported"},
        ]});
    });
    it("does not count multiple changes to one target as separate checked files", async () => {
        const out = [edit("a.ts","const a = 1;"),edit("b.py","    return 2","    return 1"),
            edit("a.ts","const a = ;","const a = 1;")].join("\n");
        expect(await serve([out])).toEqual({version:1,status:"unchecked",targets:[
            {id:0,status:"unchecked",reason:"incomplete_context"},{id:1,status:"unchecked",reason:"incomplete_context"},
        ]});
    });
    it("drops the broken draft when a repair changes the target", async () => {
        expect(await serve([edit("a.ts","export const value = ;"),edit("b.py","value = 1")]))
            .toEqual({version:1,status:"valid",targets:[{id:0,status:"valid",reason:"parsed"}]});
    });
    it("never borrows the local result for a cloud fallback", async () => {
        const out = edit("a.ts","export const value = 1;");
        const callCloud = vi.fn(async () => ({ok:true,output:out,backend:"synalux-9b"}));
        const r = await runInfer(args({prompt,cloud_fallback:true}),deps({
            callLocal:async()=>({ok:false as const,reason:"timeout"}), callCloud,
        }));
        expect(callCloud).toHaveBeenCalledOnce();
        expect(r.output).toBe(out);
        expect(r.edit_validation).toEqual({version:1,status:"unchecked",targets:[{id:0,status:"unchecked",reason:"not_checked"}]});
    });
});
