import { TASK_HOSTS_KEY, parseTaskHosts, type TaskHosts } from "../utils/taskHostRoles.js";
import { createHash } from "node:crypto";
import { getSetting, compareAndSetSetting } from "../storage/configStorage.js";
import { LOCAL_CODING_SETTING_KEY, LEGACY_LOCAL_CODING_SETTING_KEY, localCodingModelsDependency, localCodingSettingsFromDependency, omlxSourceBasePath, parseLocalCodingSettings,
    resolveLocalCodingModel, type OmlxSource } from "../utils/localCodingSettings.js";
import { LOCAL_IMAGE_SETTING_KEY, parseLocalImageSettings } from "../utils/localImageSettings.js";
import { inspectOmlx, inspectOmlxControl, type OmlxConnectionOptions } from "../utils/omlxProvider.js";
import { EXECUTION_ROLES_KEY, parseExecutionAssignments, configuredHostProfiles } from "../utils/executionRoles.js";
import { LOCAL_CODING_FALLBACKS_KEY, LOCAL_CODING_KEEP_LOADED_KEY, LOCAL_CODING_TUNING_KEY, OLLAMA_CLASSIFIER_MODEL_KEY, OMLX_CLASSIFIER_MODEL_KEY, parseLocalCodingTuning, resolveLocalCodingTuning,
    type LocalCodingTuning } from "../utils/localCodingTuning.js";
import { KEEP_LOADED_BACKENDS, parseLocalCodingFallbacks, parseLocalCodingKeepLoaded, type KeepLoadedBackend, type LocalCodingFallbacks, type LocalCodingKeepLoaded } from "../utils/localCodingFallbacks.js";
import { omlxClassifierChange } from "../utils/omlxClassifierSetting.js";
import { omlxFallbackPrimary } from "../utils/omlxFallbackPrimary.js";
import { LOCAL_CODING_ROLES, isLocalCodingModelId } from "../utils/localCodingSettings.js";
import type { LocalCodingModelObservation } from "../utils/ollamaCodingModels.js";
import { LOCAL_CODING_THINKING_KEY, parseLocalCodingThinking, type LocalCodingThinking } from "../utils/localCodingThinking.js";

// Unrepresentable as a stored value (a model ID cannot contain NUL), so no saved value reads as absent.
const ABSENT = "\u0000local-ai-absent";
export const MODEL_SAVE_CONFLICT = "Preferences changed. Save your other edits first, then use Reload saved choices, which discards unsaved edits, and retry.";
function localAiRevision(expected: Record<string, string | null>): string {
    return createHash("sha256").update(JSON.stringify(expected)).digest("hex");
}
export class LocalAiConflict extends Error {}
/** A refused value: the message is safe to show. Answered 400. */
export class LocalAiInputError extends Error {}
/** The classifier is fixed by the operator (environment or policy). Answered 409. */
export class LocalAiLocked extends Error {}
/** The settings sections of the local AI panel, each versioned by its own stored records. */
export const LOCAL_AI_SECTIONS = ["models", "roles", "taskHosts", "fallbacks", "keepLoaded", "tuning", "classifier", "ollamaClassifier", "thinking"] as const;
export type LocalAiSection = (typeof LOCAL_AI_SECTIONS)[number];
/** Reads the oMLX model list of one connection. A save calls it after its snapshot, with that snapshot's source. */
export type OmlxInventory = (options: OmlxConnectionOptions) => Promise<readonly LocalCodingModelObservation[]>;
type LocalAiSnapshot = Awaited<ReturnType<typeof localAiSnapshot>>;

export async function localAiSnapshot() {
    const keys = [LOCAL_CODING_SETTING_KEY, LEGACY_LOCAL_CODING_SETTING_KEY, LOCAL_IMAGE_SETTING_KEY, EXECUTION_ROLES_KEY,
        LOCAL_CODING_FALLBACKS_KEY, LOCAL_CODING_TUNING_KEY, OMLX_CLASSIFIER_MODEL_KEY, LOCAL_CODING_KEEP_LOADED_KEY, OLLAMA_CLASSIFIER_MODEL_KEY, LOCAL_CODING_THINKING_KEY, TASK_HOSTS_KEY];
    const raw = await Promise.all(keys.map(key => getSetting(key, ABSENT, { fresh: true })));
    const expected: Record<string, string | null> = Object.fromEntries(keys.map((key, index) => [key, raw[index] === ABSENT ? null : raw[index]]));
    const models = localCodingModelsDependency(key => expected[key]);
    const settings = localCodingSettingsFromDependency(models);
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
    let thinking: LocalCodingThinking = {}, thinkingInvalid = false;
    try { if (stored(9)) thinking = parseLocalCodingThinking(JSON.parse(stored(9))); } catch { thinkingInvalid = true; }
    let taskHosts: TaskHosts = {}, taskHostsInvalid = false;
    try { if (stored(10)) taskHosts = parseTaskHosts(JSON.parse(stored(10))); } catch { taskHostsInvalid = true; }
    const own = (key: string) => ({ [key]: expected[key] });
    // Each section's version covers exactly the stored records its save writes (the models section includes the legacy
    // record while it is the one read). Validation dependencies are expected by the conditional write, not versioned.
    const dependencies: Record<LocalAiSection, Record<string, string | null>> = { models, roles: own(EXECUTION_ROLES_KEY), taskHosts: own(TASK_HOSTS_KEY),
        fallbacks: own(LOCAL_CODING_FALLBACKS_KEY), keepLoaded: own(LOCAL_CODING_KEEP_LOADED_KEY), tuning: own(LOCAL_CODING_TUNING_KEY),
        classifier: own(OMLX_CLASSIFIER_MODEL_KEY), ollamaClassifier: own(OLLAMA_CLASSIFIER_MODEL_KEY),
        thinking: own(LOCAL_CODING_THINKING_KEY) };
    const revisions = Object.fromEntries(LOCAL_AI_SECTIONS.map(section => [section, localAiRevision(dependencies[section])])) as Record<LocalAiSection, string>;
    return { settings, image, assignments, taskHosts, taskHostsInvalid, fallbacks, fallbacksInvalid, tuning, tuningInvalid, classifier, ollamaClassifier, keepLoaded, keepLoadedInvalid,
        thinking, thinkingInvalid, expected, dependencies, revisions, omlx: { basePath: omlxSourceBasePath(settings.source) } as OmlxConnectionOptions,
        // The global revision covers every key; only connection activation uses it.
        revision: localAiRevision(expected) };
}
/** Replace one section's record. The write expects the section's own records plus the records it was validated
 *  against, so an unrelated section's save never conflicts and a stale page never overwrites a newer choice. */
async function saveSection(section: LocalAiSection, key: string, value: string, revision: unknown, snapshot: LocalAiSnapshot,
    ...validatedAgainst: Record<string, string | null>[]) {
    if (typeof revision !== "string" || revision !== snapshot.revisions[section]) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    if (!await compareAndSetSetting(key, value, Object.assign({}, snapshot.dependencies[section], ...validatedAgainst)))
        throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
}
/** An image save writes only its own record. It still changes the global revision, so an older activation preview is refused. */
export async function saveLocalAiImages(value: unknown): Promise<void> {
    const image = JSON.stringify(parseLocalImageSettings(value)), snapshot = await localAiSnapshot();
    if (!await compareAndSetSetting(LOCAL_IMAGE_SETTING_KEY, image, { [LOCAL_IMAGE_SETTING_KEY]: snapshot.expected[LOCAL_IMAGE_SETTING_KEY] }))
        throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
}
export async function inspectLocalAiSource(source: OmlxSource) {
    const options = { basePath: omlxSourceBasePath(source) };
    const [inspection, control] = await Promise.all([inspectOmlx(options), inspectOmlxControl(options)]);
    return { source, connected: true, control, models: inspection.advertised_models,
        adminUrl: new URL(inspection.url).origin + "/admin", version: inspection.status.version };
}
export async function activateLocalAiSource(source: OmlxSource, revision: string) {
    const snapshot = await localAiSnapshot();
    if (snapshot.revision !== revision || !await compareAndSetSetting(LOCAL_CODING_SETTING_KEY,
        JSON.stringify({ ...snapshot.settings, source }), snapshot.expected)) throw new LocalAiConflict("Preferences changed. Refresh the connection preview and retry.");
}
/** A model-form save must never undo another window's connection activation: it keeps the stored source and expects it. */
export async function saveLocalAiModels(value: unknown, revision?: string) {
    const input = parseLocalCodingSettings(value), snapshot = await localAiSnapshot();
    await saveSection("models", LOCAL_CODING_SETTING_KEY, JSON.stringify({ ...input, source: snapshot.settings.source }), revision, snapshot);
}
const inputError = (message: string) => new LocalAiInputError(message);
/** Ordered fallback models per role. Each must be a discovered oMLX model whose size and context the server reports
 *  (checked here, not in the page), and none may be the role's saved oMLX primary. The write expects the coding
 *  records (primary and source), the execution roles (primary) and the tuning record (limit) it was validated against. */
export async function saveLocalAiFallbacks(value: unknown, revision: unknown, inventory: OmlxInventory) {
    const snapshot = await localAiSnapshot();
    let parsed: LocalCodingFallbacks;
    try { parsed = parseLocalCodingFallbacks(value, { limit: snapshot.tuning.maxFallbacks }); }
    catch { throw inputError("Fallback models must be unique valid model IDs, within the configured limit."); }
    const known = new Map((await inventory(snapshot.omlx)).map(model => [model.id, model]));
    const lists: Partial<Record<(typeof LOCAL_CODING_ROLES)[number], string[]>> = {};
    for (const role of LOCAL_CODING_ROLES) {
        const list = parsed.omlx?.[role] ?? [], primary = omlxFallbackPrimary(snapshot.settings, snapshot.assignments, role);
        if (primary !== null && list.includes(primary))
            throw inputError(`${primary} is the primary ${role} model (from Execution roles or the coding model). Remove it from the ${role} fallbacks, then save.`);
        for (const id of list) {
            const model = known.get(id);
            if (!model || !(model.weightBytes! > 0) || !(model.contextTokens! > 0))
                throw inputError("Choose fallback models that the server lists with a known size and context.");
        }
        if (list.length) lists[role] = list;
    }
    await saveSection("fallbacks", LOCAL_CODING_FALLBACKS_KEY, JSON.stringify(Object.keys(lists).length ? { omlx: lists } : {}), revision, snapshot,
        snapshot.dependencies.models, snapshot.dependencies.roles, snapshot.dependencies.tuning);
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
    await saveSection("tuning", LOCAL_CODING_TUNING_KEY, JSON.stringify(merged), revision, snapshot);
}
/** Which models stay loaded after a request they served. A save names the models it changes and merges them onto the
 *  stored record: `true` keeps a model loaded, `false` returns it to the default (unloaded after each request).
 *  A stored record that cannot be read is replaced. Only a newly kept oMLX model is checked against the oMLX inventory,
 *  so only then does the write expect the coding records (the connection source that inventory belongs to). */
export async function saveLocalAiKeepLoaded(value: unknown, revision: unknown, inventory: OmlxInventory,
    ollamaInventory: readonly { id: string }[] = []) {
    // Validation only: the parse drops `false`, and a save needs to know which models to release.
    try { parseLocalCodingKeepLoaded(value); } catch { throw inputError("Keep-loaded choices must name valid model IDs, each with a true or false keepLoaded."); }
    const snapshot = await localAiSnapshot();
    const merged: Record<string, Record<string, { keepLoaded: true }>> = {};
    let omlxListed: readonly { id: string }[] | undefined, newlyKeptOmlx = false;
    for (const backend of KEEP_LOADED_BACKENDS) {
        merged[backend] = Object.assign(Object.create(null) as Record<string, { keepLoaded: true }>, snapshot.keepLoaded[backend] ?? {});
        for (const [id, entry] of Object.entries((value as Record<string, Record<string, { keepLoaded: boolean }> | undefined>)[backend] ?? {})) {
            // A model is chosen from those the server (or Ollama) lists; one already kept that is no longer listed can still be released.
            if (entry.keepLoaded && !Object.hasOwn(merged[backend], id)) {
                const listed = backend === "omlx" ? (omlxListed ??= await inventory(snapshot.omlx)) : ollamaInventory;
                if (!listed.some(model => model.id === id))
                    throw inputError(backend === "omlx" ? "Choose models the oMLX server lists." : "Choose models Ollama lists as installed.");
                if (backend === "omlx") newlyKeptOmlx = true;
            }
            if (entry.keepLoaded) merged[backend][id] = { keepLoaded: true }; else delete merged[backend][id];
        }
    }
    let record: LocalCodingKeepLoaded;
    try { record = parseLocalCodingKeepLoaded(merged); } catch { throw inputError("Too many models are kept loaded."); }
    await saveSection("keepLoaded", LOCAL_CODING_KEEP_LOADED_KEY, JSON.stringify(record), revision, snapshot,
        ...(newlyKeptOmlx ? [snapshot.dependencies.models] : []));
}
/** The Layer 1 classifier on Ollama: a model Ollama reports as installed (checked here), any of them. */
export async function saveLocalAiOllamaClassifier(value: unknown, revision: unknown, inventory: readonly { id: string }[]) {
    if (!isLocalCodingModelId(value)) throw inputError("Choose a model Ollama lists as installed.");
    // Written only when it changes: a rewrite of the same value would still move a host task's approval binding for nothing.
    const snapshot = await localAiSnapshot();
    if (typeof revision !== "string" || revision !== snapshot.revisions.ollamaClassifier) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    if (snapshot.ollamaClassifier === value) return;
    if (!inventory.some(model => model.id === value)) throw inputError("Choose a model Ollama lists as installed.");
    await saveSection("ollamaClassifier", OLLAMA_CLASSIFIER_MODEL_KEY, value, revision, snapshot);
}
/** The coder thinking choice (Ollama and oMLX), its own record; it never touches the classifier records. On is refused while a saved
 *  Ollama coder model (the coding model, or the one the coder's execution role names) reports no thinking capability: Ollama would
 *  refuse its calls. When Ollama cannot say, the choice is saved, and each call checks the model it uses. The write then expects the
 *  coding and role records those models came from. */
export async function saveLocalAiThinking(value: unknown, revision: unknown, canThink: (ollamaModel: string) => Promise<boolean>) {
    let parsed: LocalCodingThinking;
    try { parsed = parseLocalCodingThinking(value); } catch { throw inputError("Coder thinking must be Auto, On or Off."); }
    // A read tolerates an empty record (it means Auto); a save must name the choice, so it can never reset it by accident.
    if (parsed.coder === undefined) throw inputError("Coder thinking must be Auto, On or Off.");
    const snapshot = await localAiSnapshot(), assigned = snapshot.assignments.coder;
    const models = parsed.coder !== "on" ? [] : [...new Set([assigned?.runtime === "ollama" ? assigned.model : undefined,
        resolveLocalCodingModel(snapshot.settings, "ollama", "coder")])].filter(model => model !== undefined);
    const able = await Promise.all(models.map(model => canThink(model).catch(() => true)));
    const refused = models.find((_model, index) => !able[index]);
    if (refused !== undefined)
        throw inputError(`${refused} is a saved Ollama coder model and has no thinking capability, so On was not saved. Choose Auto or Off, or first change that saved model to one that can think, or clear it.`);
    await saveSection("thinking", LOCAL_CODING_THINKING_KEY, JSON.stringify(parsed), revision, snapshot,
        ...(models.length ? [snapshot.dependencies.models, snapshot.dependencies.roles] : []));
}
/** The safety classifier: a model the server has registered (checked here against its model list, not in the page),
 *  unless the operator fixed it. The list belongs to the snapshot's connection source, so the write expects the coding records. */
export async function saveLocalAiClassifier(value: unknown, revision: unknown, inventory: OmlxInventory) {
    if (!omlxClassifierChange().allowed) throw new LocalAiLocked("The safety model is set by the operator's environment or policy and cannot be changed here.");
    if (!isLocalCodingModelId(value)) throw inputError("Choose a model the oMLX server lists.");
    const snapshot = await localAiSnapshot();
    if (!(await inventory(snapshot.omlx)).some(model => model.id === value)) throw inputError("Choose a model the oMLX server lists.");
    if (typeof revision !== "string" || revision !== snapshot.revisions.classifier) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    if (snapshot.classifier === value) return;
    await saveSection("classifier", OMLX_CLASSIFIER_MODEL_KEY, value, revision, snapshot, snapshot.dependencies.models);
}
export async function saveTaskHosts(value: unknown, revision: unknown, profiles = configuredHostProfiles) {
    const input = parseTaskHosts(value), snapshot = await localAiSnapshot();
    const hosts = await profiles();
    if (Object.values(input).some(id => !hosts.some(host => host.id === id)))
        throw new LocalAiInputError("Choose an available host profile.");
    await saveSection("taskHosts", TASK_HOSTS_KEY, JSON.stringify(input), revision, snapshot);
}

export async function saveExecutionRoles(value: unknown, revision: unknown) {
    const input = parseExecutionAssignments(value), snapshot = await localAiSnapshot();
    if (typeof revision !== "string" || revision !== snapshot.revisions.roles) throw new LocalAiConflict(MODEL_SAVE_CONFLICT);
    const hosts = Object.values(input).some(v => v.runtime === "host") ? await configuredHostProfiles() : [];
    if (Object.values(input).some(v => v.runtime === "host" && !hosts.some(p => p.id === v.profile))) throw new Error("execution_host_unavailable");
    await saveSection("roles", EXECUTION_ROLES_KEY, JSON.stringify(input), revision, snapshot);
}
export function localAiAssignments(settings: LocalAiSnapshot["settings"], image: LocalAiSnapshot["image"]) {
    return [
        { purpose: "coder", model: resolveLocalCodingModel(settings, "omlx", "coder") },
        { purpose: "reviewer", model: resolveLocalCodingModel(settings, "omlx", "reviewer") },
        { purpose: "image", model: image.models?.omlx },
    ];
}
