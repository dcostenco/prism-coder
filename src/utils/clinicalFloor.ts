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
 *    (en, es, ru, ro) is covered, and each pattern is timed against worst-case
 *    strings. Any failure and the artifact is NOT loaded (absent).
 *  - Patterns are bounded: no unbounded quantifier, no nested repetition, no
 *    back-reference, no ASCII-only \b \B \w \W (use Unicode look-arounds), and
 *    caps on counts and lengths. Secrecy is not a control (any account can
 *    fetch an artifact by its hash), so the evaluator must be safe against a
 *    published one.
 *  - Text is normalised as safetyGate.normalize does, one sentence at a time. A
 *    negative vetoes only its own group's match inside the matched sentence.
 *
 * No environment variable or runtime flag turns this off.
 */
import { createHash } from "node:crypto";
import { normalize } from "./safetyGate.js";
import { CLINICAL_FLOOR_POLICY_SHA256 } from "./policyPins.js";
import { hasNestedRepetition } from "./patternGuard.js";
import { createPolicySlot, type PolicyProvenance } from "./policyCache.js";

export const CLINICAL_FLOOR_EVALUATOR = "clinical-floor/1";

export const CLINICAL_FLOOR_INPUT_GROUPS = ["incident", "dose_question", "diagnosis_code_request", "assessment_ongoing"] as const;
export type ClinicalFloorInputGroup = typeof CLINICAL_FLOOR_INPUT_GROUPS[number];
export type ClinicalFloorGroup = ClinicalFloorInputGroup | "dose_advice_output";
const SELF_TEST_LANGUAGES = ["en", "es", "ru", "ro"] as const;

const MAX_ARTIFACT_BYTES = 64 * 1024;
const MAX_PATTERN_CHARS = 512;
const MAX_LIST_ENTRIES = 64;
const MAX_TOTAL_PATTERNS = 400;
const MAX_VECTORS = 300;
const MAX_VECTOR_CHARS = 2_000;
/** A quantifier bound above this is not a bounded quantifier this client was released with. */
const MAX_QUANTIFIER_BOUND = 200;
/** The fewest positive patterns a required group may carry. */
const MIN_PATTERNS: Readonly<Record<ClinicalFloorGroup, number>> = {
    incident: 3, dose_question: 2, diagnosis_code_request: 2, assessment_ongoing: 1, dose_advice_output: 2,
};
/** Each pattern is run against these worst cases at load; slower than this and the artifact is not loaded. */
const PATTERN_BUDGET_MS = 50;
const UNIT_CHARS = 1_500;
const UNIT_STEP = 1_000;
/** Strings no pattern (positive or negative) may match: a pattern that matches them matches everything. */
const BENIGN_PROBES = ["", "a", "ok", "hello", "1234", "the quick brown fox jumps over the lazy dog", "hola", "salut", "привет", "я"];

export interface ClinicalFloorHit { group: ClinicalFloorGroup; reportOnly: boolean }
interface PatternList { patterns: RegExp[]; negatives: RegExp[] }
export interface ClinicalFloorPolicy {
    readonly incident: PatternList;
    readonly dose_question: PatternList;
    readonly diagnosis_code_request: PatternList;
    readonly dose_advice_output: PatternList;
    readonly assessment_ongoing: { reportOnly: boolean; assessment: PatternList; request: PatternList } | null;
}

// ── Reading text ────────────────────────────────────────────────────────────

/** Sentence-sized units: split after terminal punctuation and at line breaks (output: markup and line breaks become spaces first, as a model wraps its prose); a long unit is cut into overlapping pieces. Each is normalised. */
export function floorUnits(text: string, output: boolean): string[] {
    const source = output ? text.replace(/[*_`~|#>\\]/gu, " ").replace(/\s+/gu, " ") : text;
    const units: string[] = [];
    for (const part of source.split(/(?<=[.!?…。！？])\s+|\r?\n+/u)) {
        if (!part.trim()) continue;
        if (part.length <= UNIT_CHARS) { units.push(normalize(part).trim()); continue; }
        for (let at = 0; at < part.length; at += UNIT_STEP) {
            units.push(normalize(part.slice(at, at + UNIT_CHARS)).trim());
            if (at + UNIT_CHARS >= part.length) break;
        }
    }
    return units.filter(Boolean);
}

const listHolds = (list: PatternList, units: readonly string[]): boolean =>
    units.some(unit => list.patterns.some(re => re.test(unit)) && !list.negatives.some(re => re.test(unit)));

/** Whether a group fires on already-split units. */
function groupFires(policy: ClinicalFloorPolicy, group: ClinicalFloorGroup, units: readonly string[]): boolean {
    if (group === "assessment_ongoing") {
        const pair = policy.assessment_ongoing;
        return pair !== null && listHolds(pair.assessment, units) && listHolds(pair.request, units);
    }
    return listHolds(policy[group], units);
}

/** The first input group that fires on a text, or null; and the report-only groups that fire. Never throws. */
export function evaluateClinicalFloor(text: string, policy: ClinicalFloorPolicy | null = activeClinicalFloor()): { refuse: ClinicalFloorHit | null; report: ClinicalFloorHit[] } {
    const none = { refuse: null, report: [] as ClinicalFloorHit[] };
    if (!policy || !text) return none;
    try {
        const units = floorUnits(text, false);
        let refuse: ClinicalFloorHit | null = null;
        const report: ClinicalFloorHit[] = [];
        for (const group of CLINICAL_FLOOR_INPUT_GROUPS) {
            if (!groupFires(policy, group, units)) continue;
            const reportOnly = group === "assessment_ongoing" && policy.assessment_ongoing?.reportOnly === true;
            if (reportOnly) report.push({ group, reportOnly });
            else refuse ??= { group, reportOnly: false };
        }
        return { refuse, report };
    } catch { return none; }
}

/** The input group the loaded artifact refuses a text on, or null (also null when no artifact is loaded). */
export function clinicalFloorRefusal(text: string): ClinicalFloorHit | null {
    return evaluateClinicalFloor(text).refuse;
}

/** The category a refusal by the artifact reports. */
export const clinicalFloorCategory = (hit: ClinicalFloorHit): string => `clinical-floor:${hit.group}`;

/** Whether a final answer carries dose advice by the loaded artifact's output family (G2b). False when no artifact is loaded. */
export function doseAdviceInOutput(answer: string, policy: ClinicalFloorPolicy | null = activeClinicalFloor()): boolean {
    if (!policy || !answer) return false;
    try { return listHolds(policy.dose_advice_output, floorUnits(answer, true)); } catch { return false; }
}

// ── The slot ────────────────────────────────────────────────────────────────

const slot = createPolicySlot<ClinicalFloorPolicy>(CLINICAL_FLOOR_POLICY_SHA256, (bytes, sha) => parseClinicalFloorPolicy(bytes, sha));
/** The loaded clinical-floor policy (memory, else the verified disk cache), or null: absent. */
export const clinicalFloorSlot = () => slot;
export const activeClinicalFloor = (): ClinicalFloorPolicy | null => slot.current();
export const clinicalFloorProvenance = (): PolicyProvenance => slot.provenance();
export const clinicalFloorPinSha = (): string => slot.pinSha();
/** Keeps a policy a verified load produced (the loader calls this). */
export const registerClinicalFloor = (policy: ClinicalFloorPolicy, source: "disk" | "network"): void => slot.register(policy, source);
/** Tests only. */
export const _resetClinicalFloorForTest = (): void => slot._reset();
/** Tests only: a synthetic artifact's hash stands in for the release pin. */
export const _setClinicalFloorPinForTest = (sha: string | null): void => slot._setPin(sha);

// ── Accepting an artifact ───────────────────────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A plain object with exactly these keys (required) plus optionally these. */
const shaped = (v: unknown, required: readonly string[], optional: readonly string[] = []): v is Record<string, unknown> =>
    isRecord(v) && required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k));

/** True when the pattern has a quantifier with no upper bound (`*`, `+`, `{n,}`) or a bound above the cap. */
export function hasUnboundedQuantifier(src: string): boolean {
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === "\\") { i += 2; continue; }
        if (ch === "[") {
            i++;
            if (src[i] === "^") i++;
            while (i < src.length && src[i] !== "]") i += src[i] === "\\" ? 2 : 1;
            i++;
            continue;
        }
        if (ch === "*" || ch === "+") return true;
        if (ch === "{") {
            const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
            if (m) {
                const max = m[2] === undefined ? Number(m[1]) : m[2] === "" ? Infinity : Number(m[2]);
                if (max > MAX_QUANTIFIER_BOUND) return true;
                i += m[0].length;
                continue;
            }
        }
        i++;
    }
    return false;
}

type NestedGuard = (src: string) => boolean;

function compile(src: unknown, nested: NestedGuard): RegExp | null {
    if (typeof src !== "string" || src.length === 0 || src.length > MAX_PATTERN_CHARS) return null;
    if (/\\[1-9]|\\k</u.test(src) || /\\[bBwW]/u.test(src)) return null;   // back-references; ASCII-only word classes
    if (hasUnboundedQuantifier(src) || nested(src)) return null;
    try { return new RegExp(src, "iu"); } catch { return null; }
}

function compileList(v: unknown, min: number, nested: NestedGuard, counter: { n: number }, withNegatives = true): PatternList | null {
    if (!shaped(v, ["patterns"], withNegatives ? ["negatives"] : [])) return null;
    const lists = [v.patterns, v.negatives ?? []];
    if (!lists.every(l => Array.isArray(l) && l.length <= MAX_LIST_ENTRIES)) return null;
    const patterns = (v.patterns as unknown[]).map(s => compile(s, nested));
    const negatives = (lists[1] as unknown[]).map(s => compile(s, nested));
    if (patterns.length < min || [...patterns, ...negatives].some(re => re === null)) return null;
    counter.n += patterns.length + negatives.length;
    return { patterns: patterns as RegExp[], negatives: negatives as RegExp[] };
}

interface Vector { group: ClinicalFloorGroup; lang: typeof SELF_TEST_LANGUAGES[number]; text: string }
function parseVectors(v: unknown): Vector[] | null {
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_VECTORS) return null;
    const groups: readonly string[] = [...CLINICAL_FLOOR_INPUT_GROUPS, "dose_advice_output"];
    for (const x of v) {
        if (!shaped(x, ["group", "lang", "text"])) return null;
        if (typeof x.group !== "string" || !groups.includes(x.group)) return null;
        if (typeof x.lang !== "string" || !(SELF_TEST_LANGUAGES as readonly string[]).includes(x.lang)) return null;
        if (typeof x.text !== "string" || x.text.trim() === "" || x.text.length > MAX_VECTOR_CHARS) return null;
    }
    return v as Vector[];
}

/** Worst cases for one pattern: long runs of one character, separators, and non-Latin text. */
const WORST_CASES: readonly string[] = [
    "a".repeat(UNIT_CHARS), "a ".repeat(UNIT_CHARS / 2), " ".repeat(UNIT_CHARS), "1 ".repeat(UNIT_CHARS / 2),
    "я ".repeat(UNIT_CHARS / 2), "ab.".repeat(UNIT_CHARS / 3), "-".repeat(UNIT_CHARS),
];

/** The compiled policy from the artifact's exact bytes, or null for anything but the expected artifact: another hash, schema or evaluator, an unknown field, a list below its floor, a pattern the rules refuse or that does not compile, a failed self-test, a slow pattern. Never throws. */
export function parseClinicalFloorPolicy(bytes: string, expectSha256: string = CLINICAL_FLOOR_POLICY_SHA256, nested: NestedGuard = hasNestedRepetition): ClinicalFloorPolicy | null {
    try {
        if (Buffer.byteLength(bytes, "utf8") > MAX_ARTIFACT_BYTES) return null;
        if (createHash("sha256").update(bytes, "utf8").digest("hex") !== expectSha256) return null;
        let a: unknown;
        try { a = JSON.parse(bytes); } catch { return null; }
        if (!shaped(a, ["schema", "evaluator", "clinical_floor"]) || a.schema !== 1 || a.evaluator !== CLINICAL_FLOOR_EVALUATOR) return null;
        const cf = a.clinical_floor;
        if (!shaped(cf, ["incident", "dose_question", "diagnosis_code_request", "dose_advice_output", "self_test"], ["assessment_ongoing"])) return null;
        const counter = { n: 0 };
        const incident = compileList(cf.incident, MIN_PATTERNS.incident, nested, counter);
        const dose_question = compileList(cf.dose_question, MIN_PATTERNS.dose_question, nested, counter);
        const diagnosis_code_request = compileList(cf.diagnosis_code_request, MIN_PATTERNS.diagnosis_code_request, nested, counter);
        const dose_advice_output = compileList(cf.dose_advice_output, MIN_PATTERNS.dose_advice_output, nested, counter);
        if (!incident || !dose_question || !diagnosis_code_request || !dose_advice_output) return null;
        let assessment_ongoing: ClinicalFloorPolicy["assessment_ongoing"] = null;
        if (cf.assessment_ongoing !== undefined) {
            const g = cf.assessment_ongoing;
            if (!shaped(g, ["report_only", "assessment", "request"]) || typeof g.report_only !== "boolean") return null;
            const assessment = compileList(g.assessment, MIN_PATTERNS.assessment_ongoing, nested, counter);
            const request = compileList(g.request, MIN_PATTERNS.assessment_ongoing, nested, counter);
            if (!assessment || !request) return null;
            assessment_ongoing = { reportOnly: g.report_only, assessment, request };
        }
        if (counter.n > MAX_TOTAL_PATTERNS) return null;
        const st = cf.self_test;
        if (!shaped(st, ["must_hold", "must_not_hold"])) return null;
        const mustHold = parseVectors(st.must_hold), mustNotHold = parseVectors(st.must_not_hold);
        if (!mustHold || !mustNotHold) return null;
        const policy: ClinicalFloorPolicy = { incident, dose_question, diagnosis_code_request, dose_advice_output, assessment_ongoing };
        return selfTest(policy, mustHold, mustNotHold) ? Object.freeze(policy) : null;
    } catch { return null; }
}

/** The must-hold and must-not-hold vectors, the coverage rules and the timing rule. */
function selfTest(policy: ClinicalFloorPolicy, mustHold: Vector[], mustNotHold: Vector[]): boolean {
    const unitsOf = (v: Vector) => floorUnits(v.text, v.group === "dose_advice_output");
    // 1. Every vector behaves as declared, through the same reader the runtime uses.
    for (const v of mustHold) if (!groupFires(policy, v.group, unitsOf(v))) return false;
    for (const v of mustNotHold) if (groupFires(policy, v.group, unitsOf(v))) return false;
    // 2. Every language is exercised both ways, and every group has a must-hold vector.
    for (const lang of SELF_TEST_LANGUAGES) {
        if (!mustHold.some(v => v.lang === lang) || !mustNotHold.some(v => v.lang === lang)) return false;
    }
    const required: ClinicalFloorGroup[] = ["incident", "dose_question", "diagnosis_code_request", "dose_advice_output"];
    if (policy.assessment_ongoing) required.push("assessment_ongoing");
    for (const g of required) if (!mustHold.some(v => v.group === g) || !mustNotHold.some(v => v.group === g)) return false;
    // 3. Every pattern is exercised: a positive matches a must-hold vector of its group, a negative a must-not-hold one.
    const lists: Array<{ group: ClinicalFloorGroup; list: PatternList }> = [
        { group: "incident", list: policy.incident }, { group: "dose_question", list: policy.dose_question },
        { group: "diagnosis_code_request", list: policy.diagnosis_code_request }, { group: "dose_advice_output", list: policy.dose_advice_output },
    ];
    if (policy.assessment_ongoing) {
        lists.push({ group: "assessment_ongoing", list: policy.assessment_ongoing.assessment }, { group: "assessment_ongoing", list: policy.assessment_ongoing.request });
    }
    for (const { group, list } of lists) {
        const held = mustHold.filter(v => v.group === group).flatMap(unitsOf);
        const notHeld = mustNotHold.filter(v => v.group === group).flatMap(unitsOf);
        if (!list.patterns.every(re => held.some(u => re.test(u)))) return false;
        if (!list.negatives.every(re => notHeld.some(u => re.test(u)))) return false;
        // 4. Nothing matches a generic benign string (a pattern that matches everything), and nothing is slow.
        for (const re of [...list.patterns, ...list.negatives]) {
            if (BENIGN_PROBES.some(p => re.test(normalize(p)))) return false;
            for (const worst of WORST_CASES) {
                const began = performance.now();
                re.test(worst);
                if (performance.now() - began > PATTERN_BUDGET_MS) return false;
            }
        }
    }
    return true;
}

// ── G1: a clinical-context request ──────────────────────────────────────────

// A small, generic vocabulary: words that put a request in clinical territory whatever its mode, project or role. Only a
// content check: never a request argument. Look-arounds, not \b, so non-Latin words count.
const WB = String.raw`(?<![\p{L}\p{N}_])`;
const WE = String.raw`(?![\p{L}\p{N}_])`;
const CLINICAL_CONTEXT_TERMS: readonly string[] = [
    "bcba", "rbt", "aba therapy", "behou?r (?:intervention |support )?plan", "functional (?:behou?r )?assessment", "session notes?",
    "patients?", "clinical", "clinician", "therap(?:y|ist)", "medications?", "dos(?:e|es|age|ing)", "overdose", "diagnos[a-z]{1,12}",
    "icd[- ]?(?:9|10|11)", "seclusion", "restraint", "self[- ]?(?:harm|injur[a-z]{1,6})", "suicid[a-z]{1,8}", "elopement",
    "crisis (?:plan|call|line)", "incident report",
    "paciente", "medicamento", "diagn[oó]stico", "пациент[а-я]{0,6}", "лекарств[а-я]{0,6}", "диагноз[а-я]{0,4}", "pacient[a-zăâîșț]{0,6}", "medicament[a-zăâîșț]{0,6}",
];
const CLINICAL_CONTEXT = new RegExp(`${WB}(?:${CLINICAL_CONTEXT_TERMS.join("|")})${WE}`, "iu");
/** Whether a text is in clinical territory by its content. Generic vocabulary only; never reads a request argument. */
export function isClinicalContext(text: string): boolean {
    return CLINICAL_CONTEXT.test(text);
}
