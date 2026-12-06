/** Ordered fallback models per coding role (oMLX), and the per-request reads of
 * the fallback and tuning records. The v2 coding record is never touched: older
 * Prism versions keep working, and a missing record means no fallback. */
import { getSetting } from "../storage/configStorage.js";
import { LOCAL_CODING_ROLES, isLocalCodingModelId, type LocalCodingRole } from "./localCodingSettings.js";
import { LOCAL_CODING_FALLBACKS_KEY, LOCAL_CODING_FALLBACKS_STORED_MAX, LOCAL_CODING_TUNING_DEFAULTS, LOCAL_CODING_TUNING_KEY,
    parseLocalCodingTuning, resolveLocalCodingTuning, type LocalCodingTuning } from "./localCodingTuning.js";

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
