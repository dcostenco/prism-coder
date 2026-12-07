/** The size classes of local Ollama models, as data. Pure: no storage and no model names. A class ("2b" to "27b" is the
 * plan vocabulary the portal's entitlements use) is derived from what Ollama reports for an installed model
 * (`/api/tags` `details.parameter_size`), and everything that depends on a model's size (memory it needs, the context it
 * is assumed to hold, how long a call may take, whether it reasons by default) is read from this table by class, never
 * from a model's name. The values are the ones the shipped tiers always had, so a model of a class behaves as that
 * class always did. */
const GB = 1024 ** 3;
export type OllamaSizeClass = "27b" | "9b" | "4b" | "2b";
export interface OllamaSizeClassSpec {
    sizeClass: OllamaSizeClass;
    /** A model with at least this many billion parameters is of this class (the first class whose floor it reaches). */
    minParametersB: number;
    /** Estimated weights, GiB. */
    weightsGb: number;
    /** Free memory required to start it, GiB. */
    minFreeGb: number;
    /** Context assumed until the model itself reports one. */
    ctxTokens: number;
    /** The longest a call may take unless the request says otherwise. */
    timeoutMs: number;
    prefersThinking?: boolean;
    minLocalTokens?: number;
}
/** Largest class first: the order in which the tiers are tried. */
export const OLLAMA_SIZE_CLASSES: ReadonlyArray<OllamaSizeClassSpec> = Object.freeze([
    { sizeClass: "27b", minParametersB: 16, weightsGb: 15.6, minFreeGb: 21, ctxTokens: 4_096, timeoutMs: 120_000 },
    { sizeClass: "9b", minParametersB: 6, weightsGb: 6.2, minFreeGb: 9, ctxTokens: 4_096, timeoutMs: 60_000, prefersThinking: true, minLocalTokens: 2_048 },
    { sizeClass: "4b", minParametersB: 3, weightsGb: 3.2, minFreeGb: 5.2, ctxTokens: 32_768, timeoutMs: 20_000, prefersThinking: false },
    { sizeClass: "2b", minParametersB: 0, weightsGb: 3, minFreeGb: 4.5, ctxTokens: 32_768, timeoutMs: 15_000, prefersThinking: false },
]);
export const ollamaSizeClassSpec = (sizeClass: string): OllamaSizeClassSpec | undefined => OLLAMA_SIZE_CLASSES.find(spec => spec.sizeClass === sizeClass);

/** Billions of parameters from Ollama's `details.parameter_size` ("26.9B", "8B", "1.5B", "750M"); null when unreadable. */
export function parameterBillions(parameterSize: unknown): number | null {
    if (typeof parameterSize !== "string") return null;
    const match = parameterSize.trim().match(/^(\d+(?:\.\d+)?)\s*([KMBT])$/i);
    if (!match) return null;
    const factor = { K: 1e-6, M: 1e-3, B: 1, T: 1e3 }[match[2].toUpperCase() as "K" | "M" | "B" | "T"];
    const value = Number(match[1]) * factor;
    return Number.isFinite(value) && value > 0 ? value : null;
}
/** The size class of a model from its reported parameter size; null when the size is not reported. */
export function sizeClassOfParameters(parameterSize: unknown): OllamaSizeClass | null {
    const billions = parameterBillions(parameterSize);
    return billions === null ? null : OLLAMA_SIZE_CLASSES.find(spec => billions >= spec.minParametersB)?.sizeClass ?? null;
}
export const OLLAMA_GIB = GB;
