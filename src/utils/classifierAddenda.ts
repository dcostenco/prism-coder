/** Per-model additions to the Layer 1 classifier prompt, as data: a classifier model id maps to one addendum text. There are no
 *  model ids and no texts in code. The table is the pinned "classifier-addenda/1" policy artifact (served by Synalux, pinned by
 *  hash in policyPins.ts, held on disk once verified); with none loaded the table is empty and every model gets the prompt exactly
 *  as it is (a classifier reads stricter, never looser). It is the one policy that can loosen a read, which is why it is pinned per
 *  release and never taken from a request.
 *
 *  The addendum is appended to the shipped prompt on the default (non-operator-policy) path only. It never replaces or switches
 *  off the deterministic floor, which runs first and unchanged; an operator policy replaces the prompt and gets no addendum. */
import { createHash } from "node:crypto";
import { CLASSIFIER_ADDENDA_POLICY_SHA256 } from "./policyPins.js";
import { createPolicySlot, type PolicyProvenance } from "./policyCache.js";
import { activePolicyScoped, activePolicySnapshot, setHeldPolicySource } from "./thinPolicy.js";

export const CLASSIFIER_ADDENDA_POLICY_EVALUATOR = "classifier-addenda/1";
export type ClassifierAddenda = Readonly<Record<string, string>>;
export const CLASSIFIER_ADDENDUM_MAX_CHARS = 2_000;
export const CLASSIFIER_ADDENDA_MAX_ENTRIES = 16;
const MAX_ARTIFACT_BYTES = 64 * 1024;
/** A model id is exact: printable ASCII, no whitespace, no wildcard characters. */
const EXACT_MODEL_ID = /^[\x21-\x7e]{1,200}$/;

/** The table the bytes describe, or a thrown error: a malformed table is a defect in the data, never a silent no-op. */
export function parseClassifierAddenda(json: string): ClassifierAddenda {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("classifier_addenda_invalid");
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.length > CLASSIFIER_ADDENDA_MAX_ENTRIES) throw new Error("classifier_addenda_invalid");
    const table: Record<string, string> = Object.create(null);
    for (const [model, text] of entries) {
        if (model.trim() === "" || model.length > 200 || typeof text !== "string" || text.trim() === "" || text.length > CLASSIFIER_ADDENDUM_MAX_CHARS)
            throw new Error("classifier_addenda_invalid");
        table[model] = text;
    }
    return Object.freeze(table);
}

/** The table from a "classifier-addenda/1" artifact's exact bytes, or null for anything but the expected artifact: another hash,
 *  schema or evaluator, an unknown field, no entry, a model id that is not exact, an empty or oversized text. Never throws. */
export function parseClassifierAddendaPolicy(bytes: string, expectSha256: string = CLASSIFIER_ADDENDA_POLICY_SHA256): ClassifierAddenda | null {
    try {
        if (Buffer.byteLength(bytes, "utf8") > MAX_ARTIFACT_BYTES) return null;
        if (createHash("sha256").update(bytes, "utf8").digest("hex") !== expectSha256) return null;
        const a = JSON.parse(bytes) as Record<string, unknown>;
        if (a === null || typeof a !== "object" || Array.isArray(a)) return null;
        const keys = Object.keys(a);
        if (keys.length !== 3 || !["schema", "evaluator", "addenda"].every(k => keys.includes(k))) return null;
        if (a.schema !== 1 || a.evaluator !== CLASSIFIER_ADDENDA_POLICY_EVALUATOR) return null;
        const table = a.addenda;
        if (table === null || typeof table !== "object" || Array.isArray(table)) return null;
        const models = Object.keys(table);
        if (models.length === 0 || !models.every(m => EXACT_MODEL_ID.test(m))) return null;
        return parseClassifierAddenda(JSON.stringify(table));
    } catch { return null; }
}

const slot = createPolicySlot<ClassifierAddenda>(CLASSIFIER_ADDENDA_POLICY_SHA256, (bytes, sha) => parseClassifierAddendaPolicy(bytes, sha));
export const classifierAddendaSlot = () => slot;
const EMPTY: ClassifierAddenda = Object.freeze(Object.create(null) as Record<string, string>);
setHeldPolicySource("classifier_addenda", CLASSIFIER_ADDENDA_POLICY_SHA256, () => slot.current(), () => slot.provenance());
/** The pinned table the operation in progress started with (outside one: memory, else the verified disk cache); empty when none. */
export const activeClassifierAddenda = (): ClassifierAddenda =>
    (activePolicyScoped() ? activePolicySnapshot().held.classifier_addenda as ClassifierAddenda | null : slot.current()) ?? EMPTY;
/** Inside an operation: the provenance of the table that operation started with; outside one, of the table in force now. */
export const classifierAddendaProvenance = (): PolicyProvenance =>
    (activePolicyScoped() ? activePolicySnapshot().provenance.classifier_addenda as PolicyProvenance | null : null) ?? slot.provenance();
export const classifierAddendaPinSha = (): string => slot.pinSha();
export const registerClassifierAddenda = (table: ClassifierAddenda, source: "disk" | "network", sha: string): boolean => slot.register(table, source, sha);
/** Resolves when a read of the disk cache that is in flight has finished. */
export const settleClassifierAddenda = async (): Promise<void> => { await slot.currentAsync().catch(() => null); };
/** The addendum for exactly this classifier model id, or undefined. The id is the one Prism chose for the read, never text from the request. */
export function classifierAddendumFor(model: unknown, table: ClassifierAddenda = activeClassifierAddenda()): string | undefined {
    return typeof model === "string" && Object.hasOwn(table, model) ? table[model] : undefined;
}
