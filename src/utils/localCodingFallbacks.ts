/** Ordered fallback models per coding role (oMLX), and the per-request reads of
 * the fallback and tuning records. The v2 coding record is never touched: older
 * Prism versions keep working, and a missing record means no fallback. */
import { getSetting } from "../storage/configStorage.js";
import { LOCAL_CODING_ROLES, isLocalCodingModelId, type LocalCodingRole } from "./localCodingSettings.js";
import { LOCAL_CODING_FALLBACKS_KEY, LOCAL_CODING_FALLBACKS_STORED_MAX, LOCAL_CODING_KEEP_LOADED_DEFAULT, LOCAL_CODING_KEEP_LOADED_KEY,
    LOCAL_CODING_KEEP_LOADED_INPUT_MAX, LOCAL_CODING_KEEP_LOADED_STORED_MAX, LOCAL_CODING_TUNING_DEFAULTS, LOCAL_CODING_TUNING_KEY, parseLocalCodingTuning, resolveLocalCodingTuning, type LocalCodingTuning } from "./localCodingTuning.js";

export type LocalCodingFallbacks = { omlx?: Partial<Record<LocalCodingRole, string[]>> };
export class LocalCodingFallbackError extends Error {
    constructor() { super("local_coding_fallbacks_invalid"); this.name = "LocalCodingFallbackError"; }
}
function plain(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new LocalCodingFallbackError();
    return value as Record<string, unknown>;
}
/** Strict parse. `limit` is the maximum list length (the tuning value when a
 * save is validated). Reads pass no limit, so lowering the tuning value later
 * truncates at use instead of corrupting a stored list. Empty lists are dropped. */
export function parseLocalCodingFallbacks(value: unknown, options: { limit?: number } = {}): LocalCodingFallbacks {
    const input = plain(value), result: LocalCodingFallbacks = {};
    const limit = Math.min(options.limit ?? LOCAL_CODING_FALLBACKS_STORED_MAX, LOCAL_CODING_FALLBACKS_STORED_MAX);
    for (const backend of Object.keys(input)) {
        if (backend !== "omlx") throw new LocalCodingFallbackError();
        const roles = plain(input[backend]), lists: Partial<Record<LocalCodingRole, string[]>> = {};
        for (const role of Object.keys(roles)) {
            if (!(LOCAL_CODING_ROLES as readonly string[]).includes(role)) throw new LocalCodingFallbackError();
            const list = roles[role];
            if (!Array.isArray(list) || list.length > limit || !list.every(isLocalCodingModelId)
                || new Set(list).size !== list.length) throw new LocalCodingFallbackError();
            if (list.length) lists[role as LocalCodingRole] = [...list];
        }
        if (Object.keys(lists).length) result.omlx = lists;
    }
    return result;
}
/** A saved list never repeats the role's own primary model. */
export function withoutPrimary(list: readonly string[] | undefined, primary: string | undefined): string[] {
    return (list ?? []).filter(id => id !== primary);
}
export interface StoredLocalCodingFallbacks { fallbacks: LocalCodingFallbacks; raw: string; invalid: boolean }
/** Read for one request. A corrupt value never throws: the caller reports it. */
export async function readLocalCodingFallbacks(): Promise<StoredLocalCodingFallbacks> {
    const raw = await getSetting(LOCAL_CODING_FALLBACKS_KEY, "", { fresh: true });
    if (!raw) return { fallbacks: {}, raw: "", invalid: false };
    try { return { fallbacks: parseLocalCodingFallbacks(JSON.parse(raw)), raw, invalid: false }; }
    catch { return { fallbacks: {}, raw, invalid: true }; }
}
export interface StoredLocalCodingTuning { tuning: LocalCodingTuning; raw: string; invalid: boolean }
/** Read for one request. A record that fails its bounds is ignored as a whole
 * (defaults apply), so a bad value can never lower the reserve below its floor. */
export async function readLocalCodingTuning(): Promise<StoredLocalCodingTuning> {
    const raw = await getSetting(LOCAL_CODING_TUNING_KEY, "", { fresh: true });
    if (!raw) return { tuning: LOCAL_CODING_TUNING_DEFAULTS, raw: "", invalid: false };
    try { return { tuning: resolveLocalCodingTuning(parseLocalCodingTuning(JSON.parse(raw))), raw, invalid: false }; }
    catch { return { tuning: LOCAL_CODING_TUNING_DEFAULTS, raw, invalid: true }; }
}
export interface FallbackCandidates {
    /** Fallback models after the primary, in saved order. */
    models: string[];
    /** The saved list was longer than the limit in force and was cut to its first entries. */
    truncated: boolean;
    /** A stored value existed but could not be read; proceeds without fallback. */
    invalid: boolean;
}
/** The candidates for one request: de-duplicated against the effective primary
 * at use, truncated to the limit in force. */
export function fallbackCandidates(stored: StoredLocalCodingFallbacks, role: LocalCodingRole, primary: string,
    limit: number): FallbackCandidates {
    if (stored.invalid) return { models: [], truncated: false, invalid: true };
    const list = withoutPrimary(stored.fallbacks.omlx?.[role], primary);
    return { models: list.slice(0, limit), truncated: list.length > limit, invalid: false };
}

/** Models that stay loaded after a request they served. Every other model is unloaded (see LOCAL_CODING_KEEP_LOADED_DEFAULT). */
export type KeepLoadedBackend = "omlx" | "ollama";
export const KEEP_LOADED_BACKENDS: readonly KeepLoadedBackend[] = ["omlx", "ollama"];
export type LocalCodingKeepLoaded = { [backend in KeepLoadedBackend]?: Record<string, { keepLoaded: true }> };
export class LocalCodingKeepLoadedError extends Error {
    constructor() { super("local_coding_keep_loaded_invalid"); this.name = "LocalCodingKeepLoadedError"; }
}
/** Strict parse. Each named model carries a boolean `keepLoaded`; `false` is the default, so it is dropped and a
 * stored record only ever names the models that stay loaded. */
export function parseLocalCodingKeepLoaded(value: unknown): LocalCodingKeepLoaded {
    const input = plain(value), result: LocalCodingKeepLoaded = {};
    for (const backend of Object.keys(input)) {
        if (!(KEEP_LOADED_BACKENDS as readonly string[]).includes(backend)) throw new LocalCodingKeepLoadedError();
        const models = plain(input[backend]);
        // Only `true` entries are kept, so only they count against the stored cap; the input itself is bounded separately
        // (a page lists every model the server has, almost all of them unticked).
        if (Object.keys(models).length > LOCAL_CODING_KEEP_LOADED_INPUT_MAX) throw new LocalCodingKeepLoadedError();
        const kept: Record<string, { keepLoaded: true }> = {};
        for (const id of Object.keys(models)) {
            const entry = plain(models[id]);
            if (!isLocalCodingModelId(id) || Object.keys(entry).some(key => key !== "keepLoaded") || typeof entry.keepLoaded !== "boolean") throw new LocalCodingKeepLoadedError();
            if (entry.keepLoaded) kept[id] = { keepLoaded: true };
        }
        if (Object.keys(kept).length > LOCAL_CODING_KEEP_LOADED_STORED_MAX) throw new LocalCodingKeepLoadedError();
        if (Object.keys(kept).length) result[backend as KeepLoadedBackend] = kept;
    }
    return result;
}
export interface StoredLocalCodingKeepLoaded { keepLoaded: LocalCodingKeepLoaded; raw: string; invalid: boolean }
/** Read for one request. A corrupt value never throws; it is reported as invalid, and no model is then kept loaded. */
export async function readLocalCodingKeepLoaded(): Promise<StoredLocalCodingKeepLoaded> {
    const raw = await getSetting(LOCAL_CODING_KEEP_LOADED_KEY, "", { fresh: true });
    if (!raw) return { keepLoaded: {}, raw: "", invalid: false };
    try { return { keepLoaded: parseLocalCodingKeepLoaded(JSON.parse(raw)), raw, invalid: false }; }
    catch { return { keepLoaded: {}, raw, invalid: true }; }
}
/** Whether one model stays loaded after a request it served: only when the record validly says so. A record that
 * cannot be read enables nothing (callers report it as unreadable); a pinned model is protected by the server. */
export const keepsLoaded = (stored: Pick<StoredLocalCodingKeepLoaded, "keepLoaded" | "invalid">, model: string, backend: KeepLoadedBackend = "omlx"): boolean =>
    !stored.invalid && (stored.keepLoaded[backend]?.[model]?.keepLoaded ?? LOCAL_CODING_KEEP_LOADED_DEFAULT);
