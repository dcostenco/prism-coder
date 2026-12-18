import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { getSetting, compareAndSetSetting } from "../storage/configStorage.js";
import { LOCAL_CODING_SETTING_KEY, LEGACY_LOCAL_CODING_SETTING_KEY, parseLocalCodingSettings, resolveLocalCodingModel, type OmlxSource } from "../utils/localCodingSettings.js";
import { LOCAL_IMAGE_SETTING_KEY, parseLocalImageSettings } from "../utils/localImageSettings.js";
import { inspectOmlx, inspectOmlxControl } from "../utils/omlxProvider.js";
import { EXECUTION_ROLES_KEY, parseExecutionAssignments, configuredHostProfiles } from "../utils/executionRoles.js";
import { LOCAL_CODING_FALLBACKS_KEY, LOCAL_CODING_KEEP_LOADED_KEY, LOCAL_CODING_TUNING_KEY, OLLAMA_CLASSIFIER_MODEL_KEY, OMLX_CLASSIFIER_MODEL_KEY, parseLocalCodingTuning, resolveLocalCodingTuning,
    type LocalCodingTuning } from "../utils/localCodingTuning.js";
import { KEEP_LOADED_BACKENDS, parseLocalCodingFallbacks, parseLocalCodingKeepLoaded, withoutPrimary, type KeepLoadedBackend, type LocalCodingFallbacks, type LocalCodingKeepLoaded } from "../utils/localCodingFallbacks.js";
import { omlxClassifierChange } from "../utils/omlxClassifierSetting.js";
import { LOCAL_CODING_ROLES, isLocalCodingModelId } from "../utils/localCodingSettings.js";
import type { LocalCodingModelObservation } from "../utils/ollamaCodingModels.js";

const ABSENT = "local_ai_setting_absent";
const MODEL_SAVE_CONFLICT = "Preferences changed. Use Reload saved choices, then review and retry.";
export interface LocalAiSaveRevision { previousRevision: string; revision: string; }
function localAiRevision(expected: Record<string, string | null>): string {
    return createHash("sha256").update(JSON.stringify(expected)).digest("hex");
}
export class LocalAiConflict extends Error {}
/** A refused value: the message is safe to show. Answered 400. */
export class LocalAiInputError extends Error {}
/** The classifier is fixed by the operator (environment or policy). Answered 409. */
export class LocalAiLocked extends Error {}
export async function localAiSnapshot() {
    const keys = [LOCAL_CODING_SETTING_KEY, LEGACY_LOCAL_CODING_SETTING_KEY, LOCAL_IMAGE_SETTING_KEY, EXECUTION_ROLES_KEY,
        LOCAL_CODING_FALLBACKS_KEY, LOCAL_CODING_TUNING_KEY, OMLX_CLASSIFIER_MODEL_KEY, LOCAL_CODING_KEEP_LOADED_KEY, OLLAMA_CLASSIFIER_MODEL_KEY];
    const raw = await Promise.all(keys.map(key => getSetting(key, ABSENT, { fresh: true })));
    const expected = Object.fromEntries(keys.map((key, index) => [key, raw[index] === ABSENT ? null : raw[index]]));
    const current = raw[0] !== ABSENT && raw[0] ? raw[0] : raw[1] !== ABSENT ? raw[1] : "";
    const settings = current ? parseLocalCodingSettings(JSON.parse(current)) : parseLocalCodingSettings({ backend: "auto", source: "existing" });
    const image = raw[2] !== ABSENT && raw[2] ? parseLocalImageSettings(JSON.parse(raw[2])) : {};
    const assignments = raw[3] !== ABSENT && raw[3] ? parseExecutionAssignments(JSON.parse(raw[3])) : {};
    // A corrupt stored value never blocks the page: the raw string stays in the
    // revision, the value reads as unset, and the next save repairs it.
    const stored = (index: number) => raw[index] === ABSENT ? "" : raw[index];
    let fallbacks: LocalCodingFallbacks = {}, fallbacksInvalid = false;
    try { if (stored(4)) fallbacks = parseLocalCodingFallbacks(JSON.parse(stored(4))); } catch { fallbacksInvalid = true; }
    let tuning: LocalCodingTuning = resolveLocalCodingTuning(), tuningInvalid = false;
    try { if (stored(5)) tuning = resolveLocalCodingTuning(parseLocalCodingTuning(JSON.parse(stored(5)))); } catch { tuningInvalid = true; }
    const classifier = raw[6] === ABSENT ? null : raw[6];
    let keepLoaded: LocalCodingKeepLoaded = {}, keepLoadedInvalid = false;
    try { if (stored(7)) keepLoaded = parseLocalCodingKeepLoaded(JSON.parse(stored(7))); } catch { keepLoadedInvalid = true; }
    const ollamaClassifier = raw[8] === ABSENT ? null : raw[8];
    return { settings, image, assignments, fallbacks, fallbacksInvalid, tuning, tuningInvalid, classifier, ollamaClassifier, keepLoaded, keepLoadedInvalid,
        expected, revision: localAiRevision(expected) };
}
/** Advance a known image-only snapshot, without borrowing another form's newer state. */
export async function saveLocalAiImages(value: unknown): Promise<LocalAiSaveRevision> {
    const image = JSON.stringify(parseLocalImageSettings(value)), snapshot = await localAiSnapshot();
    if (!await compareAndSetSetting(LOCAL_IMAGE_SETTING_KEY, image, snapshot.expected))
        throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    return { previousRevision: snapshot.revision,
        revision: localAiRevision({ ...snapshot.expected, [LOCAL_IMAGE_SETTING_KEY]: image }) };
}
export async function inspectLocalAiSource(source: OmlxSource) {
    const options = { basePath: source === "managed" ? join(homedir(), ".prism-mcp", "omlx", "server") : join(homedir(), ".omlx") };
    const [inspection, control] = await Promise.all([inspectOmlx(options), inspectOmlxControl(options)]);
    return { source, connected: true, control, models: inspection.advertised_models,
        adminUrl: new URL(inspection.url).origin + "/admin", version: inspection.status.version };
}
export async function activateLocalAiSource(source: OmlxSource, revision: string) {
    const snapshot = await localAiSnapshot();
    if (snapshot.revision !== revision || !await compareAndSetSetting(LOCAL_CODING_SETTING_KEY,
        JSON.stringify({ ...snapshot.settings, source }), snapshot.expected)) throw new LocalAiConflict("Preferences changed. Refresh the connection preview and retry.");
}
/** A model-form save must never undo another window's connection activation. */
export async function saveLocalAiModels(value: unknown, revision?: string) {
    const input = parseLocalCodingSettings(value), snapshot = await localAiSnapshot();
    if (!revision || revision !== snapshot.revision) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    if (!await compareAndSetSetting(LOCAL_CODING_SETTING_KEY, JSON.stringify({ ...input, source: snapshot.settings.source }), snapshot.expected)) {
        throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    }
}
/** Replace one record of the fallback/tuning/classifier family. The revision covers
 *  every stored key, so a stale page can never overwrite a newer choice. */
async function saveFamilyRecord(key: string, value: string, revision: unknown, snapshot?: Awaited<ReturnType<typeof localAiSnapshot>>) {
    snapshot ??= await localAiSnapshot();
    if (typeof revision !== "string" || revision !== snapshot.revision) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    if (!await compareAndSetSetting(key, value, snapshot.expected)) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
}
const inputError = (message: string) => new LocalAiInputError(message);
/** Ordered fallback models per role. Each must be a discovered oMLX model whose
 *  size and context the server reports (checked here, not in the page). */
export async function saveLocalAiFallbacks(value: unknown, revision: unknown, inventory: readonly LocalCodingModelObservation[]) {
    const snapshot = await localAiSnapshot();
    let parsed: LocalCodingFallbacks;
    try { parsed = parseLocalCodingFallbacks(value, { limit: snapshot.tuning.maxFallbacks }); }
    catch { throw inputError("Fallback models must be unique valid model IDs, within the configured limit."); }
    const known = new Map(inventory.map(model => [model.id, model]));
    const lists: Partial<Record<(typeof LOCAL_CODING_ROLES)[number], string[]>> = {};
    for (const role of LOCAL_CODING_ROLES) {
        const list = withoutPrimary(parsed.omlx?.[role], resolveLocalCodingModel(snapshot.settings, "omlx", role));
        for (const id of list) {
            const model = known.get(id);
            if (!model || !(model.weightBytes! > 0) || !(model.contextTokens! > 0))
                throw inputError("Choose fallback models that the server lists with a known size and context.");
        }
        if (list.length) lists[role] = list;
    }
    await saveFamilyRecord(LOCAL_CODING_FALLBACKS_KEY, JSON.stringify(Object.keys(lists).length ? { omlx: lists } : {}), revision, snapshot);
}
/** A tuning save names the values it changes and merges them onto the stored record:
 *  a partial body never resets the others. A stored record that cannot be read is replaced. */
export async function saveLocalAiTuning(value: unknown, revision: unknown) {
    let parsed;
    try { parsed = parseLocalCodingTuning(value); } catch { throw inputError("A tuning value is unknown, not a whole number or outside its bounds."); }
    const snapshot = await localAiSnapshot();
    let stored: Partial<Record<keyof LocalCodingTuning, number>> = {};
    try { const text = snapshot.expected[LOCAL_CODING_TUNING_KEY]; if (text) stored = parseLocalCodingTuning(JSON.parse(text)); } catch { stored = {}; }
    const merged = { ...stored, ...parsed };
    try { resolveLocalCodingTuning(merged); } catch { throw inputError("The safety model load allowance and read timeout together exceed the 15 minute call limit."); }
    await saveFamilyRecord(LOCAL_CODING_TUNING_KEY, JSON.stringify(merged), revision, snapshot);
}
/** Which models stay loaded after a request they served. A save names the models it changes and merges them onto the
 *  stored record: `true` keeps a model loaded, `false` returns it to the default (unloaded after each request).
 *  A stored record that cannot be read is replaced. */
export async function saveLocalAiKeepLoaded(value: unknown, revision: unknown, inventory: readonly LocalCodingModelObservation[],
    ollamaInventory: readonly { id: string }[] = []) {
    // Validation only: the parse drops `false`, and a save needs to know which models to release.
    try { parseLocalCodingKeepLoaded(value); } catch { throw inputError("Keep-loaded choices must name valid model IDs, each with a true or false keepLoaded."); }
    const snapshot = await localAiSnapshot();
    const merged: Record<string, Record<string, { keepLoaded: true }>> = {};
    const listed: Record<KeepLoadedBackend, readonly { id: string }[]> = { omlx: inventory, ollama: ollamaInventory };
    for (const backend of KEEP_LOADED_BACKENDS) {
        merged[backend] = { ...(snapshot.keepLoaded[backend] ?? {}) };
        for (const [id, entry] of Object.entries((value as Record<string, Record<string, { keepLoaded: boolean }> | undefined>)[backend] ?? {})) {
            // A model is chosen from those the server (or Ollama) lists; one already kept that is no longer listed can still be released.
            if (entry.keepLoaded && !merged[backend][id] && !listed[backend].some(model => model.id === id))
                throw inputError(backend === "omlx" ? "Choose models the oMLX server lists." : "Choose models Ollama lists as installed.");
            if (entry.keepLoaded) merged[backend][id] = { keepLoaded: true }; else delete merged[backend][id];
        }
    }
    let record: LocalCodingKeepLoaded;
    try { record = parseLocalCodingKeepLoaded(merged); } catch { throw inputError("Too many models are kept loaded."); }
    await saveFamilyRecord(LOCAL_CODING_KEEP_LOADED_KEY, JSON.stringify(record), revision, snapshot);
}
/** The Layer 1 classifier on Ollama: a model Ollama reports as installed (checked here), any of them. */
export async function saveLocalAiOllamaClassifier(value: unknown, revision: unknown, inventory: readonly { id: string }[]) {
    if (!isLocalCodingModelId(value) || !inventory.some(model => model.id === value)) throw inputError("Choose a model Ollama lists as installed.");
    // Written only when it changes: a rewrite of the same value would still move a host task's approval binding for nothing.
    const snapshot = await localAiSnapshot();
    if (typeof revision !== "string" || revision !== snapshot.revision) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    if (snapshot.ollamaClassifier === value) return;
    await saveFamilyRecord(OLLAMA_CLASSIFIER_MODEL_KEY, value, revision, snapshot);
}
/** The safety classifier: a model the server has registered (checked here against its model list, not in the page),
 *  unless the operator fixed it. */
export async function saveLocalAiClassifier(value: unknown, revision: unknown, inventory: readonly LocalCodingModelObservation[]) {
    if (!omlxClassifierChange().allowed) throw new LocalAiLocked("The safety model is set by the operator's environment or policy and cannot be changed here.");
    if (!isLocalCodingModelId(value) || !inventory.some(model => model.id === value)) throw inputError("Choose a model the oMLX server lists.");
    const snapshot = await localAiSnapshot();
    if (typeof revision !== "string" || revision !== snapshot.revision) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    if (snapshot.classifier === value) return;
    await saveFamilyRecord(OMLX_CLASSIFIER_MODEL_KEY, value, revision, snapshot);
}
export async function saveExecutionRoles(value: unknown, revision: unknown) {
    const input = parseExecutionAssignments(value), snapshot = await localAiSnapshot();
    if (typeof revision !== "string" || revision !== snapshot.revision) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    const hosts = Object.values(input).some(v => v.runtime === "host") ? await configuredHostProfiles() : [];
    if (Object.values(input).some(v => v.runtime === "host" && !hosts.some(p => p.id === v.profile))) throw new Error("execution_host_unavailable");
    if (!await compareAndSetSetting(EXECUTION_ROLES_KEY, JSON.stringify(input), snapshot.expected))
        throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
}
export function localAiAssignments(settings: Awaited<ReturnType<typeof localAiSnapshot>>["settings"], image: Awaited<ReturnType<typeof localAiSnapshot>>["image"]) {
    return [
        { purpose: "coder", model: resolveLocalCodingModel(settings, "omlx", "coder") },
        { purpose: "reviewer", model: resolveLocalCodingModel(settings, "omlx", "reviewer") },
        { purpose: "image", model: image.models?.omlx },
    ];
}
