/** The oMLX safety classifier model: an environment override, or a saved
 * choice limited to the installer's classifier catalogue. Unset or not in the
 * catalogue means every entry point refuses before any generation request. */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { compareAndSetSetting, getSetting } from "../storage/configStorage.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "./omlxSetup.js";
import { OMLX_CLASSIFIER_MODEL_KEY } from "./localCodingTuning.js";
import { isLocalCodingModelId } from "./localCodingSettings.js";
import { inApprovedExecution } from "./approvedExecutionScope.js";
import { omlxClassifierPolicyConfigured } from "./omlxClassifierPolicy.js";

export const OMLX_CLASSIFIER_NOT_CONFIGURED = "omlx_classifier_not_configured";
export const OMLX_CLASSIFIER_MODEL_INVALID = "omlx_classifier_model_invalid";
// Operator configuration stays fixed until the host reloads, like its policy.
const environmentOverride = process.env.PRISM_OMLX_CLASSIFIER_MODEL;
const ABSENT = "\u0000classifier-absent";

export function omlxClassifierCatalogueIds(): readonly string[] {
    return OMLX_CLASSIFIER_CATALOGUE.map(model => model.id);
}
export const isOmlxClassifierCatalogueId = (value: unknown): value is string =>
    typeof value === "string" && omlxClassifierCatalogueIds().includes(value);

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

/** Whether an oMLX server is configured on this machine and has the catalogue
 * classifier in its local model inventory. Local files and the environment only, no
 * daemon call: the existing server's settings or OMLX_API_KEY (which the client also
 * accepts), or the managed server's settings with an API key,
 * and the classifier in that server's profiles or one of its model folders. */
export async function configuredOmlxServerHasClassifier(classifier: string, home = homedir(), env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    const json = async (path: string): Promise<Record<string, any> | undefined> => {
        try {
            const value = JSON.parse(await readFile(path, "utf8"));
            return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
        } catch { return undefined; }
    };
    const isDirectory = async (path: string) => { try { return (await stat(path)).isDirectory(); } catch { return false; } };
    for (const [directory, managed] of [[join(home, ".omlx"), false], [join(home, ".prism-mcp", "omlx", "server"), true]] as const) {
        const settings = await json(join(directory, "settings.json"));
        // The client takes the existing server's key from OMLX_API_KEY too (a hand setup
        // that starts the server with --api-key never writes it to settings.json).
        const key = (!managed && env.OMLX_API_KEY?.trim()) || (typeof settings?.auth?.api_key === "string" && settings.auth.api_key.trim());
        if (!key) continue;
        const profiles = await json(join(directory, "model_settings.json"));
        if (profiles?.models && typeof profiles.models === "object" && Object.hasOwn(profiles.models, classifier)) return true;
        const folders = [join(directory, "models"), ...(Array.isArray(settings?.model?.model_dirs)
            ? settings.model.model_dirs.filter((entry: unknown): entry is string => typeof entry === "string" && isAbsolute(entry)) : [])];
        for (const folder of folders) if (await isDirectory(join(folder, classifier))) return true;
    }
    return false;
}

/** Writes the catalogue classifier once, where it was in effect and none has been
 * chosen: the key is absent, an oMLX server is configured on this machine, and that
 * server has the classifier in its local model inventory. Local files only. Compare-
 * and-set: a chosen value is never overwritten. Never persists an environment
 * override and never runs inside an approved execution. Returns the saved value. */
export async function migrateOmlxClassifierSetting(options: { home?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string | null> {
    const saved = await readSavedOmlxClassifier();
    if (saved !== null) return saved;
    if (environmentOverride !== undefined || inApprovedExecution()) return null;
    const catalogue = omlxClassifierCatalogueIds();
    if (!catalogue.length) return null;
    if (!await configuredOmlxServerHasClassifier(catalogue[0], options.home, options.env)) return null;
    await compareAndSetSetting(OMLX_CLASSIFIER_MODEL_KEY, catalogue[0], { [OMLX_CLASSIFIER_MODEL_KEY]: null });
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
    if (!isOmlxClassifierCatalogueId(saved)) throw new Error(OMLX_CLASSIFIER_NOT_CONFIGURED);
    return saved;
}
