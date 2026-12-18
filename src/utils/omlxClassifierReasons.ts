/** Why an oMLX safety-classifier read failed, as one closed set of public reasons.
 *
 * The provider reports a raw reason (for example "timeout" or "omlx_memory_pressure");
 * which public reason it becomes also depends on how far the read got. Every mapping
 * and every message an operator sees lives in this file. */

export const OMLX_CLASSIFIER_REASONS = ["omlx_classifier_budget_exhausted", "omlx_classifier_cold_load_timeout",
    "omlx_classifier_read_timeout", "omlx_classifier_admission_timeout", "omlx_classifier_loading",
    "omlx_classifier_not_admitted", "omlx_classifier_not_advertised", "omlx_classifier_auth",
    "omlx_classifier_quarantined", "omlx_classifier_transport", "omlx_classifier_invalid_answer",
    "omlx_classifier_policy_invalid", "omlx_classifier_engine_failed", "omlx_classifier_cancelled",
    "omlx_classifier_error"] as const;
export type OmlxClassifierReason = typeof OMLX_CLASSIFIER_REASONS[number];

/** The residual: no adapter observation, or a raw reason that has no row of its own. */
export const OMLX_CLASSIFIER_RESIDUAL: OmlxClassifierReason = "omlx_classifier_error";

/** What the read knew about the classifier model when it started. */
export type OmlxResidency = "resident" | "loading" | "cold" | "unknown";

/** What the next step says for each reason: fixed text, no request content. */
export const OMLX_CLASSIFIER_NEXT_STEPS: Readonly<Record<OmlxClassifierReason, string>> = Object.freeze({
    omlx_classifier_budget_exhausted: "The call did not have enough time left to start the safety model. Retry with a larger timeout_ms, or retry after the safety model is already loaded.",
    omlx_classifier_cold_load_timeout: "The safety model did not finish loading and answering in time. Retry the call; if it keeps happening, raise the safety model load allowance in the local coding tuning settings.",
    omlx_classifier_read_timeout: "The safety model was loaded and started answering but did not finish in time. Retry the call, or raise the safety model read timeout in the local coding tuning settings.",
    omlx_classifier_admission_timeout: "The call ran out of time while memory was being made available for the safety model. Retry when no other local model is busy.",
    omlx_classifier_loading: "The safety model is still loading in oMLX. Wait for the load to finish, then retry.",
    omlx_classifier_not_admitted: "oMLX did not admit the safety model: memory is low, or another model or job is using the server. Free memory or wait for the other work to finish, then retry.",
    omlx_classifier_not_advertised: "oMLX does not list the selected safety model. Install it, or choose another safety model in the local coding settings, then retry.",
    omlx_classifier_auth: "oMLX refused the credential Prism uses for its control routes. Check the oMLX API key, then retry.",
    omlx_classifier_quarantined: "A previous oMLX job could not be proven stopped, so oMLX is held out of use for every session until oMLX reports that job stopped. Do this task in the host thread and tell the user; oMLX is shared, so only the user restarts it.",
    omlx_classifier_transport: "Prism could not complete a request to oMLX. Check that oMLX is running and reachable, then retry.",
    omlx_classifier_invalid_answer: "The safety model gave an answer that could not be read as a verdict. Retry; if it keeps happening, check the safety model and any operator safety policy.",
    omlx_classifier_policy_invalid: "The operator safety policy is invalid. Correct the policy configuration, then retry.",
    omlx_classifier_engine_failed: "The oMLX engine failed while loading or running the safety model, for example for lack of memory. Check the oMLX log and free memory, then retry.",
    omlx_classifier_cancelled: "The call was cancelled before the safety model answered.",
    omlx_classifier_error: "The safety model could not give a verdict. Retry the call.",
});

export const isOmlxClassifierReason = (value: unknown): value is OmlxClassifierReason =>
    typeof value === "string" && (OMLX_CLASSIFIER_REASONS as readonly string[]).includes(value);

/** Raw provider reasons with one fixed public reason. "timeout" is not here: it depends on the phase. */
export const OMLX_CLASSIFIER_RAW_REASONS: Readonly<Record<string, OmlxClassifierReason>> = Object.freeze({
    // Memory, residency and admission refusals before or at the start of a job.
    omlx_memory_pressure: "omlx_classifier_not_admitted",
    omlx_memory_contention: "omlx_classifier_not_admitted",
    omlx_reclaim_victim_busy: "omlx_classifier_not_admitted",
    omlx_idle_model_busy: "omlx_classifier_not_admitted",
    omlx_idle_unload_unconfirmed: "omlx_classifier_not_admitted",
    omlx_idle_unload_failed: "omlx_classifier_not_admitted",
    omlx_not_admitted: "omlx_classifier_not_admitted",
    omlx_provider_busy: "omlx_classifier_not_admitted",
    // The classifier itself was loading when reclaim looked.
    omlx_target_loading: "omlx_classifier_loading",
    omlx_model_not_advertised: "omlx_classifier_not_advertised",
    omlx_auth_unavailable: "omlx_classifier_auth",
    omlx_auth_failed: "omlx_classifier_auth",
    omlx_stop_unproved: "omlx_classifier_quarantined",
    omlx_provider_quarantined: "omlx_classifier_quarantined",
    omlx_quarantine_state_unavailable: "omlx_classifier_quarantined",
    omlx_network: "omlx_classifier_transport",
    omlx_control_error: "omlx_classifier_transport",
    omlx_ollama_state_unavailable: "omlx_classifier_transport",
    omlx_settings_changed: "omlx_classifier_transport",
    omlx_failed: "omlx_classifier_engine_failed",
    omlx_classifier_response_invalid: "omlx_classifier_invalid_answer",
    think_only: "omlx_classifier_invalid_answer",
    empty_response: "omlx_classifier_invalid_answer",
    omlx_finish_reason_invalid: "omlx_classifier_invalid_answer",
    omlx_incomplete_response: "omlx_classifier_invalid_answer",
    omlx_task_deadline_exceeded: "omlx_classifier_budget_exhausted",
    omlx_classifier_policy_invalid: "omlx_classifier_policy_invalid",
});
/** Every omlx_inspection_* reason is a failed control-plane read. */
const INSPECTION_PREFIX = "omlx_inspection_";

/** What one failed read looked like. */
export interface OmlxClassifierFailureEvidence {
    /** The provider's raw reason for this read. */
    raw: string;
    /** The runtime's generate was invoked, and the provider did not prove that nothing started. */
    generationStarted: boolean;
    /** The first token arrived before the read's deadline. */
    firstToken: boolean;
    /** The classifier's residency when the read started. */
    residency: OmlxResidency;
    /** The job settled with a busy answer and an unproven earlier stop. */
    quarantined?: boolean;
    /** The owned job refused to start because the call's time was already spent. */
    budgetExhausted?: boolean;
    /** The caller's signal was aborted. */
    cancelled: boolean;
    /** Time from the start of the read to its failure. */
    elapsedMs: number;
    /** The owned execute admission window of this read. */
    admissionWindowMs: number;
}

/** Map one failed read to its public reason. The first matching rule decides. */
export function classifyOmlxClassifierFailure(evidence: OmlxClassifierFailureEvidence): OmlxClassifierReason {
    const { raw } = evidence;
    if (evidence.cancelled) return "omlx_classifier_cancelled";
    if (evidence.budgetExhausted) return "omlx_classifier_budget_exhausted";
    if (raw === "omlx_provider_busy" && evidence.quarantined) return "omlx_classifier_quarantined";
    if (raw === "timeout") {
        if (!evidence.generationStarted) return "omlx_classifier_admission_timeout";
        // A first token proves the load and the prompt were done; so does a model that was already resident.
        return evidence.firstToken || evidence.residency === "resident"
            ? "omlx_classifier_read_timeout" : "omlx_classifier_cold_load_timeout";
    }
    // A terminal that never started the job, after the whole admission window with the model not in
    // memory, was a load that did not finish in time rather than a refusal to admit.
    if (raw === "omlx_not_admitted" && evidence.residency !== "resident" && evidence.elapsedMs >= evidence.admissionWindowMs)
        return "omlx_classifier_cold_load_timeout";
    if (Object.hasOwn(OMLX_CLASSIFIER_RAW_REASONS, raw)) return OMLX_CLASSIFIER_RAW_REASONS[raw]!;
    if (raw.startsWith(INSPECTION_PREFIX)) return "omlx_classifier_transport";
    return OMLX_CLASSIFIER_RESIDUAL;
}

/** One recorded failure: the public reason and the raw one behind it. */
export interface OmlxClassifierFailure { reason: OmlxClassifierReason; raw: string }
/** Filled by the adapter; the caller reads the first failure of the call. */
export interface OmlxClassifierObservation { failure?: OmlxClassifierFailure }
