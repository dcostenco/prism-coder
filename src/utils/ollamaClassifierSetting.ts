/** The Layer 1 safety classifier on Ollama. The owner may choose any installed model (the list is what Ollama reports as
 * installed); a model the installer's data does not qualify as a classifier is flagged wherever it is used. When nothing
 * is chosen, the first installed model the data qualifies is chosen once (compare-and-set, on a dashboard save). With none installed
 * nothing is substituted: a request that has to be checked is not answered by a local model (runInfer), and the person is told how to
 * install one. A saved model that is not installed is reported unavailable and never replaced. */
import { compareAndSetSetting, getSetting } from "../storage/configStorage.js";
import { OLLAMA_CLASSIFIER_MODEL_KEY } from "./localCodingTuning.js";
import { isLocalCodingModelId } from "./localCodingSettings.js";
import { inApprovedExecution } from "./approvedExecutionScope.js";
import { ollamaCatalogueTags, ollamaPullCommand, ollamaRegistrySource } from "./ollamaCatalogue.js";
import { resolveOllamaName } from "./modelPicker.js";
import { debugLog } from "./logger.js";

const ABSENT = "\u0000ollama-classifier-absent";
const sameModel = (installedName: string, tag: string) => installedName === tag || installedName.endsWith(`/${tag}`) || tag.endsWith(`/${installedName}`);
/** Whether the installer's data qualifies this model as a safety classifier. */
export const isQualifiedOllamaClassifier = (model: string): boolean => ollamaCatalogueTags("classifier").some(tag => sameModel(model, tag));

export interface OllamaClassifierChoice {
    /** The model the Layer 1 reads go to. */
    model: string;
    /** It was chosen by the owner (or by the one-time automatic choice), not left to the shipped default. */
    chosen: boolean;
    /** Chosen, and Ollama does not list it as installed. */
    unavailable: boolean;
    /** The installer's data qualifies it as a classifier. False only for a model chosen by hand. */
    qualified: boolean;
}
export async function readSavedOllamaClassifier(): Promise<string | null> {
    const raw = await getSetting(OLLAMA_CLASSIFIER_MODEL_KEY, ABSENT, { fresh: true });
    return raw === ABSENT ? null : raw;
}
/** The same for a request: a settings store that cannot be read is no choice (and is logged), never a failed request. */
async function readSavedOllamaClassifierSafely(): Promise<string | null> {
    try { return await readSavedOllamaClassifier(); }
    catch (error) { debugLog(`[ollama-classifier] saved choice unreadable, treated as none: ${error instanceof Error ? error.message : error}`); return null; }
}
/** The first installed model the data qualifies as a classifier, as Ollama names it. */
export function installedQualifiedOllamaClassifier(installed: ReadonlySet<string>): string | null {
    for (const tag of ollamaCatalogueTags("classifier")) { const name = resolveOllamaName(tag, installed); if (installed.has(name)) return name; }
    return null;
}
/** Writes the first installed qualified model once, where none has been chosen (compare-and-set, never over a choice,
 * never inside an approved execution). Called on a dashboard save, not on every request and not when a host task is
 * prepared (which never contacts Ollama): a request uses the same model without writing anything. Returns the saved value. */
export async function migrateOllamaClassifierSetting(installed: () => Promise<ReadonlySet<string> | null>): Promise<string | null> {
    const saved = await readSavedOllamaClassifier();
    if (saved !== null) return saved;
    if (inApprovedExecution()) return null;
    let names: ReadonlySet<string> | null;
    try { names = await installed(); } catch { return null; }
    const found = names ? installedQualifiedOllamaClassifier(names) : null;
    if (found === null) return null;
    await compareAndSetSetting(OLLAMA_CLASSIFIER_MODEL_KEY, found, { [OLLAMA_CLASSIFIER_MODEL_KEY]: null });
    return readSavedOllamaClassifier();
}
/** The classifier for one request. A choice is used as it is; a missing one is never replaced. Without a choice, the
 * installed qualified model (the shipped tag, as before) is used, and with none installed the shipped tag is named:
 * whoever asks sees that it is not installed. */
export async function resolveOllamaClassifier(installed: ReadonlySet<string>): Promise<OllamaClassifierChoice> {
    const saved = await readSavedOllamaClassifierSafely();
    if (saved !== null && isLocalCodingModelId(saved)) {
        // Prism's own may be saved under the name it is pulled by and installed under its local name: the same model.
        const local = ollamaCatalogueTags("classifier").find(tag => ollamaRegistrySource(tag) === saved && installed.has(tag));
        const name = installed.has(saved) ? saved : local ?? resolveOllamaName(saved, installed);
        return { model: name, chosen: true, unavailable: !installed.has(name), qualified: isQualifiedOllamaClassifier(saved) };
    }
    const shipped = ollamaCatalogueTags("classifier")[0] ?? "";
    return { model: installedQualifiedOllamaClassifier(installed) ?? resolveOllamaName(shipped, installed), chosen: false, unavailable: false, qualified: true };
}
/** What a person can do when the model of this choice is not installed. */
export function missingOllamaClassifierStep(choice: OllamaClassifierChoice, installed: ReadonlySet<string>): string {
    const where = "as the safety model in the Prism dashboard (Account & Settings, Local AI, Models)";
    const shipped = ollamaCatalogueTags("classifier"), own = shipped.find(tag => choice.model === tag || choice.model === ollamaRegistrySource(tag));
    if (own) return `Install it (${ollamaPullCommand(own)}), or choose an installed model ${where}.`;
    const ready = installedQualifiedOllamaClassifier(installed);
    return `Choose ${ready ?? "an installed model"} ${where}, or install ${choice.model} again.`
        + (ready || !shipped.length ? "" : ` Prism's own is installed with: ${ollamaPullCommand(shipped[0])} (then choose it there).`);
}
