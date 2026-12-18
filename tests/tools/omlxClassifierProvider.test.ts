/**
 * The provider-side parts of the classifier reasons: the residency read, the advertised list, reclaim's
 * report of a loading target, the owned job's first-token signal, authentication and quarantine flags,
 * and the tuning field for the load allowance.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmlxError, OMLX_ADMISSION_WINDOW_MS, createOmlxRuntime, createOmlxTarget, detectOmlx, guardedOmlxGenerate, inspectOmlxModelResidency,
    omlxAdvertises, omlxModelTarget, withInferenceResourceLease, type OmlxRequest } from "../../src/utils/omlxProvider.js";
import { ownedOmlxGenerate } from "../../src/utils/omlxOwned.js";
import { LOCAL_CODING_TUNING_BOUNDS, LOCAL_CODING_TUNING_DEFAULTS, LOCAL_CODING_TUNING_FIELDS, OMLX_MAX_CALL_MS, LocalCodingTuningError,
    classifierBudgetFits, parseLocalCodingTuning, resolveLocalCodingTuning } from "../../src/utils/localCodingTuning.js";
import { completes, endsWithoutTerminal, fakeControl, sse, terminal, type Script } from "./omlxControlFake.js";
import { syntheticScreen } from "../fixtures/thinPolicySynthetic.js";

const KEY = "test-key-1";
const URL_ = "http://127.0.0.1:8000/v1";
const MODEL = "synthetic-classifier";
const target = () => createOmlxTarget(URL_, MODEL, 65_536, KEY);
const entry = (fields: Record<string, unknown> = {}) => ({ id: MODEL, loaded: false, is_loading: false, pinned: false, ...fields });
const statusFetch = (models: unknown[], status = 200) => vi.fn(async (_url: unknown, _init?: unknown) => Response.json({ models }, { status })) as unknown as typeof fetch;
const REQUEST: OmlxRequest = { messages: [{ role: "user", content: "hi" }], maxTokens: syntheticScreen().classifier_output_tokens, temperature: 0, timeoutMs: 5_000, think: false };
const directory = () => mkdtempSync(join(tmpdir(), "prism-classifier-provider-"));
const markerOf = (state: string) => JSON.parse(readFileSync(join(state, createHash("sha256").update(URL_).digest("hex") + ".json"), "utf8"));
afterEach(() => { vi.restoreAllMocks(); });

describe("the residency read", () => {
    it.each([
        ["in memory", entry({ loaded: true }), "resident"], ["being loaded", entry({ is_loading: true }), "loading"],
        ["not loaded", entry(), "cold"], ["loaded and loading at once", entry({ loaded: true, is_loading: true }), "loading"],
    ])("reports a model that is %s as %s", async (_name, found, expected) => {
        const fetchImpl = statusFetch([entry({ id: "another-model", loaded: true }), found]);
        expect(await inspectOmlxModelResidency(target(), fetchImpl, Date.now() + 5_000)).toBe(expected);
        expect(fetchImpl).toHaveBeenCalledWith(URL_ + "/models/status", expect.objectContaining({ headers: { Authorization: `Bearer ${KEY}` }, redirect: "error" }));
    });
    it.each([
        ["a model the inventory does not list under that ID", statusFetch([entry({ id: "an-alias-target" })])],
        ["an entry without the fields a decision reads", statusFetch([{ id: MODEL, loaded: true }])],
        ["an inventory that is not a list", vi.fn(async () => Response.json({ models: "none" })) as unknown as typeof fetch],
        ["a server error", statusFetch([], 500)], ["a refused credential", statusFetch([], 401)],
        ["a transport failure", vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch],
    ])("is unknown for %s", async (_name, fetchImpl) => {
        expect(await inspectOmlxModelResidency(target(), fetchImpl, Date.now() + 5_000)).toBe("unknown");
    });
    it("is unknown, without a request, for a target that carries no credential or has no time left", async () => {
        const fetchImpl = statusFetch([entry({ loaded: true })]);
        expect(await inspectOmlxModelResidency({ ...target() }, fetchImpl, Date.now() + 5_000)).toBe("unknown");
        expect(await inspectOmlxModelResidency(target(), fetchImpl, Date.now() - 1)).toBe("unknown");
        expect(fetchImpl).not.toHaveBeenCalled();
    });
    it("is part of the runtime a caller builds, and reads through the global fetch", async () => {
        const spy = vi.spyOn(globalThis, "fetch").mockImplementation(statusFetch([entry({ loaded: true })]));
        const runtime = createOmlxRuntime({ listLoaded: async () => new Set(), unload: async () => {}, generate: async () => ({ ok: false, reason: "unused" }) }, "http://127.0.0.1:11434");
        expect(await runtime.residency!(target(), Date.now() + 5_000)).toBe("resident");
        expect(spy).toHaveBeenCalledOnce();
    });
});

describe("the advertised list", () => {
    it("is kept from detection, carried to a derived target, and absent for a hand-built one", async () => {
        const home = directory();
        mkdirSync(join(home, ".omlx"));
        writeFileSync(join(home, ".omlx/settings.json"), JSON.stringify({ server: { host: "127.0.0.1", port: 8000 }, auth: { api_key: KEY }, sampling: { max_context_window: 32768 } }));
        writeFileSync(join(home, ".omlx/model_settings.json"), JSON.stringify({ models: { "synthetic-worker": { max_context_window: 65536, is_default: true } } }));
        const fetchImpl = vi.fn(async () => Response.json({ data: [{ id: "synthetic-worker" }, { id: MODEL }] })) as unknown as typeof fetch;
        const detected = await detectOmlx("synthetic-worker", { home, env: {}, fetchImpl });
        expect(omlxAdvertises(detected, MODEL)).toBe(true);
        expect(omlxAdvertises(detected, "never-installed")).toBe(false);
        const derived = omlxModelTarget(detected, "never-installed");
        expect(omlxAdvertises(derived, MODEL)).toBe(true);
        expect(omlxAdvertises(derived, "never-installed")).toBe(false);
        expect(omlxAdvertises(target(), MODEL)).toBeUndefined();
        expect(fetchImpl).toHaveBeenCalledOnce();
    });
});

describe("reclaim and a target that is itself loading", () => {
    const run = async (options: { classifyTargetLoading?: boolean }) => {
        vi.spyOn(globalThis, "fetch").mockImplementation(statusFetch([entry({ is_loading: true })]));
        const generate = vi.fn(async () => ({ ok: true as const, text: "ok", doneReason: "stop" }));
        const runtime = createOmlxRuntime({ listLoaded: async () => new Set(), unload: async () => {}, generate }, "http://127.0.0.1:11434");
        const result = await withInferenceResourceLease(true, () => guardedOmlxGenerate(runtime, target(), REQUEST, () => 30 * 1024 ** 3, undefined, options));
        return { result, generate };
    };
    it("reports it as its own reason when the caller asks, and starts no generation", async () => {
        const { result, generate } = await run({ classifyTargetLoading: true });
        expect(result).toEqual({ ok: false, reason: "omlx_target_loading", generationStarted: false });
        expect(generate).not.toHaveBeenCalled();
    });
    it("keeps the generation path's reason when the caller does not ask", async () => {
        const { result } = await run({});
        expect(result).toEqual({ ok: false, reason: "omlx_memory_contention", generationStarted: false });
    });
});

describe("the owned job", () => {
    it("signals the first token once, at the first delta, and sends no provider setting of its own", async () => {
        const control = fakeControl({ script: completes("OBVIOUS_NOT_RESERVED") });
        const signals: number[] = [];
        const result = await ownedOmlxGenerate(target(), { ...REQUEST, admissionMs: 3_000, onFirstToken: () => signals.push(Date.now()) },
            new AbortController().signal, { fetchImpl: control.fetchImpl, stateDirectory: directory(), drainBudgetMs: 300 });
        expect(result).toMatchObject({ ok: true, text: "OBVIOUS_NOT_RESERVED" });
        expect(signals).toHaveLength(1);
        const execute = control.calls.find(call => call.path.endsWith("/execute"))!;
        expect((execute.body as { admission_timeout_ms: number }).admission_timeout_ms).toBe(3_000);
        for (const call of control.calls.filter(call => call.body !== undefined)) {
            expect(JSON.stringify(call.body)).not.toMatch(/onFirstToken|admissionMs|first_token/);
        }
    });
    it("does not signal a first token for a delta that arrives after the job was stopped", async () => {
        // The stop (the read's own timeout or deadline) comes first; the provider's buffered delta comes after it. Counting it would
        // call a classifier that never answered in time "loaded", and its refusal a read timeout instead of a cold-load timeout.
        const lateDelta: Script = async function* (ids, control) {
            yield sse("claimed", { state: "claimed" });
            await control.cancelled;
            yield sse("delta", { text: "OB", prompt_tokens: 5, completion_tokens: 1 });
            yield sse("terminal", terminal(ids, "cancelled", { evidence: ["waiting_cleaned", "stream_synchronized"], cancel_requested: true }));
        };
        const control = fakeControl({ script: lateDelta });
        const stop = new AbortController();
        const signals: number[] = [];
        const pending = ownedOmlxGenerate(target(), { ...REQUEST, timeoutMs: 60_000, onFirstToken: () => signals.push(Date.now()) },
            stop.signal, { fetchImpl: control.fetchImpl, stateDirectory: directory(), drainBudgetMs: 300 });
        await vi.waitFor(() => expect(control.calls.some(call => call.path.endsWith("/execute"))).toBe(true));
        stop.abort();
        await pending.catch(() => undefined);
        expect(signals).toHaveLength(0);
    });
    it("gives an execute the standard admission window unless the request asks for another", async () => {
        const control = fakeControl({ script: completes("ok") });
        await ownedOmlxGenerate(target(), { ...REQUEST, timeoutMs: 600_000 }, new AbortController().signal, { fetchImpl: control.fetchImpl, stateDirectory: directory(), drainBudgetMs: 300 });
        const execute = control.calls.find(call => call.path.endsWith("/execute"))!;
        expect((execute.body as { admission_timeout_ms: number }).admission_timeout_ms).toBe(OMLX_ADMISSION_WINDOW_MS);
    });
    it.each([401, 403])("names a registration answered %i as an authentication failure, and leaves the marker cleared", async code => {
        const state = directory();
        const control = fakeControl({ register: code });
        expect(await ownedOmlxGenerate(target(), REQUEST, new AbortController().signal, { fetchImpl: control.fetchImpl, stateDirectory: state, drainBudgetMs: 300 }))
            .toEqual({ ok: false, reason: "omlx_auth_failed" });
        expect(markerOf(state).active).toBe(false);
    });
    it("keeps another registration status as it was", async () => {
        const control = fakeControl({ register: 500 });
        expect(await ownedOmlxGenerate(target(), REQUEST, new AbortController().signal, { fetchImpl: control.fetchImpl, stateDirectory: directory(), drainBudgetMs: 300 }))
            .toEqual({ ok: false, reason: "omlx_control_error" });
    });
    it("names an execute refused with 401 as an authentication failure once the stop is proved", async () => {
        const state = directory();
        const control = fakeControl({ execute: () => ({ status: 401 }), status: ids => ({ status: 200, body: terminal(ids, "not_started", { evidence: ["waiting_cleaned"] }) }) });
        expect(await ownedOmlxGenerate(target(), REQUEST, new AbortController().signal, { fetchImpl: control.fetchImpl, stateDirectory: state, drainBudgetMs: 300 }))
            .toEqual({ ok: false, reason: "omlx_auth_failed" });
    });
    it("marks a refusal for lack of time, before any job exists, so it is not taken for a timeout of a read", async () => {
        const control = fakeControl();
        expect(await ownedOmlxGenerate(target(), { ...REQUEST, timeoutMs: 0 }, new AbortController().signal, { fetchImpl: control.fetchImpl, stateDirectory: directory() }))
            .toEqual({ ok: false, reason: "timeout", budgetExhausted: true });
        expect(control.calls).toHaveLength(0);
    });
    it("marks a busy provider whose earlier stop was never proved, and not one that is merely busy", async () => {
        const state = directory();
        const stuck = fakeControl({ script: endsWithoutTerminal, status: () => ({ status: 404 }), cancel: () => ({ status: 409 }) });
        expect(await ownedOmlxGenerate(target(), REQUEST, new AbortController().signal, { fetchImpl: stuck.fetchImpl, stateDirectory: state, drainBudgetMs: 300 }))
            .toEqual({ ok: false, reason: "omlx_stop_unproved" });
        expect(await ownedOmlxGenerate(target(), REQUEST, new AbortController().signal, { fetchImpl: stuck.fetchImpl, stateDirectory: state, drainBudgetMs: 300 }))
            .toEqual({ ok: false, reason: "omlx_provider_busy", quarantined: true });
    });
});

describe("the tuning field for the load allowance", () => {
    it("is a tuning field with a default of two minutes, a floor of none and the one bound that keeps a read within a call", () => {
        expect(LOCAL_CODING_TUNING_FIELDS).toContain("classifierLoadTimeoutMs");
        expect(LOCAL_CODING_TUNING_DEFAULTS.classifierLoadTimeoutMs).toBe(120_000);
        expect(LOCAL_CODING_TUNING_BOUNDS.classifierLoadTimeoutMs).toEqual({ min: 0, max: 600_000 });
        expect(parseLocalCodingTuning({ classifierLoadTimeoutMs: 0 })).toEqual({ classifierLoadTimeoutMs: 0 });
        expect(() => parseLocalCodingTuning({ classifierLoadTimeoutMs: 600_001 })).toThrow(LocalCodingTuningError);
        expect(() => parseLocalCodingTuning({ classifierLoadTimeoutMs: -1 })).toThrow(LocalCodingTuningError);
    });
    it("can never be set so that the allowance and the read timeout exceed the call limit", () => {
        expect(LOCAL_CODING_TUNING_BOUNDS.classifierLoadTimeoutMs.max + LOCAL_CODING_TUNING_BOUNDS.classifierReadTimeoutMs.max).toBeLessThanOrEqual(OMLX_MAX_CALL_MS);
        expect(classifierBudgetFits({ classifierLoadTimeoutMs: 600_000, classifierReadTimeoutMs: 300_000 })).toBe(true);
        expect(classifierBudgetFits({ classifierLoadTimeoutMs: 600_001, classifierReadTimeoutMs: 300_000 })).toBe(false);
        expect(() => resolveLocalCodingTuning({ classifierLoadTimeoutMs: 600_001, classifierReadTimeoutMs: 300_000 })).toThrow(LocalCodingTuningError);
        expect(resolveLocalCodingTuning({ classifierLoadTimeoutMs: 600_000, classifierReadTimeoutMs: 300_000 }).classifierLoadTimeoutMs).toBe(600_000);
    });
});
