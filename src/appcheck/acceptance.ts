/**
 * Acceptance session. Only a Prism process started by the harness operator with
 * PRISM_APP_CHECK_ACCEPTANCE=<criteria file> is in acceptance mode. The criteria are read once, at startup, validated
 * and frozen in memory; later changes to the file have no effect. A missing, unreadable or malformed file puts the
 * process in a refusing state, never in ordinary mode. Without the variable nothing is read and nothing is created.
 */
import { readFileSync } from "node:fs";
import { CONFIGS, type ConfigId } from "./configs.js";
import { specDigest } from "./specDigest.js";
import { validateSpec, validateTarget, validPath, type Spec } from "./specPolicy.js";

export const ACCEPTANCE_ENV = "PRISM_APP_CHECK_ACCEPTANCE";
/** The harness stamps every response with this header and serves its append-only publication log at this path. */
export const PUBLICATION_HEADER = "x-fixture-publication";
export const PUBLICATIONS_PATH = "/__publications";
const MAX_PINNED = 64;
const SIGNATURE_CATEGORIES = ["tap_intercepted", "element_disabled", "no_transition", "element_missing", "not_visible", "http_error", "transport_failed", "script_error"];

export interface Criteria {
    origin: string;
    start: string;
    spec: Spec;
    test_id: string;
    configs: readonly ConfigId[];
    pinned_assets: readonly string[];
    signature: { step_index: number; category: string; transition_occurred: boolean };
}
export type AcceptanceState = { mode: "ordinary" } | { mode: "acceptance"; criteria: Criteria } | { mode: "unavailable" };

const KEYS = ["origin", "start", "spec", "spec_digest", "configs", "pinned_assets", "reproduction_signature"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const uniqueList = (v: unknown, ok: (x: unknown) => boolean, max: number): v is string[] =>
    Array.isArray(v) && v.length > 0 && v.length <= max && v.every(ok) && new Set(v).size === v.length;

/** Validates the criteria document; null when anything is missing, extra or inconsistent. */
export function parseCriteria(doc: unknown): Criteria | null {
    if (!isObj(doc) || !exactKeys(doc, KEYS)) return null;
    const target = validateTarget(doc.origin, doc.start);
    const spec = validateSpec(doc.spec);
    if (!target.ok || !spec.ok) return null;
    const first = spec.value.steps[0];
    if (first.op !== "goto" || first.path !== target.value.start) return null;
    const { test_id } = specDigest(spec.value);
    if (doc.spec_digest !== test_id) return null;
    if (!uniqueList(doc.configs, c => typeof c === "string" && Object.hasOwn(CONFIGS, c), 2)) return null;
    if (!uniqueList(doc.pinned_assets, validPath, MAX_PINNED)) return null;
    const sig = doc.reproduction_signature;
    if (!isObj(sig) || !exactKeys(sig, ["step_index", "category", "transition_occurred"])) return null;
    const step = sig.step_index;
    if (!Number.isInteger(step) || (step as number) < 0 || (step as number) >= spec.value.steps.length) return null;
    if (!SIGNATURE_CATEGORIES.includes(sig.category as string) || typeof sig.transition_occurred !== "boolean") return null;
    return {
        origin: target.value.origin, start: target.value.start, spec: spec.value, test_id,
        configs: doc.configs as ConfigId[], pinned_assets: doc.pinned_assets,
        signature: { step_index: step as number, category: sig.category as string, transition_occurred: sig.transition_occurred },
    };
}

function deepFreeze<T>(v: T): T {
    if (typeof v === "object" && v !== null && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v)) deepFreeze(x); }
    return v;
}

/** Called once at startup. */
export function loadAcceptance(env: NodeJS.ProcessEnv = process.env, read: (file: string) => string = f => readFileSync(f, "utf8")): AcceptanceState {
    const file = env[ACCEPTANCE_ENV];
    if (file === undefined) return { mode: "ordinary" };
    try {
        const criteria = parseCriteria(JSON.parse(read(file)));
        return criteria ? deepFreeze({ mode: "acceptance", criteria }) : { mode: "unavailable" };
    } catch {
        return { mode: "unavailable" };
    }
}
