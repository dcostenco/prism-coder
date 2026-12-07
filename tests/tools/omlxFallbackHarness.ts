/**
 * Shared harness of the role-fallback tests: a saved-role coder against a scripted
 * server, driven through runInfer with the real cross-process device lease on a test
 * port. Model IDs are synthetic; nothing here names a real model.
 */
import { vi } from "vitest";
import { createServer as createTcpServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { OmlxError, acquireOmlxLease, createOmlxTarget, type OmlxRequest, type OmlxRuntime, type OmlxTarget, type OmlxUnloadOutcome, type LocalGeneration } from "../../src/utils/omlxProvider.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { resolveLocalCodingTuning, type LocalCodingTuningField } from "../../src/utils/localCodingTuning.js";

export const PRIMARY = "synthetic-primary-build";
export const FALLBACK_ONE = "synthetic-fallback-one";
export const FALLBACK_TWO = "synthetic-fallback-two";
export const CLASSIFIER = OMLX_CLASSIFIER_CATALOGUE[0].id;
export const GIB = 1024 ** 3;
export const OUTPUT = "def identity(value):\n    return value\n";
export const ENT: PrismEntitlements = { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
    features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true }, multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 } };
export const ask = (overrides: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code",
    local_backend: "omlx", local_role: "coder", cloud_fallback: false, escalation: "report", verify: false, ...overrides });
export const targetOf = (model: string, contextTokens = 65_536): OmlxTarget => createOmlxTarget("http://127.0.0.1:8000/v1", model, contextTokens, "synthetic-provider-key");

async function freePort(): Promise<number> {
    const server = createTcpServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise<void>(resolve => server.close(() => resolve()));
    return port;
}
export type Step<T> = T | ((signal: AbortSignal) => T | Promise<T>);
export interface WalkOptions {
    advertised?: Record<string, number>;           // model -> context window; others are not advertised
    fallbacks?: string[];                          // saved fallback list of the coder role
    tuning?: Partial<Record<LocalCodingTuningField, number>>;
    verdict?: "OBVIOUS_NOT_RESERVED" | "OBVIOUS_RESERVED" | "ERROR";
    /** Read the tuning from settings storage (the defaults module) instead of injecting it. */
    storedTuning?: boolean;
    /** Give the runtime an idle-unload capability. It answers `{ unloaded: true }` unless `unload()` scripts otherwise. */
    unloadable?: boolean;
    /** Return the answer first and finish the unloads in the background (the production default). Otherwise a walk waits for them. */
    backgroundUnload?: boolean;
    /** Models whose keep-loaded setting is on; every other model is unloaded after a request it served. */
    keepLoaded?: string[];
}
/** One saved-role coder with a scripted server: reclaim and generation outcomes per model. */
export async function walk(options: WalkOptions = {}) {
    const port = await freePort(), stateDirectory = mkdtempSync(join(tmpdir(), "prism-fallback-walk-"));
    const advertised = options.advertised ?? { [PRIMARY]: 65_536, [FALLBACK_ONE]: 65_536, [FALLBACK_TWO]: 65_536 };
    const state = { free: 30 * GIB };
    const reclaimScript = new Map<string, Array<Step<"ok" | string>>>();
    const generateScript = new Map<string, Array<Step<LocalGeneration>>>();
    const requested: string[] = [];
    const events: string[] = [];
    const unloadScript = new Map<string, Array<Step<OmlxUnloadOutcome>>>();
    const omlx = {
        detect: vi.fn(async (model?: string) => {
            events.push("detect:" + model);
            if (!model || !Object.hasOwn(advertised, model)) throw new OmlxError("omlx_model_not_advertised");
            return targetOf(model, advertised[model]);
        }),
        acquire: vi.fn(async (_port?: number, acquireOptions?: object) => {
            events.push("acquire");
            const release = await acquireOmlxLease(port, { ...acquireOptions, stateDirectory });
            return async () => { events.push("release"); await release(); };
        }),
        recover: vi.fn(async () => { events.push("recover"); }),
        listLoaded: vi.fn(async () => new Set<string>()),
        unload: vi.fn(async () => {}),
        reclaim: vi.fn(async (target: OmlxTarget) => {
            events.push("reclaim:" + target.model);
            const step = reclaimScript.get(target.model)?.shift();
            const outcome = typeof step === "function" ? await step(new AbortController().signal) : step ?? "ok";
            if (outcome !== "ok") throw new OmlxError(outcome);
        }),
        ...(options.unloadable ? { unloadIdle: vi.fn(async (target: OmlxTarget): Promise<OmlxUnloadOutcome> => {
            events.push("unload:" + target.model);
            const step = unloadScript.get(target.model)?.shift();
            return typeof step === "function" ? step(new AbortController().signal) : step ?? { unloaded: true };
        }) } : {}),
        generate: vi.fn(async (target: OmlxTarget, _request: OmlxRequest, signal: AbortSignal): Promise<LocalGeneration> => {
            requested.push(target.model);
            events.push("generate:" + target.model);
            if (target.model === CLASSIFIER) return { ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" };
            const step = generateScript.get(target.model)?.shift();
            return typeof step === "function" ? step(signal) : step ?? { ok: true, text: OUTPUT, doneReason: "stop", promptTokens: 20, completionTokens: 9 };
        }),
    } as unknown as OmlxRuntime & { detect: ReturnType<typeof vi.fn>; acquire: ReturnType<typeof vi.fn>; recover: ReturnType<typeof vi.fn>;
        listLoaded: ReturnType<typeof vi.fn>; reclaim: ReturnType<typeof vi.fn>; generate: ReturnType<typeof vi.fn>; unloadIdle: ReturnType<typeof vi.fn> };
    const deps: InferDeps = {
        omlx, entitlements: ENT, ...(options.backgroundUnload ? {} : { awaitUnload: true }), freemem: () => state.free,
        listTags: vi.fn(async () => new Set<string>()), listLoaded: vi.fn(async () => new Set<string>()), ollamaUrl: "http://127.0.0.1:11434",
        callLayer1: vi.fn(async () => { events.push("classify"); return options.verdict ?? "OBVIOUS_NOT_RESERVED"; }) as unknown as InferDeps["callLayer1"],
        callLocal: vi.fn(async () => ({ ok: true as const, text: OUTPUT, doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: true, output: "cloud draft", backend: "synalux" })),
        probeNumCtx: async () => 32768, classifierInputPolicy: async () => null, secondReadPolicy: async () => null,
        codingPreference: async () => ({ saved: "omlx" as const, effective: "omlx" as const, configured: true, envOverride: null, models: { omlx: { coder: PRIMARY } } }),
        localCodingFallbacks: async () => ({ fallbacks: options.fallbacks ? { omlx: { coder: options.fallbacks } } : {}, raw: options.fallbacks ? "stored" : "", invalid: false }),
        localCodingKeepLoaded: async () => ({ keepLoaded: options.keepLoaded?.length ? { omlx: Object.fromEntries(options.keepLoaded.map(id => [id, { keepLoaded: true as const }])) } : {},
            raw: options.keepLoaded?.length ? "stored" : "", invalid: false }),
        ...(options.storedTuning ? {} : { localCodingTuning: async () => ({ tuning: resolveLocalCodingTuning({ primaryRetryWaitMs: 5, minRemainingBudgetMs: 0, ...options.tuning }), raw: "", invalid: false }) }),
    };
    return { deps, omlx, state, events, requested, reclaimScript, generateScript, stateDirectory, port,
        /** Scripted answers of the idle-unload route, per model (the runtime must be `unloadable`). */
        unload: (model: string, ...steps: Array<Step<OmlxUnloadOutcome>>) => { unloadScript.set(model, steps); },
        /** The models the runtime was asked to unload, in order. */
        unloaded: () => events.filter(event => event.startsWith("unload:")).map(event => event.slice("unload:".length)),
        script: (model: string, ...steps: Array<Step<LocalGeneration>>) => { generateScript.set(model, steps); },
        reclaim: (model: string, ...steps: Array<Step<"ok" | string>>) => { reclaimScript.set(model, steps); },
        /** Every model the provider was asked to generate for, classifier excluded. */
        generated: () => requested.filter(model => model !== CLASSIFIER),
        detected: () => omlx.detect.mock.calls.map(call => call[0] as string) };
}
export const refusal = (reason: string, started = false): LocalGeneration => ({ ok: false, reason, generationStarted: started });
