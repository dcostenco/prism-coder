/** The oMLX safety classifier model: an environment override, or a saved choice. The choice is a model the
 * server has registered (the dashboard only offers those and refuses anything else); the installer catalogue is
 * only a download list and decides nothing here. Unset means every entry point refuses before any generation
 * request. A saved model the server no longer lists is reported as unavailable (the classifier read refuses with
 * omlx_classifier_not_advertised, the dashboard says so); it is never replaced by another one. */
import { compareAndSetSetting, getSetting } from "../storage/configStorage.js";
import { OMLX_CLASSIFIER_MODEL_KEY } from "./localCodingTuning.js";
import { isLocalCodingModelId } from "./localCodingSettings.js";
import { inApprovedExecution } from "./approvedExecutionScope.js";
import { omlxClassifierPolicyConfigured } from "./omlxClassifierPolicy.js";
import { inspectOmlxCodingModels } from "./omlxProvider.js";

export const OMLX_CLASSIFIER_NOT_CONFIGURED = "omlx_classifier_not_configured";
export const OMLX_CLASSIFIER_MODEL_INVALID = "omlx_classifier_model_invalid";
// Operator configuration stays fixed until the host reloads, like its policy.
const environmentOverride = process.env.PRISM_OMLX_CLASSIFIER_MODEL;
const ABSENT = "\u0000classifier-absent";

/** A model as the server lists it (the same observation the role and fallback selectors use). */
export interface RegisteredOmlxModel { id: string; weightBytes?: number; contextTokens?: number }

export interface OmlxClassifierOverride { set: boolean; model?: string; valid: boolean }
export function omlxClassifierEnvironmentOverride(): OmlxClassifierOverride {
    if (environmentOverride === undefined) return { set: false, valid: true };
    return isLocalCodingModelId(environmentOverride) ? { set: true, model: environmentOverride, valid: true } : { set: true, valid: false };
}
/** Whether the dashboard may change the saved classifier, and why not. */
export function omlxClassifierChange(): { allowed: true } | { allowed: false; reason: "environment" | "policy" } {
    if (environmentOverride !== undefined) return { allowed: false, reason: "environment" };
    if (omlxClassifierPolicyConfigured()) return { allowed: false, reason: "policy" };
    return { allowed: true };
}

/** The saved value, or null when the key was never written. */
export async function readSavedOmlxClassifier(): Promise<string | null> {
    const raw = await getSetting(OMLX_CLASSIFIER_MODEL_KEY, ABSENT, { fresh: true });
    return raw === ABSENT ? null : raw;
}

/** The automatic choice, from the registered models only: the model with the smallest known size among those the
 * server lists with a known size and context window (a safety read is short and runs on every request, so the
 * cheapest registered model), the lower model ID first on a tie. No model ID appears in this rule. */
export function chooseRegisteredOmlxClassifier(models: readonly RegisteredOmlxModel[]): string | null {
    const known = models.filter(model => isLocalCodingModelId(model.id) && Number.isSafeInteger(model.weightBytes) && model.weightBytes! > 0
        && Number.isSafeInteger(model.contextTokens) && model.contextTokens! > 0);
    known.sort((a, b) => a.weightBytes! - b.weightBytes! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return known[0]?.id ?? null;
}

/** Writes a registered model once, where none has been chosen: the key is absent and the server lists a model with
 * a known size and context (see chooseRegisteredOmlxClassifier). The list is read from the server, bounded and
 * read-only; an unreachable server chooses nothing. Compare-and-set: a chosen value is never overwritten. Never
 * persists an environment override and never runs inside an approved execution. Returns the saved value. */
export async function migrateOmlxClassifierSetting(options: { registered?: () => Promise<readonly RegisteredOmlxModel[]> } = {}): Promise<string | null> {
    const saved = await readSavedOmlxClassifier();
    if (saved !== null) return saved;
    if (environmentOverride !== undefined || inApprovedExecution()) return null;
    let models: readonly RegisteredOmlxModel[];
    try { models = await (options.registered ?? (() => inspectOmlxCodingModels()))(); }
    catch { return null; }
    const chosen = chooseRegisteredOmlxClassifier(models);
    if (chosen === null) return null;
    await compareAndSetSetting(OMLX_CLASSIFIER_MODEL_KEY, chosen, { [OMLX_CLASSIFIER_MODEL_KEY]: null });
    return readSavedOmlxClassifier();
}

/** The classifier model for one request (resolve once per request). The
 * environment override wins; an invalid one refuses and is never replaced by
 * the saved value. */
export async function resolveOmlxClassifierModel(options: { migrate?: boolean } = {}): Promise<string> {
    if (environmentOverride !== undefined) {
        if (!isLocalCodingModelId(environmentOverride)) throw new Error(OMLX_CLASSIFIER_MODEL_INVALID);
        return environmentOverride;
    }
    let saved = await readSavedOmlxClassifier();
    // A read-only caller (the dashboard page) passes migrate: false and never writes.
    if (saved === null && options.migrate !== false) saved = await migrateOmlxClassifierSetting();
    if (saved === null || !isLocalCodingModelId(saved)) throw new Error(OMLX_CLASSIFIER_NOT_CONFIGURED);
    return saved;
}
