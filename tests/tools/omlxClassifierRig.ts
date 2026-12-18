/**
 * The harness of the safety-classifier reason tests. Every call runs through the real code:
 * runInfer -> callLayer1 -> the oMLX adapter -> guardedOmlxGenerate -> ownedOmlxGenerate / runOwnedJob,
 * the real reclaim and residency reads, and the real detectOmlx against a temporary home. Only fetch is
 * stubbed (one router for the oMLX control and inventory routes and the Ollama routes), and the device
 * lease and the owned-job state live in a temporary directory. No classifier is injected.
 */
import { vi } from "vitest";
import { createServer as createTcpServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOllamaLoaded, runInfer, strictLoaded, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { acquireOmlxLease, createOmlxRuntime, detectOmlx, type OmlxRuntime, type OmlxTarget } from "../../src/utils/omlxProvider.js";
import { ownedOmlxGenerate, recoverOwnedOmlx } from "../../src/utils/omlxOwned.js";
import { resolveLocalCodingTuning, type LocalCodingTuningField } from "../../src/utils/localCodingTuning.js";
import { completes, fakeControl, sse, terminal, type FakeOptions, type Script } from "./omlxControlFake.js";

export const WORKER = "synthetic-worker-build";
export const CLASSIFIER = OMLX_CLASSIFIER_CATALOGUE()[0].id;
export const KEY = "test-key-1";
export const OLLAMA = "http://127.0.0.1:11434";
export const GIB = 1024 ** 3;
export const OUTPUT = "def identity(value):\n    return value\n";
export const ENT: PrismEntitlements = { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
    features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true }, multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 } };

export const pool = (id: string, fields: Record<string, unknown> = {}) => ({ id, loaded: false, is_loading: false, pinned: false, ...fields });
/** The classifier is in memory / not in memory / being loaded, with the worker not in memory. */
export const classifierPool = (state: "resident" | "cold" | "loading") => () => [pool(WORKER),
    pool(CLASSIFIER, { loaded: state === "resident", is_loading: state === "loading" })];

export const ask = (overrides: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code",
    local_backend: "omlx", cloud_fallback: false, escalation: "report", verify: false, ...overrides });

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const verdict = (text = "OBVIOUS_NOT_RESERVED") => completes(text);

/** The classifier claims its job and then never answers until it is cancelled. */
export const claimsThenStalls: Script = async function* (ids, control) {
    yield sse("claimed", { state: "claimed" });
    await control.cancelled;
    yield sse("terminal", terminal(ids, "cancelled", { evidence: ["waiting_cleaned", "stream_synchronized"], cancel_requested: true }));
};
/** The job claims, stays silent for `ms`, and then answers with the verdict. */
export const answersAfter = (ms: number, text = "OBVIOUS_NOT_RESERVED"): Script => async function* (ids, control) {
    yield sse("claimed", { state: "claimed" });
    await Promise.race([wait(ms), control.cancelled]);
    for (const part of [text.slice(0, 2), text.slice(2)]) yield sse("delta", { text: part, prompt_tokens: 5, completion_tokens: 1 });
    yield sse("finished", { finish_reason: "stop", prompt_tokens: 5, completion_tokens: 2 });
    yield sse("terminal", terminal(ids, "completed", { evidence: ["finished_output", "absent_proved", "stream_synchronized"] }));
};
/** The job claims, and then no event and no terminal ever arrives, even after a cancel. */
export const stallsForever: Script = async function* () {
    yield sse("claimed", { state: "claimed" });
    await new Promise<never>(() => {});
};

export interface RigOptions extends Omit<FakeOptions, "script"> {
    classifier?: Script;
    worker?: Script;
    tuning?: Partial<Record<LocalCodingTuningField, number>>;
    freemem?: () => number;
    /** The Ollama models resident at each /api/ps read (default none). */
    ps?: () => string[];
    /** Called at every /api/ps read after the first; return a promise to hold that read until the request's own timeout aborts it (a hanging contention probe). */
    psGate?: () => Promise<void> | undefined;
    /** The target detection returns carries no credential. */
    noCredential?: boolean;
    /** The runtime has no recovery step at acquire (the optional hook is absent), so the job itself meets any stale marker. */
    noRecover?: boolean;
    /** Saved fallback models of the coder role: the call is then a saved-role request that may walk them. */
    fallbacks?: string[];
    /** The owned-job drain budget of the test hook (default 50 ms). */
    drain?: number;
}

export async function rig(options: RigOptions = {}) {
    const home = mkdtempSync(join(tmpdir(), "prism-classifier-home-"));
    const stateDirectory = mkdtempSync(join(tmpdir(), "prism-classifier-jobs-"));
    mkdirSync(join(home, ".omlx"));
    writeFileSync(join(home, ".omlx/settings.json"), JSON.stringify({ server: { host: "127.0.0.1", port: 8000 }, auth: { api_key: KEY }, sampling: { max_context_window: 32768 } }));
    writeFileSync(join(home, ".omlx/model_settings.json"), JSON.stringify({ models: { [WORKER]: { max_context_window: 65536, is_default: true } } }));
    const server = createTcpServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>(resolve => server.close(() => resolve()));

    const control = fakeControl({
        ...options,
        advertised: options.advertised ?? [WORKER, CLASSIFIER],
        pool: options.pool ?? classifierPool("cold"),
        script: (ids, handle) => (ids.model === CLASSIFIER ? options.classifier ?? verdict() : options.worker ?? completes(OUTPUT))(ids, handle),
    });
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    let psReads = 0;
    const routed = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        requests.push({ method: init?.method ?? "GET", path: url.pathname });
        if (url.port === "11434") {
            if (url.pathname === "/api/ps") { psReads++; if (psReads > 1) await Promise.race([options.psGate?.(), new Promise<never>((_resolve, reject) =>
                init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }))]); return Response.json({ models: (options.ps?.() ?? []).map(name => ({ name, model: name })) }); }
            if (url.pathname === "/api/tags") return Response.json({ models: [] });
            return new Response("{}", { status: 404 });
        }
        return control.fetchImpl(input, init);
    }) as typeof fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(routed);

    const detected: string[] = [];
    const generations: Array<{ model: string; timeoutMs: number; admissionMs?: number }> = [];
    const base = createOmlxRuntime({
        detect: async (model, detectOptions) => {
            detected.push(model ?? "");
            const target = await detectOmlx(model, { ...detectOptions, home, env: {}, fetchImpl: routed });
            // A target that lost its credential: copying drops the hidden binding.
            return options.noCredential ? ({ ...target } as OmlxTarget) : target;
        },
        listLoaded: () => strictLoaded(OLLAMA, routed),
        unload: async () => {},
        generate: (target, request, signal) => {
            generations.push({ model: target.model, timeoutMs: request.timeoutMs, ...(request.admissionMs === undefined ? {} : { admissionMs: request.admissionMs }) });
            return ownedOmlxGenerate(target, request, signal, { fetchImpl: routed, stateDirectory, drainBudgetMs: options.drain ?? 50, cancelReadMs: 50 });
        },
        ...(options.noRecover || options.noCredential ? {} : { recover: (target: OmlxTarget) => recoverOwnedOmlx(target, { fetchImpl: routed, stateDirectory }) }),
    }, OLLAMA);
    let residencyReads = 0;
    const omlx: OmlxRuntime = { ...base, residency: (target, deadlineMs) => { residencyReads++; return base.residency!(target, deadlineMs); }, acquire: (_port, acquireOptions) => acquireOmlxLease(port, { ...acquireOptions, stateDirectory }) };

    const saved = { saved: "omlx" as const, effective: "omlx" as const, configured: true, envOverride: null, models: { omlx: { coder: WORKER } } };
    const deps: InferDeps = {
        ...(options.fallbacks ? { codingPreference: async () => saved,
            localCodingFallbacks: async () => ({ fallbacks: { omlx: { coder: options.fallbacks! } }, raw: "stored", invalid: false }) } : {}),
        omlx, entitlements: ENT, freemem: options.freemem ?? (() => 30 * GIB),
        listTags: vi.fn(async () => new Set<string>()), listLoaded: fetchImpl => listOllamaLoaded(OLLAMA, fetchImpl ?? routed), ollamaUrl: OLLAMA,
        callLocal: vi.fn(async () => ({ ok: true as const, text: OUTPUT, doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: true, output: "cloud draft", backend: "synalux" })),
        probeNumCtx: async () => 32768, classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
        localCodingTuning: async () => ({ tuning: resolveLocalCodingTuning({ classifierReadTimeoutMs: 1_000, classifierLoadTimeoutMs: 0, ...options.tuning }), raw: "", invalid: false }),
    };

    const owned = (model?: string) => control.calls.filter(call => call.method === "PUT" && (model === undefined
        || (call.body as { request?: { model?: string } } | undefined)?.request?.model === model));
    const executes = (model?: string) => control.calls.filter(call => call.path.endsWith("/execute") && (model === undefined
        || (call.body as { request?: { model?: string } } | undefined)?.request?.model === model));
    const markers = () => readdirSync(stateDirectory).filter(name => name.endsWith(".json"))
        .map(name => JSON.parse(readFileSync(join(stateDirectory, name), "utf8")) as { active: boolean });
    const cleanup = () => { fetchSpy.mockRestore(); rmSync(home, { recursive: true, force: true }); rmSync(stateDirectory, { recursive: true, force: true }); };
    return { deps, omlx, control, detected, residencyReads: () => residencyReads, requests, generations, owned, executes, markers, stateDirectory, home, port, cleanup,
        run: (args: Partial<PrismInferArgs> = {}) => runInfer(ask(args), deps) };
}
export type Rig = Awaited<ReturnType<typeof rig>>;
