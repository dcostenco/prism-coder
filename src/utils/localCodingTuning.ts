/** The one place for local-coding tuning defaults, bounds and the setting keys
 * of the automatic role fallback. Pure: no storage import, so the provider can
 * use the reserve floor. Every consumer resolves a snapshot once per request
 * (see localCodingFallbacks.ts); nothing else carries these numbers. */
const GIB = 1024 ** 3;
/** Record of ordered fallback models per role (the v2 record is not touched). */
export const LOCAL_CODING_FALLBACKS_KEY = "local_coding_fallbacks_v1";
/** Record of tuning values. Every field is optional; missing means default. */
export const LOCAL_CODING_TUNING_KEY = "local_coding_tuning_v1";
/** Record of models that stay loaded after a request they served: `{"omlx": {"<model id>": {"keepLoaded": true}}}`.
 * A model with no entry is unloaded after every request it serves, in any role. */
export const LOCAL_CODING_KEEP_LOADED_KEY = "local_coding_keep_loaded_v1";
/** Whether a model with no entry stays loaded after a request it served. */
export const LOCAL_CODING_KEEP_LOADED_DEFAULT = false;
/** Hard cap on the models a stored keep-loaded record may keep loaded (its `true` entries). */
export const LOCAL_CODING_KEEP_LOADED_STORED_MAX = 64;
/** The most models one submitted record may name, ticked or not. */
export const LOCAL_CODING_KEEP_LOADED_INPUT_MAX = 1024;
/** The Layer 1 safety classifier on Ollama: one Ollama reports as installed. */
export const OLLAMA_CLASSIFIER_MODEL_KEY = "ollama_classifier_model_v1";
/** The oMLX safety classifier model: one the server has registered. */
export const OMLX_CLASSIFIER_MODEL_KEY = "omlx_classifier_model_v1";

/** Code-enforced floor of the memory reserve: the value this reserve always had. */
export const OMLX_RESERVE_FLOOR_BYTES = 2 * GIB;

export const LOCAL_CODING_TUNING_FIELDS = ["maxFallbacks", "primaryRetryWaitMs", "primaryRetryCount",
    "minRemainingBudgetMs", "classifierReadTimeoutMs", "classifierLoadTimeoutMs", "reserveBytes"] as const;
export type LocalCodingTuningField = typeof LOCAL_CODING_TUNING_FIELDS[number];
export type LocalCodingTuning = Readonly<Record<LocalCodingTuningField, number>>;

export const LOCAL_CODING_TUNING_DEFAULTS: LocalCodingTuning = Object.freeze({
    /** Fallback models tried per role, after the primary. */
    maxFallbacks: 3,
    /** Wait before the primary's one retry, and how many retries it gets. */
    primaryRetryWaitMs: 2_000,
    primaryRetryCount: 1,
    /** A fallback candidate is tried only with at least this much request budget left. */
    minRemainingBudgetMs: 30_000,
    /** Upper bound of one oMLX safety-classifier read. */
    classifierReadTimeoutMs: 90_000,
    /** Extra time one safety-model read may take while the model is not yet resident (oMLX only). 0 means none. */
    classifierLoadTimeoutMs: 120_000,
    /** Free memory required before generation (never below the floor). */
    reserveBytes: OMLX_RESERVE_FLOOR_BYTES,
});
export const LOCAL_CODING_TUNING_BOUNDS: Readonly<Record<LocalCodingTuningField, { min: number; max: number }>> = Object.freeze({
    maxFallbacks: { min: 0, max: 8 },
    primaryRetryWaitMs: { min: 0, max: 30_000 },
    primaryRetryCount: { min: 0, max: 3 },
    minRemainingBudgetMs: { min: 0, max: 600_000 },
    classifierReadTimeoutMs: { min: 1_000, max: 300_000 },
    classifierLoadTimeoutMs: { min: 0, max: 600_000 },
    reserveBytes: { min: OMLX_RESERVE_FLOOR_BYTES, max: 64 * GIB },
});
/** Spacing and limit of the wait-and-retry on a busy answer from the server's idle-unload route. Reclaim (before a
 * model loads) and the unload after a request share these: completion can precede the server's own cleanup. */
export const OMLX_BUSY_RETRY_POLL_MS = 100;
export const OMLX_BUSY_RETRY_WINDOW_MS = 1500;
/** The longest time one oMLX call may be given (the limit of a request's `timeout_ms`). */
export const OMLX_MAX_CALL_MS = 900_000;
/** One read may take the load allowance plus the read timeout, and that sum must fit the call limit. */
export const classifierBudgetFits = (tuning: Pick<LocalCodingTuning, "classifierLoadTimeoutMs" | "classifierReadTimeoutMs">): boolean =>
    tuning.classifierLoadTimeoutMs + tuning.classifierReadTimeoutMs <= OMLX_MAX_CALL_MS;
/** Hard cap on a stored list, independent of the tuning value in force. */
export const LOCAL_CODING_FALLBACKS_STORED_MAX = LOCAL_CODING_TUNING_BOUNDS.maxFallbacks.max;

export class LocalCodingTuningError extends Error {
    constructor() { super("local_coding_tuning_invalid"); this.name = "LocalCodingTuningError"; }
}
function plain(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new LocalCodingTuningError();
    return value as Record<string, unknown>;
}
/** Strict parse of a stored or submitted tuning record. Unknown keys and
 * out-of-bound or non-integer values are refused. */
export function parseLocalCodingTuning(value: unknown): Partial<Record<LocalCodingTuningField, number>> {
    const input = plain(value), result: Partial<Record<LocalCodingTuningField, number>> = {};
    for (const key of Object.keys(input)) {
        if (!(LOCAL_CODING_TUNING_FIELDS as readonly string[]).includes(key)) throw new LocalCodingTuningError();
        const field = key as LocalCodingTuningField, bounds = LOCAL_CODING_TUNING_BOUNDS[field], raw = input[key];
        if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < bounds.min || raw > bounds.max) throw new LocalCodingTuningError();
        result[field] = raw;
    }
    return result;
}
export function resolveLocalCodingTuning(record: Partial<Record<LocalCodingTuningField, number>> = {}): LocalCodingTuning {
    const tuning = Object.freeze({ ...LOCAL_CODING_TUNING_DEFAULTS, ...record });
    if (!classifierBudgetFits(tuning)) throw new LocalCodingTuningError();
    return tuning;
}
/** The effective reserve: a setting can raise it, never lower it past the floor. */
export const effectiveReserveBytes = (reserveBytes: number | undefined): number =>
    Math.max(OMLX_RESERVE_FLOOR_BYTES, Number.isFinite(reserveBytes) ? reserveBytes! : 0);
