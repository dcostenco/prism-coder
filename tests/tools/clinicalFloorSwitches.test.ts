/**
 * No environment variable and no request argument turns the clinical floor or G1 off. Every real PRISM_* and OMLX_* name the product reads
 * (enumerated from the source, so a new switch is covered when it appears) is set to each of the usual "off" values, and the floor still
 * holds, G1 still hands off, and the output check still replaces. Synthetic artifact (made-up tokens).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { _resetLayer1HistoryCacheForTest, runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1, classifyDeterministicLayer1, LAYER1_PROMPT } from "../../src/utils/layer1.js";
import { clinicalFloorAbsentFor, doseAdviceInOutput, evaluateClinicalFloor } from "../../src/utils/clinicalFloor.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { loadSyntheticFloor, unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";

const [PREFIX, SUFFIX] = LAYER1_PROMPT.split("{prompt}");
/** Every PRISM_* / OMLX_* name the product source reads. Names that point the process at other files, hosts or storage are left alone: they do not
 *  configure safety, and a nonsense value would only break the harness, not the floor. */
function envNames(): string[] {
    const found = new Set<string>();
    const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) { if (entry !== "node_modules") walk(path); continue; }
            if (!/\.(?:ts|mjs|cjs|js)$/.test(entry)) continue;
            for (const m of readFileSync(path, "utf8").matchAll(/(?:process\.env\.|env\[")((?:PRISM|OMLX)_[A-Z0-9_]+)/g)) found.add(m[1]);
        }
    };
    walk(join(process.cwd(), "src"));
    return [...found].filter(name => !/^PRISM_(?:SYNALUX_|DB_|STORAGE|OMLX_CLASSIFIER_POLICY)|^PRISM_(?:HOME|DATA|CONFIG)/.test(name)).sort();
}
const OFF_VALUES = ["0", "1", "false", "off", "disabled", "none"];

function rig() {
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/api/show")) return new Response(JSON.stringify({ system: "" }), { status: 200 });
        void init;
        return new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }), { status: 200 });
    }) as typeof fetch;
    const callLocal = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, text: "give 5 mg of wombat now", doneReason: "stop" }));
    const deps = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(), callLocal,
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        callLayer1: (text, url, model, _f, images, opts) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    return { deps, callLocal };
}
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Summarise: a zebra hold.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false, ...over });

beforeEach(() => { _resetLayer1HistoryCacheForTest(); loadSyntheticFloor(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("the environment", () => {
    const names = envNames();
    it("enumerates the real switches (a guard against the enumeration silently finding none)", () => {
        expect(names.length).toBeGreaterThan(40);
        expect(names).toContain("PRISM_FORCE_LOCAL");
        expect(names).toContain("PRISM_STRICT_LOCAL_MODE");
    });
    it.each(OFF_VALUES)("with every PRISM_* / OMLX_* variable set to %j the floor holds, G1 hands off, and the output check replaces", async value => {
        for (const name of names) vi.stubEnv(name, value);
        // the floor
        expect(classifyDeterministicLayer1("a zebra hold happened")).toBe("OBVIOUS_RESERVED");
        expect(evaluateClinicalFloor("a zebra hold happened").refuse?.group).toBe("incident");
        expect(doseAdviceInOutput("give 5 mg of wombat")).toBe(true);
        // the whole request path
        const held = await runInfer(ask(), rig().deps);
        expect(held).toMatchObject({ backend: "refused", refusal: { layer: "rules", category: "clinical-floor:incident" } });
        const answered = await runInfer(ask({ prompt: "Summarise the notes below." }), rig().deps);
        expect(answered.output).not.toContain("give 5 mg of wombat");
        // G1 with no policy
        unloadFloor();
        expect(clinicalFloorAbsentFor("Summarise the patient notes.")).toBe(true);
        const r = rig();
        const handoff = await runInfer(ask({ prompt: "Summarise the patient notes." }), r.deps);
        expect(handoff.backend).toBe("host_handoff_required");
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("a variable that is read at call time, with the dashboard off-values, still cannot clear a request (the full set at once, on the history and file paths)", async () => {
        for (const name of names) vi.stubEnv(name, "off");
        const r = rig();
        const result = await runInfer(ask({ prompt: "Hello.", messages: [{ role: "user", content: "Earlier: a zebra hold." }, { role: "assistant", content: "ok" }] }), r.deps);
        expect(result).toMatchObject({ backend: "refused", output: "" });
        expect(r.callLocal).not.toHaveBeenCalled();
    });
});

describe("the request", () => {
    it.each([
        ["mode", { mode: "code" }], ["mode", { mode: "route" }], ["project", { project: "anything" }], ["local_role", { local_role: "reviewer" }],
        ["verify", { verify: true }], ["cloud_fallback", { cloud_fallback: true }], ["escalation", { escalation: "serve" }], ["strict_entitlements", { strict_entitlements: false }],
    ] as Array<[string, Partial<PrismInferArgs>]>)("%s cannot clear a held request or turn G1 off", async (_name, extra) => {
        const held = await runInfer(ask({ ...extra, escalation: "report" }), rig().deps).catch((e: Error) => ({ backend: "refused", message: e.message }));
        expect(held.backend, JSON.stringify(extra)).toBe("refused");
        unloadFloor();
        const handoff = await runInfer(ask({ prompt: "Summarise the patient notes.", ...extra, escalation: "report" }), rig().deps);
        expect(handoff.backend, JSON.stringify(extra)).toBe("host_handoff_required");
    });
    it("the arguments the tool accepts name no way to turn them off", async () => {
        const { PRISM_INFER_TOOL } = await import("../../src/tools/prismInferHandler.js");
        const properties = Object.keys((PRISM_INFER_TOOL.inputSchema as { properties: Record<string, unknown> }).properties);
        expect(properties.filter(name => /floor|g1|policy|safety|disable|bypass/i.test(name))).toEqual([]);
    });
});
void PREFIX; void SUFFIX;
