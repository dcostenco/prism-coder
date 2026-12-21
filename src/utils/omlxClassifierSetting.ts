/** The oMLX safety classifier model: an environment override, or a saved choice. The choice is a model the
 * server has registered (the dashboard only offers those and refuses anything else); the installer catalogue is
 * only a download list and decides nothing here. Unset means every entry point refuses before any generation
 * request. A saved model the server no longer lists is reported as unavailable (the classifier read refuses with
 * omlx_classifier_not_advertised, the dashboard says so); it is never replaced by another one. */
import { compareAndSetSetting, getSetting } from "../storage/configStorage.js";
import { OMLX_CLASSIFIER_MODEL_KEY } from "./localCodingTuning.js";
import { LEGACY_LOCAL_CODING_SETTING_KEY, LOCAL_CODING_SETTING_KEY, isLocalCodingModelId, localCodingModelsDependency, localCodingSettingsFromDependency, omlxSourceBasePath,
    readLocalCodingSettings } from "./localCodingSettings.js";
import { inApprovedExecution } from "./approvedExecutionScope.js";
import { omlxClassifierPolicyConfigured } from "./omlxClassifierPolicy.js";
import { inspectOmlxCodingModels, type OmlxConnectionOptions } from "./omlxProvider.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "./omlxSetup.js";

export const OMLX_CLASSIFIER_NOT_CONFIGURED = "omlx_classifier_not_configured";
export const OMLX_CLASSIFIER_MODEL_INVALID = "omlx_classifier_model_invalid";
// Operator configuration stays fixed until the host reloads, like its policy.
const environmentOverride = process.env.PRISM_OMLX_CLASSIFIER_MODEL;
const ABSENT = "\u0000classifier-absent";

/** The models qualified to be the safety classifier, as data: the installer's classifier entries. Qualification is
 * never inferred (not from size, not from a name); a model outside this list can still be chosen by hand, and is then
 * flagged as unqualified wherever the choice is used. */
export const qualifiedOmlxClassifierIds = (): readonly string[] => OMLX_CLASSIFIER_CATALOGUE().map(model => model.id);
export const isQualifiedOmlxClassifier = (model: string | undefined): boolean => model !== undefined && qualifiedOmlxClassifierIds().includes(model);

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

/** The automatic choice. Fail closed: only a model that is BOTH registered on the server AND qualified as a safety
 * classifier in data (the installer's classifier entries) is ever chosen for the user. Size, name and position play no
 * part: a small or general model that nobody qualified must never become the safety gate by default. Several qualified
 * models: the lower model ID. None: nothing is chosen and oMLX requests are refused until one is chosen by hand. */
export function chooseRegisteredOmlxClassifier(models: readonly RegisteredOmlxModel[], qualified: readonly string[] = qualifiedOmlxClassifierIds()): string | null {
    const candidates = models.filter(model => isLocalCodingModelId(model.id) && qualified.includes(model.id)).map(model => model.id);
    candidates.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    return candidates[0] ?? null;
}

/** Writes a qualified, registered model once, where none has been chosen: the key is absent and the server lists a
 * model the installer's data qualifies as a classifier (see chooseRegisteredOmlxClassifier). The list is read from the server, bounded and
 * read-only; an unreachable server chooses nothing. Compare-and-set: a chosen value is never overwritten. Never
 * persists an environment override and never runs inside an approved execution. Returns the saved value. */
export async function migrateOmlxClassifierSetting(options: { registered?: RegisteredOmlxModels } = {}): Promise<string | null> {
    return (await chooseOmlxClassifierNow(options)).value;
}
/** The server's model list for one connection (the source the coding records named when the list was requested). */
export type RegisteredOmlxModels = (options: OmlxConnectionOptions) => Promise<readonly RegisteredOmlxModel[]>;
/** The same, and whether the server's model list could not be read at all (so the refusal can say to start the server). */
async function chooseOmlxClassifierNow(options: { registered?: RegisteredOmlxModels }): Promise<{ value: string | null; serverUnreachable: boolean }> {
    const saved = await readSavedOmlxClassifier();
    if (saved !== null) return { value: saved, serverUnreachable: false };
    if (environmentOverride !== undefined || inApprovedExecution()) return { value: null, serverUnreachable: false };
    // Discovery runs against the source the coding records name now; the write expects those records unchanged,
    // so a connection switch during discovery stores nothing and the next fill runs against the new source.
    const read = await Promise.all([LOCAL_CODING_SETTING_KEY, LEGACY_LOCAL_CODING_SETTING_KEY].map(key => getSetting(key, ABSENT, { fresh: true })));
    const dependency = localCodingModelsDependency(key => { const value = read[key === LOCAL_CODING_SETTING_KEY ? 0 : 1]; return value === ABSENT ? null : value; });
    let models: readonly RegisteredOmlxModel[];
    try {
        const connection = { basePath: omlxSourceBasePath(localCodingSettingsFromDependency(dependency).source) };
        models = await (options.registered ?? inspectOmlxCodingModels)(connection);
    } catch { return { value: null, serverUnreachable: true }; }
    const chosen = chooseRegisteredOmlxClassifier(models);
    if (chosen === null) return { value: null, serverUnreachable: false };
    await compareAndSetSetting(OMLX_CLASSIFIER_MODEL_KEY, chosen, { [OMLX_CLASSIFIER_MODEL_KEY]: null, ...dependency });
    return { value: await readSavedOmlxClassifier(), serverUnreachable: false };
}
/** Nothing is chosen and nothing can be: no safety model is saved, and none qualified is registered (or the server cannot be reached). */
export class OmlxClassifierNotConfiguredError extends Error {
    constructor(readonly serverUnreachable: boolean) { super(OMLX_CLASSIFIER_NOT_CONFIGURED); this.name = "OmlxClassifierNotConfiguredError"; }
}
/** Whether the oMLX server is the one Prism manages (its start is part of a request, so the choice has to wait for it). */
export async function omlxSourceIsManaged(): Promise<boolean> {
    try { return (await readLocalCodingSettings()).source === "managed"; } catch { return false; }
}

/** The classifier model for one request (resolve once per request). The
 * environment override wins; an invalid one refuses and is never replaced by
 * the saved value. */
export async function resolveOmlxClassifierModel(): Promise<string> {
    if (environmentOverride !== undefined) {
        if (!isLocalCodingModelId(environmentOverride)) throw new Error(OMLX_CLASSIFIER_MODEL_INVALID);
        return environmentOverride;
    }
    let saved = await readSavedOmlxClassifier();
    let serverUnreachable = false;
    if (saved === null) ({ value: saved, serverUnreachable } = await chooseOmlxClassifierNow({}));
    if (saved === null || !isLocalCodingModelId(saved)) throw new OmlxClassifierNotConfiguredError(serverUnreachable);
    return saved;
}
