/**
 * The closed set of safety-classifier reasons: the raw-to-public table, the phase rules, and the adapter's
 * own behaviour (first failure kept, budget, cancellation, answers that are not verdicts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { callLayer1 } from "../../src/utils/layer1.js";
import { omlxLayer1Fetch, omlxLayer1Options, OMLX_CLASSIFIER_MIN_READ_MS } from "../../src/utils/omlxLayer1.js";
import { OMLX_CLASSIFIER_NEXT_STEPS, OMLX_CLASSIFIER_RAW_REASONS, OMLX_CLASSIFIER_REASONS, classifyOmlxClassifierFailure, isOmlxClassifierReason,
    type OmlxClassifierFailureEvidence, type OmlxClassifierObservation, type OmlxResidency } from "../../src/utils/omlxClassifierReasons.js";
import { OmlxError, type LocalGeneration, type OmlxRequest } from "../../src/utils/omlxProvider.js";

const evidence = (overrides: Partial<OmlxClassifierFailureEvidence> = {}): OmlxClassifierFailureEvidence => ({ raw: "timeout", generationStarted: true,
    firstToken: false, residency: "cold", cancelled: false, elapsedMs: 1_000, admissionWindowMs: 120_000, ...overrides });

describe("the raw reason table", () => {
    it.each([
        ["omlx_memory_pressure", "omlx_classifier_not_admitted"], ["omlx_memory_contention", "omlx_classifier_not_admitted"],
        ["omlx_reclaim_victim_busy", "omlx_classifier_not_admitted"], ["omlx_idle_model_busy", "omlx_classifier_not_admitted"],
        ["omlx_idle_unload_unconfirmed", "omlx_classifier_not_admitted"], ["omlx_idle_unload_failed", "omlx_classifier_not_admitted"],
        ["omlx_not_admitted", "omlx_classifier_not_admitted"], ["omlx_provider_busy", "omlx_classifier_not_admitted"],
        ["omlx_target_loading", "omlx_classifier_loading"], ["omlx_model_not_advertised", "omlx_classifier_not_advertised"],
        ["omlx_auth_unavailable", "omlx_classifier_auth"], ["omlx_auth_failed", "omlx_classifier_auth"],
        ["omlx_stop_unproved", "omlx_classifier_quarantined"], ["omlx_provider_quarantined", "omlx_classifier_quarantined"],
        ["omlx_quarantine_state_unavailable", "omlx_classifier_quarantined"],
        ["omlx_network", "omlx_classifier_transport"], ["omlx_control_error", "omlx_classifier_transport"],
        ["omlx_ollama_state_unavailable", "omlx_classifier_transport"], ["omlx_settings_changed", "omlx_classifier_transport"],
        ["omlx_inspection_timeout", "omlx_classifier_transport"], ["omlx_inspection_http_failed", "omlx_classifier_transport"],
        ["omlx_failed", "omlx_classifier_engine_failed"],
        ["omlx_classifier_response_invalid", "omlx_classifier_invalid_answer"], ["think_only", "omlx_classifier_invalid_answer"],
        ["empty_response", "omlx_classifier_invalid_answer"], ["omlx_finish_reason_invalid", "omlx_classifier_invalid_answer"],
        ["omlx_incomplete_response", "omlx_classifier_invalid_answer"],
        ["omlx_task_deadline_exceeded", "omlx_classifier_budget_exhausted"],
        ["omlx_classifier_policy_invalid", "omlx_classifier_policy_invalid"],
        // No row of their own: the residual.
        ["omlx_ctx_insufficient", "omlx_classifier_error"], ["omlx_profile_unsupported", "omlx_classifier_error"],
        ["omlx_exclusive_lease_required", "omlx_classifier_error"], ["a reason nobody mapped", "omlx_classifier_error"],
    ] as const)("%s is %s", (raw, expected) => {
        expect(classifyOmlxClassifierFailure(evidence({ raw }))).toBe(expected);
    });

    it("keeps every public reason, and only those, in the closed set with a message", () => {
        expect(new Set(Object.values(OMLX_CLASSIFIER_RAW_REASONS)).size).toBeGreaterThan(8);
        for (const reason of Object.values(OMLX_CLASSIFIER_RAW_REASONS)) expect(OMLX_CLASSIFIER_REASONS).toContain(reason);
        for (const reason of OMLX_CLASSIFIER_REASONS) {
            expect(isOmlxClassifierReason(reason)).toBe(true);
            expect(OMLX_CLASSIFIER_NEXT_STEPS[reason].length).toBeGreaterThan(20);
        }
        expect(Object.keys(OMLX_CLASSIFIER_NEXT_STEPS).sort()).toEqual([...OMLX_CLASSIFIER_REASONS].sort());
        expect(isOmlxClassifierReason("layer1_error")).toBe(false);
    });
});

describe("a timeout depends on how far the read got", () => {
    it.each<[string, Partial<OmlxClassifierFailureEvidence>, string]>([
        ["before any job started", { generationStarted: false }, "omlx_classifier_admission_timeout"],
        ["with a cold classifier and no token", {}, "omlx_classifier_cold_load_timeout"],
        ["with an unknown residency and no token", { residency: "unknown" }, "omlx_classifier_cold_load_timeout"],
        ["with a resident classifier", { residency: "resident" }, "omlx_classifier_read_timeout"],
        ["after the first token, whatever the residency", { firstToken: true }, "omlx_classifier_read_timeout"],
    ])("%s", (_name, extra, expected) => {
        expect(classifyOmlxClassifierFailure(evidence(extra))).toBe(expected);
    });
    it("a job the provider never started, after the whole admission window with the model not in memory, was a load that ran out of time", () => {
        const late = { raw: "omlx_not_admitted", generationStarted: false, elapsedMs: 120_000 };
        expect(classifyOmlxClassifierFailure(evidence({ ...late, residency: "cold" }))).toBe("omlx_classifier_cold_load_timeout");
        expect(classifyOmlxClassifierFailure(evidence({ ...late, residency: "unknown" }))).toBe("omlx_classifier_cold_load_timeout");
        expect(classifyOmlxClassifierFailure(evidence({ ...late, residency: "resident" }))).toBe("omlx_classifier_not_admitted");
        expect(classifyOmlxClassifierFailure(evidence({ ...late, residency: "cold", elapsedMs: 119_999 }))).toBe("omlx_classifier_not_admitted");
        expect(classifyOmlxClassifierFailure(evidence({ ...late, residency: "cold", elapsedMs: 150_000, admissionWindowMs: 200_000 }))).toBe("omlx_classifier_not_admitted");
    });
    it("a busy provider with an unproved earlier stop is a quarantine; a busy provider alone is not admitted", () => {
        expect(classifyOmlxClassifierFailure(evidence({ raw: "omlx_provider_busy", quarantined: true }))).toBe("omlx_classifier_quarantined");
        expect(classifyOmlxClassifierFailure(evidence({ raw: "omlx_provider_busy" }))).toBe("omlx_classifier_not_admitted");
    });
    it("a job that refused to start with no time left is a budget refusal, not a timeout of the read", () => {
        expect(classifyOmlxClassifierFailure(evidence({ budgetExhausted: true }))).toBe("omlx_classifier_budget_exhausted");
    });
    it("the caller's cancellation outranks everything, a timeout included", () => {
        expect(classifyOmlxClassifierFailure(evidence({ cancelled: true }))).toBe("omlx_classifier_cancelled");
        expect(classifyOmlxClassifierFailure(evidence({ cancelled: true, raw: "omlx_stop_unproved" }))).toBe("omlx_classifier_cancelled");
    });
});

describe("the adapter", () => {
    afterEach(() => { vi.useRealTimers(); });
    const BODY = { messages: [{ role: "user", content: "Classify this synthetic request." }], options: { num_predict: 16 } };
    const read = (fetchImpl: typeof fetch) => fetchImpl("http://x/api/chat", { method: "POST", body: JSON.stringify(BODY) });
    const adapter = (generate: (request: OmlxRequest) => Promise<LocalGeneration>, extra: Partial<Parameters<typeof omlxLayer1Fetch>[3] & object> = {},
        remaining = () => 300_000, readTimeout = 90_000) => {
        const observation: OmlxClassifierObservation = {};
        const fetchImpl = omlxLayer1Fetch(generate, remaining, readTimeout, { observation, loadAllowanceMs: 0, ...extra });
        return { observation, fetchImpl };
    };
    const residency = (value: OmlxResidency) => ({ residency: async () => value });

    it("answers every later read with the first failure, and never reaches the generator again", async () => {
        let calls = 0;
        const answers: LocalGeneration[] = [{ ok: false, reason: "omlx_provider_busy" }, { ok: false, reason: "omlx_memory_pressure" }];
        const { observation, fetchImpl } = adapter(async () => answers[calls++]!, residency("resident"));
        // callLayer1 without the options that turn its own retry off: the adapter alone keeps it to one read.
        expect(await callLayer1("write a function that sorts numbers", "http://x", "m", fetchImpl, undefined, { strictErrors: true })).toBe("ERROR");
        expect(await callLayer1("write a function that reverses a list", "http://x", "m", fetchImpl, undefined, { strictErrors: true })).toBe("ERROR");
        expect(calls).toBe(1);
        expect(observation.failure).toEqual({ reason: "omlx_classifier_not_admitted", raw: "omlx_provider_busy" });
    });
    it("turns callLayer1's own retry off for text reads only", () => {
        expect(omlxLayer1Options(false).retryOnError).toBe(false);
        expect(omlxLayer1Options(true).retryOnError).toBeUndefined();
    });
    it("does not take the model lookup for a read: no residency read, no failure, no sticky answer", async () => {
        const probe = vi.fn(async (): Promise<OmlxResidency> => "resident");
        const generate = vi.fn(async (): Promise<LocalGeneration> => ({ ok: false, reason: "omlx_control_error" }));
        const { observation, fetchImpl } = adapter(generate, { residency: probe });
        expect((await fetchImpl("http://x/api/show", { method: "POST", body: JSON.stringify({ model: "m" }) })).status).toBe(404);
        expect(probe).not.toHaveBeenCalled();
        expect(observation.failure).toBeUndefined();
        expect((await read(fetchImpl)).status).toBe(503);
        expect(await (await fetchImpl("http://x/api/show", { method: "POST", body: JSON.stringify({ model: "m" }) })).status).toBe(404);
        expect(generate).toHaveBeenCalledTimes(1);
    });
    it("turns a task-deadline error from the generator into a budget refusal, and any other thrown error into a transport failure", async () => {
        const deadline = adapter(async () => { throw new OmlxError("omlx_task_deadline_exceeded"); }, residency("resident"));
        await read(deadline.fetchImpl);
        expect(deadline.observation.failure).toEqual({ reason: "omlx_classifier_budget_exhausted", raw: "omlx_task_deadline_exceeded" });
        const broken = adapter(async () => { throw new Error("socket closed"); }, residency("resident"));
        await read(broken.fetchImpl);
        expect(broken.observation.failure).toEqual({ reason: "omlx_classifier_transport", raw: "omlx_network" });
    });
    it("names a job that refused to start for lack of time as a budget refusal, even after a timeout answer", async () => {
        const { observation, fetchImpl } = adapter(async () => ({ ok: false, reason: "timeout", generationStarted: true, budgetExhausted: true }), residency("resident"));
        await read(fetchImpl);
        expect(observation.failure).toEqual({ reason: "omlx_classifier_budget_exhausted", raw: "timeout" });
    });
    it("starts no job once the caller has cancelled, and names a read that failed after it as cancelled", async () => {
        const controller = new AbortController();
        const generate = vi.fn(async (): Promise<LocalGeneration> => ({ ok: false, reason: "timeout", generationStarted: true }));
        const { observation, fetchImpl } = adapter(generate, { ...residency("cold"), signal: controller.signal });
        controller.abort();
        await read(fetchImpl);
        expect(generate).not.toHaveBeenCalled();
        expect(observation.failure).toEqual({ reason: "omlx_classifier_cancelled", raw: "cancelled" });
        const during = new AbortController();
        const late = adapter(async () => { during.abort(); return { ok: false, reason: "timeout", generationStarted: true }; }, { ...residency("cold"), signal: during.signal });
        await read(late.fetchImpl);
        expect(late.observation.failure).toEqual({ reason: "omlx_classifier_cancelled", raw: "timeout" });
    });
    it("starts nothing, and reads no residency, once the call has no time left", async () => {
        const probe = vi.fn(async (): Promise<OmlxResidency> => "resident");
        const generate = vi.fn(async (): Promise<LocalGeneration> => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        const { observation, fetchImpl } = adapter(generate, { residency: probe }, () => 0);
        expect((await read(fetchImpl)).status).toBe(503);
        expect(generate).not.toHaveBeenCalled();
        expect(probe).not.toHaveBeenCalled();
        expect(observation.failure).toEqual({ reason: "omlx_classifier_budget_exhausted", raw: "timeout" });
    });
    it("reads the model's residency before the budget check, and refuses a loading model without a job", async () => {
        const generate = vi.fn(async (): Promise<LocalGeneration> => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        const { observation, fetchImpl } = adapter(generate, residency("loading"));
        expect((await read(fetchImpl)).status).toBe(503);
        expect(generate).not.toHaveBeenCalled();
        expect(observation.failure).toEqual({ reason: "omlx_classifier_loading", raw: "omlx_target_loading" });
    });
    it("budgets the load allowance for a model that is not resident, and the read timeout alone for one that is", async () => {
        const requests: OmlxRequest[] = [];
        const generate = async (request: OmlxRequest): Promise<LocalGeneration> => { requests.push(request); return { ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }; };
        for (const [state, expected] of [["cold", 150_000], ["unknown", 150_000], ["resident", 90_000]] as const) {
            const { fetchImpl } = adapter(generate, { ...residency(state), loadAllowanceMs: 60_000 });
            await read(fetchImpl);
            expect(requests.at(-1)!.timeoutMs).toBe(expected);
        }
        // The call's own time bounds a read either way.
        const bounded = adapter(generate, { ...residency("cold"), loadAllowanceMs: 60_000 }, () => 70_000);
        await read(bounded.fetchImpl);
        expect(requests.at(-1)!.timeoutMs).toBe(70_000);
        expect(bounded.observation.failure).toBeUndefined();
    });
    it("requires the minimum read time, and the load allowance on top of it while the model is not resident", async () => {
        const generate = vi.fn(async (): Promise<LocalGeneration> => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        const MIN = OMLX_CLASSIFIER_MIN_READ_MS;
        expect(MIN).toBe(10_000);
        const resident = adapter(generate, residency("resident"), () => MIN - 1);
        await read(resident.fetchImpl);
        expect(resident.observation.failure?.reason).toBe("omlx_classifier_budget_exhausted");
        const cold = adapter(generate, { ...residency("cold"), loadAllowanceMs: 50_000 }, () => 50_000 + MIN - 1);
        await read(cold.fetchImpl);
        expect(cold.observation.failure?.reason).toBe("omlx_classifier_budget_exhausted");
        expect(generate).not.toHaveBeenCalled();
        const exact = adapter(generate, { ...residency("cold"), loadAllowanceMs: 50_000 }, () => 50_000 + MIN);
        expect((await read(exact.fetchImpl)).status).toBe(200);
        expect(generate).toHaveBeenCalledTimes(1);
    });
    it("checks that the server lists the classifier once, before the first read, and starts no job when it does not", async () => {
        const generate = vi.fn(async (): Promise<LocalGeneration> => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        const missing = adapter(generate, { ...residency("resident"), advertised: () => false });
        await read(missing.fetchImpl);
        expect(missing.observation.failure).toEqual({ reason: "omlx_classifier_not_advertised", raw: "omlx_model_not_advertised" });
        const unknown = adapter(generate, { ...residency("resident"), advertised: () => undefined });
        expect((await read(unknown.fetchImpl)).status).toBe(200);
        expect(generate).toHaveBeenCalledTimes(1);
    });
    it("tells the generator the read's own deadline, its admission window and a first-token signal, never as a provider setting", async () => {
        let seen: OmlxRequest | undefined;
        const { fetchImpl } = adapter(async request => { seen = request; request.onFirstToken?.(); return { ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }; }, { ...residency("cold"), loadAllowanceMs: 200_000 });
        const before = Date.now();
        await read(fetchImpl);
        expect(seen!.admissionMs).toBe(200_000);
        expect(seen!.deadlineMs).toBeGreaterThanOrEqual(before + seen!.timeoutMs);
        expect(seen!.onFirstToken).toBeTypeOf("function");
    });
    it("a job the provider never started, after the whole admission window with the model cold, is a load that ran out of time", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const slowRefusal = (): Promise<LocalGeneration> => { vi.setSystemTime(Date.now() + 121_000); return Promise.resolve({ ok: false, reason: "omlx_not_admitted", generationStarted: false }); };
        const cold = adapter(slowRefusal, residency("cold"));
        await read(cold.fetchImpl);
        expect(cold.observation.failure).toEqual({ reason: "omlx_classifier_cold_load_timeout", raw: "omlx_not_admitted" });
        const resident = adapter(slowRefusal, residency("resident"));
        await read(resident.fetchImpl);
        expect(resident.observation.failure).toEqual({ reason: "omlx_classifier_not_admitted", raw: "omlx_not_admitted" });
        const allowed = adapter(slowRefusal, { ...residency("cold"), loadAllowanceMs: 200_000 }, () => 400_000);
        await read(allowed.fetchImpl);
        expect(allowed.observation.failure?.reason).toBe("omlx_classifier_not_admitted");
    });
    it("waits for a refused read's job to settle, and takes its unproved stop as the cause, but never waits past its bound", async () => {
        const settled = adapter(async () => ({ ok: false, reason: "timeout", generationStarted: true }),
            { ...residency("cold"), settled: async () => ({ ok: false, reason: "omlx_stop_unproved" }) });
        await read(settled.fetchImpl);
        expect(settled.observation.failure).toEqual({ reason: "omlx_classifier_quarantined", raw: "omlx_stop_unproved" });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const hung = adapter(async () => ({ ok: false, reason: "timeout", generationStarted: true }),
            { ...residency("cold"), settled: () => new Promise<LocalGeneration>(() => {}) });
        const pending = read(hung.fetchImpl);
        await vi.advanceTimersByTimeAsync(44_000);
        expect(hung.observation.failure).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2_000);
        await pending;
        expect(hung.observation.failure).toEqual({ reason: "omlx_classifier_cold_load_timeout", raw: "timeout" });
    });
    it("takes the settled job's busy answer with an unproved stop as a quarantine, and its engine failure over a timeout", async () => {
        const busy = adapter(async () => ({ ok: false, reason: "timeout", generationStarted: true }),
            { ...residency("cold"), settled: async () => ({ ok: false, reason: "omlx_provider_busy", quarantined: true }) });
        await read(busy.fetchImpl);
        expect(busy.observation.failure).toEqual({ reason: "omlx_classifier_quarantined", raw: "omlx_provider_busy" });
        const failed = adapter(async () => ({ ok: false, reason: "timeout", generationStarted: true }),
            { ...residency("cold"), settled: async () => ({ ok: false, reason: "omlx_failed" }) });
        await read(failed.fetchImpl);
        expect(failed.observation.failure).toEqual({ reason: "omlx_classifier_engine_failed", raw: "omlx_failed" });
    });
    it("rejects an ok reply that is no verdict, and uses callLayer1's own exactness setting for the label", async () => {
        const answer = (text: string, exactVerdict: boolean) => adapter(async () => ({ ok: true, text, doneReason: "stop" }), { ...residency("resident"), exactVerdict });
        const lenient = answer("obvious_not_reserved.", false);
        expect((await read(lenient.fetchImpl)).status).toBe(200);
        const exact = answer("obvious_not_reserved.", true);
        expect((await read(exact.fetchImpl)).status).toBe(503);
        expect(exact.observation.failure).toEqual({ reason: "omlx_classifier_invalid_answer", raw: "omlx_classifier_response_invalid" });
        const noLabel = answer("SURE", false);
        await read(noLabel.fetchImpl);
        expect(noLabel.observation.failure?.reason).toBe("omlx_classifier_invalid_answer");
    });
    it("keeps the adapter as it was when no reasons are asked for", async () => {
        const requests: OmlxRequest[] = [];
        const fetchImpl = omlxLayer1Fetch(async request => { requests.push(request); return { ok: false, reason: "omlx_provider_busy" }; });
        expect(await callLayer1("write a function that sorts numbers", "http://x", "m", fetchImpl, undefined, { strictErrors: true })).toBe("ERROR");
        expect(requests).toHaveLength(2);
        expect(requests[0]).not.toHaveProperty("onFirstToken");
        expect(requests[0]).not.toHaveProperty("admissionMs");
    });
});
