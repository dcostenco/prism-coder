/** Local model selection using installed tiers and available memory. */
import { OLLAMA_CATALOGUE } from "./ollamaCatalogue.js";
import { ollamaSizeClassSpec, type OllamaSizeClass } from "./ollamaSizeClasses.js";

const GB = 1024 ** 3;

export interface ModelChoice {
    tag: string;
    /** The size class the tier's values come from (see ollamaSizeClasses). */
    sizeClass?: OllamaSizeClass;
    /** The longest a call to this tier may take unless the request says otherwise. */
    timeoutMs?: number;
    weightsGb: number;
    minFreeGb: number;
    ctxTokens: number;
    /** Explicit reasoning preference for this tier, when specified. */
    prefersThinking?: boolean;
    /** Local token floor, so reasoning does not crowd out the answer. */
    minLocalTokens?: number;
}

/**
 * Local tier metadata in selection order, built from the shipped tiers (installer data) and the values of each tier's
 * size class (defaults data). Memory values use GiB. Weight estimates and admission requirements are separate
 * quantities; context and memory limits remain subject to provider validation.
 */
export const MODEL_TIERS: ReadonlyArray<ModelChoice> = Object.freeze(OLLAMA_CATALOGUE.filter(entry => entry.roles.includes("tier")).map(entry => {
    const spec = ollamaSizeClassSpec(entry.sizeClass)!;
    return { tag: entry.tag, sizeClass: spec.sizeClass, timeoutMs: spec.timeoutMs, weightsGb: spec.weightsGb, minFreeGb: spec.minFreeGb, ctxTokens: spec.ctxTokens,
        ...(spec.prefersThinking === undefined ? {} : { prefersThinking: spec.prefersThinking }),
        ...(spec.minLocalTokens === undefined ? {} : { minLocalTokens: spec.minLocalTokens }) };
}));

/** Match a bare tier tag or its namespaced installed form. */
function tagMatches(installed: string, tierTag: string): boolean {
    return installed === tierTag || installed.endsWith(`/${tierTag}`);
}

/** Default ceiling when the caller does not specify one. */
export const DEFAULT_CEILING = "9b";

/**
 * Pick the first installed tier that meets the local memory requirement.
 *
 * @param freeBytes  Available-memory estimate in bytes.
 * @param ceiling    Optional tier ceiling.
 * @param available  Optional whitelist of installed Ollama tags.
 */
export function pickLocalModel(
    freeBytes: number,
    ceiling?: string,
    available?: ReadonlySet<string>,
): ModelChoice | null {
    if (!Number.isFinite(freeBytes) || freeBytes <= 0) return null;

    const effectiveCeiling = ceiling || DEFAULT_CEILING;
    const ceilingIdx = MODEL_TIERS.findIndex(t => t.sizeClass === effectiveCeiling);
    const startIdx = ceilingIdx >= 0 ? ceilingIdx : 0;

    for (let i = startIdx; i < MODEL_TIERS.length; i++) {
        const tier = MODEL_TIERS[i];
        if (freeBytes < tier.minFreeGb * GB) continue;
        if (available) {
            let found = false;
            for (const a of available) {
                if (tagMatches(a, tier.tag)) { found = true; break; }
            }
            if (!found) continue;
        }
        return tier;
    }
    return null;
}

/**
 * Resolve a tier tag to the actual Ollama name installed locally.
 * If `installed` contains a namespaced match (e.g. `dcostenco/prism-coder:27b`),
 * the namespaced form is returned so Ollama's /api/generate finds it.
 * Falls back to the bare tag when only the bare form is present.
 */
export function resolveOllamaName(tierTag: string, installed: ReadonlySet<string>): string {
    if (installed.has(tierTag)) return tierTag;
    for (const a of installed) {
        if (a.endsWith(`/${tierTag}`)) return a;
    }
    return tierTag;
}

/**
 * Format a byte count for logging. 12_884_901_888 → "12.0 GB".
 */
export function fmtGb(bytes: number): string {
    return `${(bytes / GB).toFixed(1)} GB`;
}
