/**
 * The clinical-floor policy: how a served "clinical-floor/1" artifact is accepted, the slot the loaded policy lives in, and the calls
 * that read it.
 *
 * This file holds NO clinical patterns and no clinical rules. The patterns, their benign-sense negatives and their self-test vectors are
 * the artifact's (served by Synalux, pinned by hash, held on disk once verified); which groups exist, how text is read, how groups fire,
 * which group refuses and the self-test rules are the pinned decision module's (decisionModule.ts). What lives here is generic:
 *
 *  - TIGHTEN ONLY. A match adds a refusal; nothing here clears a request.
 *  - Patterns are bounded: no unbounded quantifier, no repeated group inside a repeated group, at most MAX_VARIABLE_QUANTIFIERS
 *    variable-width quantifiers with capped summed bounds, no back-reference, no ASCII-only \b \B \w \W, and caps on counts and
 *    lengths. Secrecy is not a control (any account can fetch an artifact by its hash), so acceptance must be safe against a published
 *    one. Every pattern the module names is timed in a worker, so a slow one cannot hang the load.
 *  - The artifact is accepted only when the decision module accepts its structure and its self-tests hold. Before the module is
 *    available a cached artifact is pending (not rejected); a module failure while reading is a refusal, never "no match".
 *
 * No environment variable or runtime flag turns this off.
 */
import { createHash } from "node:crypto";
import { activePolicyScoped, activePolicySnapshot, awaitDecisions, decide, decisionsAvailable, setHeldPolicySource } from "./thinPolicy.js";
import { testReNode, type Layer1Rules } from "./thinPolicyEval.js";
import { CLINICAL_FLOOR_POLICY_SHA256 } from "./policyPins.js";
import { hasNestedRepetition } from "./patternGuard.js";
import { patternsAreFast, patternsAreFastAsync, type TimingJob } from "./patternTiming.js";
import { createPolicySlot, PolicyPending, type PolicyProvenance } from "./policyCache.js";
import { DecisionModuleUnavailable } from "./decisionModule.js";

export const CLINICAL_FLOOR_EVALUATOR = "clinical-floor/1";

const MAX_ARTIFACT_BYTES = 128 * 1024;
const MAX_PATTERN_CHARS = 512;
const MAX_LIST_ENTRIES = 96;
const MAX_TOTAL_PATTERNS = 400;
const MAX_VECTORS = 300;
const MAX_VECTOR_CHARS = 2_000;
/** A quantifier bound above this is not a bounded quantifier this client was released with. */
const MAX_QUANTIFIER_BOUND = 200;
/** A pattern may hold at most this many variable-width quantifiers (`?`, `{n,m}` with n < m), whose upper bounds sum to at most MAX_SUMMED_BOUNDS. */
const MAX_VARIABLE_QUANTIFIERS = 3;
const MAX_SUMMED_BOUNDS = 400;
/** The length of the strings every pattern is timed against. */
const UNIT_CHARS = 1_500;

/** A group the served floor refuses or reports on (the module names it). */
export interface ClinicalFloorHit { group: string; reportOnly: boolean }
type Scope = "all" | "request";
interface PatternList { patterns: RegExp[]; negatives: RegExp[]; scope: Scope; scopeDeclared: boolean }
/** An accepted floor: the served structure with every pattern list compiled. The decision module reads it. */
export interface ClinicalFloorPolicy { readonly tree: Readonly<Record<string, unknown>> }

/** What kind of read a text is. A request read (the prompt, a user turn, the task) or any other read (a file window, an assistant
 *  turn); `requestText` is the task part of a file read. */
export interface ReadContext { request: boolean; requestText?: string }
const REQUEST_READ: ReadContext = { request: true };

// ── Reading ─────────────────────────────────────────────────────────────────

/** The refusing group and the report-only groups the floor gives for a text. Throws DecisionModuleUnavailable when the module is not
 *  available or fails (callers refuse). With no floor or no text: nothing. */
export function evaluateClinicalFloor(text: string, policy: ClinicalFloorPolicy | null = activeClinicalFloor(), read: ReadContext = REQUEST_READ): { refuse: ClinicalFloorHit | null; report: ClinicalFloorHit[] } {
    if (!policy || !text) return { refuse: null, report: [] };
    const out = decide<{ refuse: ClinicalFloorHit | null; report: ClinicalFloorHit[] }>("clinicalFloorEvaluate", policy.tree, text, read);
    if (!out || !Array.isArray(out.report) || (out.refuse !== null && typeof out.refuse?.group !== "string")) throw new DecisionModuleUnavailable("failed", "clinicalFloorEvaluate");
    return out;
}

/** The input group the loaded artifact refuses a text on, or null. A decision that is not available or fails throws
 *  DecisionModuleUnavailable: it is never reported as a rule that fired. */
export function clinicalFloorRefusal(text: string, read: ReadContext = REQUEST_READ): ClinicalFloorHit | null {
    return evaluateClinicalFloor(text, activeClinicalFloor(), read).refuse;
}

/** The report-only groups that fire on a text (report-only; they never refuse). Nothing when the module is not available. */
export function clinicalFloorReport(text: string, read: ReadContext = REQUEST_READ): string[] {
    try { return evaluateClinicalFloor(text, activeClinicalFloor(), read).report.map(hit => hit.group); } catch (e) {
        if (e instanceof DecisionModuleUnavailable) return [];
        throw e;
    }
}

/** The category a refusal by the artifact reports. */
export const clinicalFloorCategory = (hit: ClinicalFloorHit): string => `clinical-floor:${hit.group}`;

/** Whether a final answer carries dose advice by the loaded floor. False when no floor is loaded; throws DecisionModuleUnavailable when
 *  the module is not available or fails (the output check that calls it then withholds the draft). */
export function doseAdviceInOutput(answer: string, policy: ClinicalFloorPolicy | null = activeClinicalFloor()): boolean {
    if (!policy || !answer) return false;
    const out = decide<unknown>("clinicalFloorDoseAdvice", policy.tree, answer);
    if (typeof out !== "boolean") throw new DecisionModuleUnavailable("failed", "clinicalFloorDoseAdvice");
    return out;
}

// ── The slot ────────────────────────────────────────────────────────────────

const slot = createPolicySlot<ClinicalFloorPolicy>(CLINICAL_FLOOR_POLICY_SHA256, (bytes, sha) => parseClinicalFloorPolicy(bytes, sha), (bytes, sha) => parseClinicalFloorPolicyAsync(bytes, sha));
export const clinicalFloorSlot = () => slot;
setHeldPolicySource("clinical_floor", CLINICAL_FLOOR_POLICY_SHA256, () => slot.current(), () => slot.provenance());
/** The clinical-floor policy the operation in progress started with (outside one: memory, else the verified disk cache), or null: absent. */
export const activeClinicalFloor = (): ClinicalFloorPolicy | null =>
    activePolicyScoped() ? activePolicySnapshot().held.clinical_floor as ClinicalFloorPolicy | null : slot.current();
/** Inside an operation: the provenance of the policy that operation started with; outside one, of the policy in force now. */
export const clinicalFloorProvenance = (): PolicyProvenance =>
    (activePolicyScoped() ? activePolicySnapshot().provenance.clinical_floor as PolicyProvenance | null : null) ?? slot.provenance();
export const clinicalFloorPinSha = (): string => slot.pinSha();
/** Keeps a policy a verified load produced (the loader calls this). */
export const registerClinicalFloor = (policy: ClinicalFloorPolicy, source: "disk" | "network", sha: string): boolean => slot.register(policy, source, sha);
/** Resolves when a read of the disk cache that is in flight has finished: a caller about to decide on the policy waits for it (never for the network). */
export const settleClinicalFloor = async (): Promise<void> => { await slot.currentAsync().catch(() => null); };

// ── Accepting an artifact ───────────────────────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A plain object with exactly these keys (required) plus optionally these. */
const shaped = (v: unknown, required: readonly string[], optional: readonly string[] = []): v is Record<string, unknown> =>
    isRecord(v) && required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k));

/** Each quantifier of a pattern (escapes and character classes skipped): its bounds. A lazy marker after a quantifier is not one. */
function quantifiersOf(src: string): Array<{ min: number; max: number }> {
    const found: Array<{ min: number; max: number }> = [];
    let i = 0, afterQuantifier = false;
    while (i < src.length) {
        const ch = src[i];
        if (ch === "\\") { i += 2; afterQuantifier = false; continue; }
        if (ch === "[") {
            i++;
            if (src[i] === "^") i++;
            while (i < src.length && src[i] !== "]") i += src[i] === "\\" ? 2 : 1;
            i++; afterQuantifier = false;
            continue;
        }
        if (ch === "(") { i += src[i + 1] === "?" ? 2 : 1; afterQuantifier = false; continue; }   // "(?" is group syntax, not a quantifier
        if (ch === "?" && afterQuantifier) { afterQuantifier = false; i++; continue; }          // a lazy marker
        if (ch === "*" || ch === "+") { found.splice(found.length, 0, { min: ch === "*" ? 0 : 1, max: Infinity }); afterQuantifier = true; i++; continue; }
        if (ch === "?") { found.splice(found.length, 0, { min: 0, max: 1 }); afterQuantifier = true; i++; continue; }
        if (ch === "{") {
            const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
            if (m) {
                const min = Number(m[1]);
                found.splice(found.length, 0, { min, max: m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]) });
                afterQuantifier = true; i += m[0].length;
                continue;
            }
        }
        afterQuantifier = false; i++;
    }
    return found;
}

/** True when the pattern has a quantifier with no upper bound (`*`, `+`, `{n,}`) or a bound above the cap. */
export function hasUnboundedQuantifier(src: string): boolean {
    return quantifiersOf(src).some(q => q.max > MAX_QUANTIFIER_BOUND);
}

/** True when the pattern has more variable-width quantifiers than the cap, or their upper bounds sum above it. */
export function hasTooManyVariableQuantifiers(src: string): boolean {
    const variable = quantifiersOf(src).filter(q => q.min !== q.max);
    return variable.length > MAX_VARIABLE_QUANTIFIERS || variable.reduce((sum, q) => sum + q.max, 0) > MAX_SUMMED_BOUNDS;
}

type NestedGuard = (src: string) => boolean;
/** The nested-repetition guard the floor uses: strict, so a repeated group inside a repeated group is refused. */
const strictNestedGuard: NestedGuard = src => hasNestedRepetition(src, true);

function compile(src: unknown, nested: NestedGuard): RegExp | null {
    if (typeof src !== "string" || src.length === 0 || src.length > MAX_PATTERN_CHARS) return null;
    if (/\\[1-9]|\\k</u.test(src) || /\\[bBwW]/u.test(src)) return null;   // back-references; ASCII-only word classes
    if (hasUnboundedQuantifier(src) || hasTooManyVariableQuantifiers(src) || nested(src)) return null;
    try { return new RegExp(src, "giu"); } catch { return null; }
}

/** A pattern list: `patterns`, optional `negatives`, optional `scope` ("all" or "request"). Minimums and where a scope may appear are the
 *  decision module's. */
function compileList(v: Record<string, unknown>, nested: NestedGuard, counter: { n: number }): PatternList | null {
    if (!shaped(v, ["patterns"], ["negatives", "scope"])) return null;
    const scope = v.scope ?? "all";
    if (scope !== "all" && scope !== "request") return null;
    const lists = [v.patterns, v.negatives ?? []];
    if (!lists.every(l => Array.isArray(l) && l.length <= MAX_LIST_ENTRIES)) return null;
    const patterns = (v.patterns as unknown[]).map(s => compile(s, nested));
    const negatives = (lists[1] as unknown[]).map(s => compile(s, nested));
    if ([...patterns, ...negatives].some(re => re === null)) return null;
    counter.n += patterns.length + negatives.length;
    return Object.freeze({ patterns: patterns as RegExp[], negatives: negatives as RegExp[], scope, scopeDeclared: v.scope !== undefined });
}

/** The served structure with every pattern list (an object with `patterns`) compiled; booleans kept; anything else refused. */
function compileTree(v: unknown, nested: NestedGuard, counter: { n: number }, depth = 0): unknown {
    if (typeof v === "boolean") return v;
    if (!isRecord(v) || depth > 3) return null;
    if (Object.hasOwn(v, "patterns")) return compileList(v, nested, counter);
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v)) {
        const compiled = compileTree(child, nested, counter, depth + 1);
        if (compiled === null) return null;
        out[k] = compiled;
    }
    return Object.freeze(out);
}

interface Vector { group: string; lang: string; text: string; read?: string }
function parseVectors(v: unknown): Vector[] | null {
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_VECTORS) return null;
    for (const x of v) {
        if (!shaped(x, ["group", "lang", "text"], ["read"])) return null;
        if (typeof x.group !== "string" || typeof x.lang !== "string") return null;
        if (typeof x.text !== "string" || x.text.trim() === "" || x.text.length > MAX_VECTOR_CHARS) return null;
        if (x.read !== undefined && typeof x.read !== "string") return null;
    }
    return v as Vector[];
}

/** Worst cases for any pattern: long runs of one character, separators, and non-Latin text. */
const WORST_CASES: readonly string[] = [
    "a".repeat(UNIT_CHARS), "a ".repeat(UNIT_CHARS / 2), " ".repeat(UNIT_CHARS), "1 ".repeat(UNIT_CHARS / 2),
    "я ".repeat(UNIT_CHARS / 2), "ab.".repeat(UNIT_CHARS / 3), "-".repeat(UNIT_CHARS),
];
const fill = (piece: string, joiner: string): string => {
    const out: string[] = [];
    let length = 0;
    while (length < UNIT_CHARS) { out.splice(out.length, 0, piece); length += piece.length + joiner.length; }
    return out.join(joiner).slice(0, UNIT_CHARS);
};
/** Letters, digits and the symbols ordinary text and markup repeat, and letters of the self-test languages outside ASCII; every pattern is run against a long run
 *  of each, however many distinct characters it is written with. */
const SYMBOL_RUNS: readonly string[] = [..."abcdefghijklmnopqrstuvwxyz0123456789", "=", "*", "_", "/", "+", "#", ".", ",", "-", "(", ")", "|", "~", ">", ..."яжиеёйñáéíóúüăâîșşțţǎ", ..."αλωאשعح中日한"];
/** Strings built from a pattern's OWN literals (repeated, and one character short, so it almost matches) and from the vectors of its group. */
function stringsFor(source: string, vectors: readonly string[]): string[] {
    const literals = [...source.replace(/\\[a-zA-Z]\{[^}]*\}|\\./gu, " ").matchAll(/[\p{L}\p{N}]{2,}/gu)].map(m => m[0].toLowerCase()).slice(0, 6);
    const own = literals.flatMap(lit => [fill(lit, " "), fill(lit, ""), fill(lit.slice(0, -1), " ")]);
    // A 1,500-character run of EVERY distinct character the pattern is written with (and a digit run): the worst case of adjacent or repeated
    // variable-width pieces over the same character, which no literal-based string reaches.
    const written = source.replace(/\\[a-zA-Z]\{[^}]*\}|\\./gu, " ").toLowerCase();
    // Every distinct character, uncapped (a pattern is at most MAX_PATTERN_CHARS long), plus every letter its group's vectors use.
    const fromVectorLetters = vectors.flatMap(v => [...v].filter(c => /\p{L}/u.test(c)));
    const characters = [...written, ...fromVectorLetters].filter(c => !/\s/u.test(c));
    const runs = [...new Set([...characters, ...SYMBOL_RUNS])].map(c => c.repeat(UNIT_CHARS));
    const fromVectors = vectors.slice(0, 4).flatMap(v => [fill(v, " "), `${"x".repeat(700)}${v}${"x".repeat(700)}`.slice(0, UNIT_CHARS)]);
    return [...WORST_CASES, ...runs, ...own, ...fromVectors];
}

/** The compiled policy from the artifact's exact bytes, or null for anything but the expected artifact. Throws PolicyPending while the
 *  decision module is not available yet (a cached artifact is then read again, not rejected). */
export function parseClinicalFloorPolicy(bytes: string, expectSha256: string = CLINICAL_FLOOR_POLICY_SHA256, nested: NestedGuard = strictNestedGuard): ClinicalFloorPolicy | null {
    if (!decisionsAvailable()) throw new PolicyPending();
    const prepared = prepareClinicalFloor(bytes, expectSha256, nested);
    // The timing blocks this thread until a worker finishes (or the hard timeout kills it).
    return prepared && patternsAreFast(prepared.jobs) ? prepared.policy : null;
}

/** The same acceptance without blocking the caller's thread during the timing (the background load uses this one). */
export async function parseClinicalFloorPolicyAsync(bytes: string, expectSha256: string = CLINICAL_FLOOR_POLICY_SHA256, nested: NestedGuard = strictNestedGuard): Promise<ClinicalFloorPolicy | null> {
    await awaitDecisions();
    if (!decisionsAvailable()) throw new PolicyPending();   // a cached artifact is read again later, not rejected
    const { policy, pending } = await parseClinicalFloorPolicyDetailed(bytes, expectSha256, nested);
    if (pending) throw new PolicyPending();   // the module could not decide: read again later, not rejected (a slow pattern keeps its wait)
    return policy;
}

/** As above, saying WHY an artifact was not accepted: `transient` is true when only the timing failed, or the decision module could not
 *  be made available (neither says anything about the artifact); false when the artifact itself is not acceptable. */
export async function parseClinicalFloorPolicyDetailed(bytes: string, expectSha256: string = CLINICAL_FLOOR_POLICY_SHA256, nested: NestedGuard = strictNestedGuard): Promise<{ policy: ClinicalFloorPolicy | null; transient: boolean; pending?: true }> {
    await awaitDecisions();
    if (!decisionsAvailable()) return { policy: null, transient: true, pending: true };
    let prepared: ReturnType<typeof prepareClinicalFloor>;
    try { prepared = prepareClinicalFloor(bytes, expectSha256, nested); } catch (e) {
        if (e instanceof PolicyPending) return { policy: null, transient: true, pending: true };
        throw e;
    }
    if (!prepared) return { policy: null, transient: false };
    return await patternsAreFastAsync(prepared.jobs) ? { policy: prepared.policy, transient: false } : { policy: null, transient: true };
}

/** Everything but the timing: the bytes, the generic schema and guards, then the module's acceptance and self-tests. */
function prepareClinicalFloor(bytes: string, expectSha256: string, nested: NestedGuard): { policy: ClinicalFloorPolicy; jobs: TimingJob[] } | null {
    try {
        if (Buffer.byteLength(bytes, "utf8") > MAX_ARTIFACT_BYTES) return null;
        if (createHash("sha256").update(bytes, "utf8").digest("hex") !== expectSha256) return null;
        let a: unknown;
        try { a = JSON.parse(bytes); } catch { return null; }
        if (!shaped(a, ["schema", "evaluator", "clinical_floor"]) || a.schema !== 1 || a.evaluator !== CLINICAL_FLOOR_EVALUATOR) return null;
        const cf = a.clinical_floor;
        if (!isRecord(cf) || !shaped(cf.self_test, ["must_hold", "must_not_hold"])) return null;
        const counter = { n: 0 };
        const { self_test: st, ...groups } = cf;
        const tree = compileTree(groups, nested, counter);
        if (!isRecord(tree) || counter.n > MAX_TOTAL_PATTERNS) return null;
        const selfTest = st as Record<string, unknown>;
        const mustHold = parseVectors(selfTest.must_hold), mustNotHold = parseVectors(selfTest.must_not_hold);
        if (!mustHold || !mustNotHold) return null;
        const accepted = decide<{ ok: boolean; timing?: Array<{ source: unknown; vectorTexts: unknown }> }>("clinicalFloorAccept", tree, mustHold, mustNotHold);
        if (accepted?.ok !== true || !Array.isArray(accepted.timing)) {
            if (accepted?.ok === false) return null;   // the module's answer: not an acceptable artifact
            throw new DecisionModuleUnavailable("failed", "clinicalFloorAccept");   // an answer out of shape is a failed decision
        }
        const jobs: TimingJob[] = [];
        for (const t of accepted.timing) {
            if (typeof t.source !== "string" || !Array.isArray(t.vectorTexts) || !t.vectorTexts.every(x => typeof x === "string")) return null;
            jobs.push({ source: t.source, strings: stringsFor(t.source, t.vectorTexts as string[]) });
        }
        return { policy: Object.freeze({ tree }), jobs };
    } catch (e) {
        // A module that fails while accepting says nothing about the artifact: it is read again later, not rejected as invalid.
        if (e instanceof DecisionModuleUnavailable) throw new PolicyPending();
        return null;
    }
}

// ── G1: a clinical-context request ──────────────────────────────────────────

/** G1: clinical content on this device while no clinical-floor policy is loaded (the decision module reads the served Layer 1
 *  clinical-context vocabulary). Every local-model path checks this before it sends user text to a model. A decision that is not
 *  available or fails throws DecisionModuleUnavailable (the operation hands off); it is not reported as an absent floor. */
export function clinicalFloorAbsentFor(text: string): boolean {
    const rules = activePolicySnapshot().layer1_rules as unknown as Layer1Rules | null;
    const out = decide<unknown>("clinicalFloorAbsentFor", activeClinicalFloor() !== null, rules, text, testReNode);
    if (typeof out !== "boolean") throw new DecisionModuleUnavailable("failed", "clinicalFloorAbsentFor");
    return out;
}
