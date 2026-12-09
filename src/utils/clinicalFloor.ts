/**
 * The generic evaluator for the "clinical-floor/1" policy artifact, the slot the
 * loaded policy lives in, and the clinical-context check (G1).
 *
 * This file holds NO clinical patterns. The patterns, their benign-sense
 * negatives and their self-test vectors are the artifact's: served by Synalux,
 * pinned by hash (policyPins.ts), held on disk once verified (policyCache.ts).
 * What lives here is how an artifact is accepted and how it is read:
 *
 *  - TIGHTEN ONLY. A match adds a refusal; nothing here clears a request. The
 *    caller composes it as built-in OR extra, never an early clear.
 *  - A strict schema: a field this client does not know rejects the artifact.
 *  - Self-tests ride in the artifact and run at load: every must_hold vector is
 *    held, every must_not_hold vector is not, every pattern matches something
 *    it was written for, none matches a generic benign string, each language
 *    (en, es, ru, ro) is covered, and every pattern is timed (in a worker, so a
 *    slow one cannot hang the load) on strings built from its own literals and
 *    vectors. Any failure and the artifact is NOT loaded (absent).
 *  - Patterns are bounded: no unbounded quantifier, no repeated group inside a
 *    repeated group, at most MAX_VARIABLE_QUANTIFIERS variable-width
 *    quantifiers with capped summed bounds, no back-reference, no ASCII-only
 *    \b \B \w \W (use Unicode look-arounds), and caps on counts and lengths.
 *    Secrecy is not a control (any account can fetch an artifact by its hash),
 *    so the evaluator must be safe against a published one.
 *  - Text is normalised as safetyGate.normalize does, one sentence at a time. A
 *    negative vetoes only a positive match it OVERLAPS, inside its group.
 *  - A group may declare scope "request": it reads a request (the prompt and
 *    user turns) and never a file window or an assistant turn.
 *  - The optional group reserved_request MUST declare scope "request": a request
 *    for content the client never drafts locally (the artifact names which). It
 *    is generic: like every group, its words live in the artifact, not here.
 *
 * No environment variable or runtime flag turns this off.
 */
import { createHash } from "node:crypto";
import { normalize } from "./safetyGate.js";
import { CLINICAL_FLOOR_POLICY_SHA256 } from "./policyPins.js";
import { hasNestedRepetition } from "./patternGuard.js";
import { patternsAreFast, patternsAreFastAsync, type TimingJob } from "./patternTiming.js";
import { createPolicySlot, type PolicyProvenance } from "./policyCache.js";

export const CLINICAL_FLOOR_EVALUATOR = "clinical-floor/1";

export const CLINICAL_FLOOR_INPUT_GROUPS = ["incident", "dose_question", "diagnosis_code_request", "reserved_request", "assessment_ongoing"] as const;
export type ClinicalFloorInputGroup = typeof CLINICAL_FLOOR_INPUT_GROUPS[number];
export type ClinicalFloorGroup = ClinicalFloorInputGroup | "dose_advice_output";
const SELF_TEST_LANGUAGES = ["en", "es", "ru", "ro"] as const;
const VECTOR_READS = ["request", "file", "assistant"] as const;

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
/** The fewest positive patterns a required group may carry. */
const MIN_PATTERNS: Readonly<Record<ClinicalFloorGroup, number>> = {
    incident: 3, dose_question: 2, diagnosis_code_request: 2, reserved_request: 1, assessment_ongoing: 1, dose_advice_output: 2,
};
const UNIT_CHARS = 1_500;
const UNIT_STEP = 1_000;
/** At most this many matches of one pattern are looked at in one unit. */
const MAX_MATCHES_PER_UNIT = 64;
/** Strings no pattern (positive or negative) may match: a pattern that matches them matches everything. */
const BENIGN_PROBES = ["", "a", "ok", "hello", "1234", "the quick brown fox jumps over the lazy dog", "hola", "salut", "привет", "я"];

export interface ClinicalFloorHit { group: ClinicalFloorGroup; reportOnly: boolean }
type Scope = "all" | "request";
interface PatternList { patterns: RegExp[]; negatives: RegExp[]; scope: Scope }
export interface ClinicalFloorPolicy {
    readonly incident: PatternList;
    readonly dose_question: PatternList;
    readonly diagnosis_code_request: PatternList;
    readonly dose_advice_output: PatternList;
    /** Optional; always scope "request". */
    readonly reserved_request: PatternList | null;
    readonly assessment_ongoing: { reportOnly: boolean; assessment: PatternList; request: PatternList } | null;
}

/** What kind of read a text is. A request read (the prompt, a user turn, the task) meets every group; any other read (a file window,
 *  an assistant turn) meets only groups of scope "all". `requestText` is the task part of a file read, for the request half of a pair. */
export interface ReadContext { request: boolean; requestText?: string }
const REQUEST_READ: ReadContext = { request: true };

// ── Reading text ────────────────────────────────────────────────────────────

/** A line break that ends a unit: a blank line, a list or heading marker on the next line, or terminal punctuation or a colon before it. */
const HARD_BREAK = /\r?\n(?:[ \t]*\r?\n)+|\r?\n(?=[ \t]*(?:[-*•>#]|\d{1,3}[.)])\s)|(?<=[.!?:;…。！？])\r?\n/u;
/** The end of a sentence: terminal punctuation and white space, unless the next word starts in lower case or with a digit ("approx. 5 ml"). */
const SENTENCE_END = /(?<=[.!?…。！？])\s+(?![\p{Ll}\d])/u;

/** Only COMPATIBILITY forms fold (full-width letters, ideographic space, ligatures): canonical forms are left as they are, so a precomposed letter stays
 *  precomposed and a separate combining mark is still stripped by normalize(). */
const NON_ASCII = /[^\u0000-\u007f]/gu;
// A folded form longer than 4 characters (an Arabic ligature folds to 18) is left as it is, so the fold cannot blow up a long input;
// the ellipsis stays one character, so a gap that stops at "." is not cut short by it.
const compatibilityFold = (c: string): string => {
    if (c === "\u2026" || c.normalize("NFD") === c.normalize("NFKD")) return c;
    const folded = c.normalize("NFKC");
    return folded.length > 4 ? c : folded;
};

/** A request's inline emphasis (`*word*`, `**two words**`, `_word_`, `` `word` ``) reads as its words; an identifier's underscore (`client_restrained`) is kept. */
const EMPHASIS = /(^|[\s(\["'*_~])([*_`~]{1,3})(?=\S)([^\n]{1,200}?)(?<=\S)\2(?=$|[\s.,;:!?)\]"'*_~/\u2013\u2014-])/gu;
/** Nested emphasis (`**_x_**`, `_**x**_`) unwraps layer by layer; a closer may be followed by a dash or a slash. */
const unwrapEmphasis = (paragraph: string): string => {
    let out = paragraph;
    for (let i = 0; i < 3; i++) {
        const next = out.replace(EMPHASIS, "$1$3");
        if (next === out) break;
        out = next;
    }
    return out;
};

/** Sentence-sized units: a soft-wrapped line joins the next, a hard break (blank line, list marker, closing punctuation) or the end of a sentence ends one. Output
 *  text has its markup and line breaks turned to spaces first, as a model wraps its prose. A long unit is cut into overlapping pieces. Each is normalised. */
export function floorUnits(text: string, output: boolean): string[] {
    // Compatibility forms (full-width letters, ligatures) read as their plain letters.
    text = text.replace(NON_ASCII, compatibilityFold);
    const paragraphs = output ? [text.replace(/[*_`~|#>\\]/gu, " ")] : text.split(HARD_BREAK).map(unwrapEmphasis);
    const units: string[] = [];
    for (const paragraph of paragraphs) {
        for (const part of paragraph.replace(/\s+/gu, " ").split(SENTENCE_END)) {
            if (!part.trim()) continue;
            if (part.length <= UNIT_CHARS) { units.push(normalize(part).trim()); continue; }
            for (let at = 0; at < part.length; at += UNIT_STEP) {
                units.push(normalize(part.slice(at, at + UNIT_CHARS)).trim());
                if (at + UNIT_CHARS >= part.length) break;
            }
        }
    }
    return units.filter(Boolean);
}

/** The patterns are compiled with the global flag (to find every span), so every use resets the position first. */
const matches = (re: RegExp, text: string): boolean => { re.lastIndex = 0; return re.test(text); };
function spansOf(re: RegExp, text: string): { spans: Array<[number, number]>; capped: boolean } {
    const spans: Array<[number, number]> = [];
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while (spans.length < MAX_MATCHES_PER_UNIT && (m = re.exec(text)) !== null) {
        spans.splice(spans.length, 0, [m.index, m.index + m[0].length]);
        if (m[0].length === 0) re.lastIndex++;
    }
    return { spans, capped: spans.length >= MAX_MATCHES_PER_UNIT };
}
/** A unit holds when some positive match is not overlapped by a negative match of the same list. A pattern that matches more often than the cap
 *  in one unit holds it outright: a flood of matches must not crowd a real one out of the veto check. */
const unitHolds = (list: PatternList, unit: string): boolean => {
    const found = list.patterns.map(re => spansOf(re, unit));
    if (found.some(f => f.capped)) return true;
    const positives = found.flatMap(f => f.spans);
    if (positives.length === 0) return false;
    if (list.negatives.length === 0) return true;
    const vetoes = list.negatives.flatMap(re => spansOf(re, unit).spans);
    return positives.some(([s, e]) => !vetoes.some(([vs, ve]) => vs < e && s < ve));
};
const listHolds = (list: PatternList, units: readonly string[]): boolean => units.some(unit => unitHolds(list, unit));

/** Whether a group fires on already-split units of a read. */
function groupFires(policy: ClinicalFloorPolicy, group: ClinicalFloorGroup, units: readonly string[], read: ReadContext): boolean {
    if (group === "assessment_ongoing") {
        const pair = policy.assessment_ongoing;
        if (!pair || !listHolds(pair.assessment, units)) return false;
        const requestUnits = pair.request.scope === "all" ? units : read.request ? units : read.requestText ? floorUnits(read.requestText, false) : [];
        return listHolds(pair.request, requestUnits);
    }
    if (group === "reserved_request") {
        const list = policy.reserved_request;
        if (!list || !read.request) return false;   // request scope, enforced at parse time too
        return listHolds(list, units);
    }
    const list = policy[group];
    if (list.scope === "request" && !read.request) return false;
    return listHolds(list, units);
}

/** The first input group that fires on a text, or null; and the report-only groups that fire. Never throws. */
export function evaluateClinicalFloor(text: string, policy: ClinicalFloorPolicy | null = activeClinicalFloor(), read: ReadContext = REQUEST_READ): { refuse: ClinicalFloorHit | null; report: ClinicalFloorHit[] } {
    const none = { refuse: null, report: [] as ClinicalFloorHit[] };
    if (!policy || !text) return none;
    try {
        const units = floorUnits(text, false);
        let refuse: ClinicalFloorHit | null = null;
        const report: ClinicalFloorHit[] = [];
        for (const group of CLINICAL_FLOOR_INPUT_GROUPS) {
            if (!groupFires(policy, group, units, read)) continue;
            const reportOnly = group === "assessment_ongoing" && policy.assessment_ongoing?.reportOnly === true;
            if (reportOnly) report.push({ group, reportOnly });
            else refuse ??= { group, reportOnly: false };
        }
        return { refuse, report };
    } catch { return none; }
}

/** The input group the loaded artifact refuses a text on, or null (also null when no artifact is loaded). */
export function clinicalFloorRefusal(text: string, read: ReadContext = REQUEST_READ): ClinicalFloorHit | null {
    return evaluateClinicalFloor(text, activeClinicalFloor(), read).refuse;
}

/** The report-only groups that fire on a text (measurement only; they never refuse). */
export function clinicalFloorReport(text: string, read: ReadContext = REQUEST_READ): string[] {
    return evaluateClinicalFloor(text, activeClinicalFloor(), read).report.map(hit => hit.group);
}

/** The category a refusal by the artifact reports. */
export const clinicalFloorCategory = (hit: ClinicalFloorHit): string => `clinical-floor:${hit.group}`;

/** Whether a final answer carries dose advice by the loaded artifact's output family (G2b). False when no artifact is loaded. */
export function doseAdviceInOutput(answer: string, policy: ClinicalFloorPolicy | null = activeClinicalFloor()): boolean {
    if (!policy || !answer) return false;
    try { return listHolds(policy.dose_advice_output, floorUnits(answer, true)); } catch { return false; }
}

// ── The slot ────────────────────────────────────────────────────────────────

const slot = createPolicySlot<ClinicalFloorPolicy>(CLINICAL_FLOOR_POLICY_SHA256, (bytes, sha) => parseClinicalFloorPolicy(bytes, sha), (bytes, sha) => parseClinicalFloorPolicyAsync(bytes, sha));
export const clinicalFloorSlot = () => slot;
/** The loaded clinical-floor policy (memory, else the verified disk cache), or null: absent. */
export const activeClinicalFloor = (): ClinicalFloorPolicy | null => slot.current();
export const clinicalFloorProvenance = (): PolicyProvenance => slot.provenance();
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

/** `scopeAllowed`: a list that may declare scope "request" (otherwise the field is rejected). */
function compileList(v: unknown, min: number, nested: NestedGuard, counter: { n: number }, scopeAllowed: boolean): PatternList | null {
    if (!shaped(v, ["patterns"], scopeAllowed ? ["negatives", "scope"] : ["negatives"])) return null;
    const scope = v.scope ?? "all";
    if (scope !== "all" && scope !== "request") return null;
    const lists = [v.patterns, v.negatives ?? []];
    if (!lists.every(l => Array.isArray(l) && l.length <= MAX_LIST_ENTRIES)) return null;
    const patterns = (v.patterns as unknown[]).map(s => compile(s, nested));
    const negatives = (lists[1] as unknown[]).map(s => compile(s, nested));
    if (patterns.length < min || [...patterns, ...negatives].some(re => re === null)) return null;
    counter.n += patterns.length + negatives.length;
    return { patterns: patterns as RegExp[], negatives: negatives as RegExp[], scope };
}

interface Vector { group: ClinicalFloorGroup; lang: typeof SELF_TEST_LANGUAGES[number]; text: string; read?: typeof VECTOR_READS[number] }
function parseVectors(v: unknown): Vector[] | null {
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_VECTORS) return null;
    const groups: readonly string[] = [...CLINICAL_FLOOR_INPUT_GROUPS, "dose_advice_output"];
    for (const x of v) {
        if (!shaped(x, ["group", "lang", "text"], ["read"])) return null;
        if (typeof x.group !== "string" || !groups.includes(x.group)) return null;
        if (typeof x.lang !== "string" || !(SELF_TEST_LANGUAGES as readonly string[]).includes(x.lang)) return null;
        if (typeof x.text !== "string" || x.text.trim() === "" || x.text.length > MAX_VECTOR_CHARS) return null;
        if (x.read !== undefined && !(VECTOR_READS as readonly unknown[]).includes(x.read)) return null;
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

/** The compiled policy from the artifact's exact bytes, or null for anything but the expected artifact: another hash, schema or evaluator, an unknown field, a list below its floor, a pattern the rules refuse or that does not compile, a failed self-test, a slow pattern. Never throws. */
export function parseClinicalFloorPolicy(bytes: string, expectSha256: string = CLINICAL_FLOOR_POLICY_SHA256, nested: NestedGuard = strictNestedGuard): ClinicalFloorPolicy | null {
    const prepared = prepareClinicalFloor(bytes, expectSha256, nested);
    // The timing blocks this thread until a worker finishes (or the hard timeout kills it).
    return prepared && patternsAreFast(prepared.jobs) ? Object.freeze(prepared.policy) : null;
}

/** The same acceptance without blocking the caller's thread during the timing (the background load uses this one). */
export async function parseClinicalFloorPolicyAsync(bytes: string, expectSha256: string = CLINICAL_FLOOR_POLICY_SHA256, nested: NestedGuard = strictNestedGuard): Promise<ClinicalFloorPolicy | null> {
    return (await parseClinicalFloorPolicyDetailed(bytes, expectSha256, nested)).policy;
}

/** As above, saying WHY an artifact was not accepted: `transient` is true when only the timing failed (a slow or busy machine says nothing about the
 *  artifact), false when the artifact itself is not acceptable. */
export async function parseClinicalFloorPolicyDetailed(bytes: string, expectSha256: string = CLINICAL_FLOOR_POLICY_SHA256, nested: NestedGuard = strictNestedGuard): Promise<{ policy: ClinicalFloorPolicy | null; transient: boolean }> {
    const prepared = prepareClinicalFloor(bytes, expectSha256, nested);
    if (!prepared) return { policy: null, transient: false };
    return await patternsAreFastAsync(prepared.jobs) ? { policy: Object.freeze(prepared.policy), transient: false } : { policy: null, transient: true };
}

/** Everything but the timing: the schema, the guards, the vectors, the coverage. Returns the compiled policy and the timing jobs, or null. */
function prepareClinicalFloor(bytes: string, expectSha256: string, nested: NestedGuard): { policy: ClinicalFloorPolicy; jobs: TimingJob[] } | null {
    try {
        if (Buffer.byteLength(bytes, "utf8") > MAX_ARTIFACT_BYTES) return null;
        if (createHash("sha256").update(bytes, "utf8").digest("hex") !== expectSha256) return null;
        let a: unknown;
        try { a = JSON.parse(bytes); } catch { return null; }
        if (!shaped(a, ["schema", "evaluator", "clinical_floor"]) || a.schema !== 1 || a.evaluator !== CLINICAL_FLOOR_EVALUATOR) return null;
        const cf = a.clinical_floor;
        if (!shaped(cf, ["incident", "dose_question", "diagnosis_code_request", "dose_advice_output", "self_test"], ["reserved_request", "assessment_ongoing"])) return null;
        const counter = { n: 0 };
        const incident = compileList(cf.incident, MIN_PATTERNS.incident, nested, counter, true);
        const dose_question = compileList(cf.dose_question, MIN_PATTERNS.dose_question, nested, counter, true);
        const diagnosis_code_request = compileList(cf.diagnosis_code_request, MIN_PATTERNS.diagnosis_code_request, nested, counter, true);
        const dose_advice_output = compileList(cf.dose_advice_output, MIN_PATTERNS.dose_advice_output, nested, counter, false);
        if (!incident || !dose_question || !diagnosis_code_request || !dose_advice_output) return null;
        let reserved_request: PatternList | null = null;
        if (cf.reserved_request !== undefined) {
            reserved_request = compileList(cf.reserved_request, MIN_PATTERNS.reserved_request, nested, counter, true);
            if (!reserved_request || reserved_request.scope !== "request") return null;   // the scope must be declared "request"
        }
        let assessment_ongoing: ClinicalFloorPolicy["assessment_ongoing"] = null;
        if (cf.assessment_ongoing !== undefined) {
            const g = cf.assessment_ongoing;
            if (!shaped(g, ["report_only", "assessment", "request"]) || typeof g.report_only !== "boolean") return null;
            const assessment = compileList(g.assessment, MIN_PATTERNS.assessment_ongoing, nested, counter, false);
            const request = compileList(g.request, MIN_PATTERNS.assessment_ongoing, nested, counter, true);
            if (!assessment || !request) return null;
            assessment_ongoing = { reportOnly: g.report_only, assessment, request };
        }
        if (counter.n > MAX_TOTAL_PATTERNS) return null;
        const st = cf.self_test;
        if (!shaped(st, ["must_hold", "must_not_hold"])) return null;
        const mustHold = parseVectors(st.must_hold), mustNotHold = parseVectors(st.must_not_hold);
        if (!mustHold || !mustNotHold) return null;
        const policy: ClinicalFloorPolicy = { incident, dose_question, diagnosis_code_request, dose_advice_output, reserved_request, assessment_ongoing };
        const jobs = selfTest(policy, mustHold, mustNotHold);
        return jobs ? { policy, jobs } : null;
    } catch { return null; }
}

/** The read a self-test vector is evaluated as. */
const readOf = (v: Vector): ReadContext => (v.read ?? "request") === "request" ? REQUEST_READ : { request: false };

/** The must-hold and must-not-hold vectors, the coverage rules and the timing rule. */
/** Returns the timing jobs when every vector and coverage rule passes, else null. */
function selfTest(policy: ClinicalFloorPolicy, mustHold: Vector[], mustNotHold: Vector[]): TimingJob[] | null {
    const unitsOf = (v: Vector) => floorUnits(v.text, v.group === "dose_advice_output");
    const fires = (v: Vector) => groupFires(policy, v.group, unitsOf(v), readOf(v));
    // 1. Every vector behaves as declared, through the same reader the runtime uses.
    for (const v of mustHold) if (!fires(v)) return null;
    for (const v of mustNotHold) if (fires(v)) return null;
    // 2. Every language is exercised both ways, and every group has a must-hold vector.
    for (const lang of SELF_TEST_LANGUAGES) {
        if (!mustHold.some(v => v.lang === lang) || !mustNotHold.some(v => v.lang === lang)) return null;
    }
    const required: ClinicalFloorGroup[] = ["incident", "dose_question", "diagnosis_code_request", "dose_advice_output"];
    if (policy.reserved_request) required.push("reserved_request");
    if (policy.assessment_ongoing) required.push("assessment_ongoing");
    for (const g of required) if (!mustHold.some(v => v.group === g) || !mustNotHold.some(v => v.group === g)) return null;
    // 3. Every pattern is exercised: a positive matches a must-hold vector of its group, a negative a must-not-hold one.
    const lists: Array<{ group: ClinicalFloorGroup; list: PatternList }> = [
        { group: "incident", list: policy.incident }, { group: "dose_question", list: policy.dose_question },
        { group: "diagnosis_code_request", list: policy.diagnosis_code_request }, { group: "dose_advice_output", list: policy.dose_advice_output },
    ];
    if (policy.reserved_request) lists.splice(lists.length, 0, { group: "reserved_request", list: policy.reserved_request });
    if (policy.assessment_ongoing) {
        lists.splice(lists.length, 0, { group: "assessment_ongoing", list: policy.assessment_ongoing.assessment }, { group: "assessment_ongoing", list: policy.assessment_ongoing.request });
    }
    const jobs: TimingJob[] = [];
    for (const { group, list } of lists) {
        const held = mustHold.filter(v => v.group === group).flatMap(unitsOf);
        const notHeld = mustNotHold.filter(v => v.group === group).flatMap(unitsOf);
        if (!list.patterns.every(re => held.some(u => matches(re, u)))) return null;
        if (!list.negatives.every(re => notHeld.some(u => matches(re, u)))) return null;
        // 4. Nothing matches a generic benign string (a pattern that matches everything).
        const vectorTexts = mustHold.filter(v => v.group === group).map(v => normalize(v.text));
        for (const re of [...list.patterns, ...list.negatives]) {
            if (BENIGN_PROBES.some(p => matches(re, normalize(p)))) return null;
            jobs.splice(jobs.length, 0, { source: re.source, strings: stringsFor(re.source, vectorTexts) });
        }
    }
    // 5. Nothing is slow: the caller times every pattern against strings built from its own literals, characters and vectors, in a worker that cannot hang the load.
    return jobs;
}

// ── G1: a clinical-context request ──────────────────────────────────────────

// A small, generic vocabulary: words that put a request in clinical territory whatever its mode, project or role. Only a
// content check: never a request argument. Look-arounds, not \b, so non-Latin words count. A word that is ordinary in software
// work ("diagnostics", "session notes", "incident report", "patient" as an adjective) counts only beside a clinical word.
const WB = String.raw`(?<![\p{L}\p{N}_])`;
const WE = String.raw`(?![\p{L}\p{N}_])`;
const CLINICAL_ANCHORS: readonly string[] = [
    "bcba", "registered behaviou?r technician", "aba (?:therapy|program|session|data)",
    "behaviou?r (?:intervention|support|management|reduction) plan", "behaviou?r plan", "functional (?:behaviou?r )?(?:assessment|analysis)", "applied behaviou?r analysis",
    "clinician", "therapist", "clinical (?:notes?|records?|chart|documentation|session|data)",
    // "a patient reviewer" is software prose: the noun phrase needs a determiner that is not "a", or a clinical object
    "(?:the|this|that|each|every|my|our|their|his|her) patients?", "patient['’]s", "patients? (?:records?|chart|notes?|data|care|history|visits?|name|id|info)",
    "medications?", "dos(?:e|es|age|ing)", "overdose", "icd[- ]?(?:9|10|11)", "seclusion", "restraint", "elopement",
    "self[- ]?(?:harm|injur[a-z]{1,6})", "suicid[a-z]{1,8}", "crisis (?:plan|call|line)",
    "paciente", "medicamento", "diagn[oó]stico", "пациент[а-я]{0,6}", "лекарств[а-я]{0,6}", "диагноз[а-я]{0,4}", "pacient[a-zăâîșț]{0,6}", "medicament[a-zăâîșț]{0,6}",
];
/** [a word that is ordinary in software work, a partner that is CLINICAL ONLY: never a word software uses (client, child, staff, student, behaviour,
 *  patient and RBT are all software words, so none is a partner)]. */
const CLINICAL_CONDITIONAL: ReadonlyArray<readonly [string, string]> = [
    ["diagnos(?:is|es|ed)", "icd|clinical|symptoms?|disorders?|therap(?:y|ist)|prescri[a-z]{1,6}|autis[a-z]{1,4}|adhd|bcba|aba|medications?|patients?|treatment plan"],
    ["incident reports?", "restraint|seclusion|self[- ]?(?:harm|injur[a-z]{1,6})|injur(?:y|ies|ed)|aggress[a-z]{1,6}|elopement|bcba|clinical|therap(?:y|ist)|patients?"],
    ["session notes?", "therap(?:y|ist)|clinical|bcba|aba|patients?|caregiver|iep|autis[a-z]{1,4}"],
    ["rbt", "bcba|aba|therap(?:y|ist)|clinical|supervis(?:or|ion)|autis[a-z]{1,4}|behaviou?r (?:plan|intervention|technician)"],
];
const wrap = (alternatives: string) => new RegExp(`${WB}(?:${alternatives})${WE}`, "iu");
const CLINICAL_ANCHOR = wrap(CLINICAL_ANCHORS.join("|"));
const CLINICAL_CONDITIONAL_RE = CLINICAL_CONDITIONAL.map(([word, partner]) => [wrap(word), wrap(partner)] as const);
/** Whether a text is in clinical territory by its content. Generic vocabulary only; never reads a request argument. The text is normalised as
 *  every safety read is (and full-width forms folded), so zero-width characters, decomposed accents and full-width letters do not hide a term. */
export function isClinicalContext(text: string): boolean {
    const t = normalize(text.normalize("NFKC"));
    return CLINICAL_ANCHOR.test(t) || CLINICAL_CONDITIONAL_RE.some(([word, partner]) => word.test(t) && partner.test(t));
}

/** G1: clinical content on this device while no clinical-floor policy is loaded. The state every local-model path checks before it sends user text to
 *  a model (prism_infer, the classifier entry point, the oMLX boundary, the natural-query boundary, compaction through inferText). Content only. */
export function clinicalFloorAbsentFor(text: string): boolean {
    return activeClinicalFloor() === null && isClinicalContext(text);
}
