/** Per-model additions to the Layer 1 classifier prompt, as data: a classifier model id maps to one addendum text. There are no
 *  model ids in code; a model that is not listed gets the prompt exactly as it is. Shipped EMPTY (disabled): an entry is added only
 *  after the model's own measurements call for it, with the same text in the policy document the drift check compares against
 *  (evals/check-layer1-drift.mjs reads CLASSIFIER_ADDENDA_JSON below).
 *
 *  The addendum is appended to the shipped prompt on the default (non-operator-policy) path only. It never replaces or switches
 *  off the deterministic floor, which runs first and unchanged; an operator policy replaces the prompt and gets no addendum. */
export const CLASSIFIER_ADDENDA_JSON = `{}`;

export type ClassifierAddenda = Readonly<Record<string, string>>;
export const CLASSIFIER_ADDENDUM_MAX_CHARS = 2_000;
export const CLASSIFIER_ADDENDA_MAX_ENTRIES = 16;

/** The table the bytes describe, or a thrown error: a malformed table is a defect in the shipped data, never a silent no-op. */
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

export const CLASSIFIER_ADDENDA: ClassifierAddenda = parseClassifierAddenda(CLASSIFIER_ADDENDA_JSON);

/** The addendum for exactly this classifier model id, or undefined. The id is the one Prism chose for the read, never text from the request. */
export function classifierAddendumFor(model: unknown, table: ClassifierAddenda = CLASSIFIER_ADDENDA): string | undefined {
    return typeof model === "string" && Object.hasOwn(table, model) ? table[model] : undefined;
}
