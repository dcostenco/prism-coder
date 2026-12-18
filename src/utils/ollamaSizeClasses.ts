/** The size classes of local Ollama models, as data. Pure: no storage and no model names. A class ("2b" to "27b" is the
 * plan vocabulary the portal's entitlements use) is derived from what Ollama reports for an installed model
 * (`/api/tags` `details.parameter_size`), and everything that depends on a model's size (memory it needs, the context it
 * is assumed to hold, how long a call may take, whether it reasons by default) is read from the decision module's table by
 * class, never from a model's name. */
import { decide, served } from "./thinPolicy.js";
import { DecisionModuleUnavailable } from "./decisionModule.js";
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
/** Largest class first: the order in which the tiers are tried (the decision module's table). A class's thinking default and smallest
 *  generation budget are served (routing-feature inference.tiers), so they are getters, read when a request uses them. */
export function ollamaSizeClasses(): ReadonlyArray<OllamaSizeClassSpec> {
    const specs = decide<Array<Omit<OllamaSizeClassSpec, "prefersThinking" | "minLocalTokens"> & { served: { prefersThinking?: string; minLocalTokens?: string } }>>("sizeClassSpecs");
    if (!Array.isArray(specs)) throw new DecisionModuleUnavailable("failed", "sizeClassSpecs");
    return specs.map(({ served: keys, ...spec }) => {
        const out: OllamaSizeClassSpec = { ...spec };
        if (keys.prefersThinking) Object.defineProperty(out, "prefersThinking", { get: () => served<boolean>("routing-feature", keys.prefersThinking!), enumerable: true });
        if (keys.minLocalTokens) Object.defineProperty(out, "minLocalTokens", { get: () => served<number>("routing-feature", keys.minLocalTokens!), enumerable: true });
        return out;
    });
}
export const ollamaSizeClassSpec = (sizeClass: string): OllamaSizeClassSpec | undefined => ollamaSizeClasses().find(spec => spec.sizeClass === sizeClass);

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
    return billions === null ? null : decide<OllamaSizeClass | null>("sizeClassOfBillions", billions);
}
export const OLLAMA_GIB = GB;
