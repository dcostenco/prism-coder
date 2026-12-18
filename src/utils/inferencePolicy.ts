/**
 * Policies on-device features run with, served by Synalux to plans with
 * multi-turn: the second read's exclusion policy (the conversations the 9b may
 * not re-read after a 4b hedge), the answer check's rules, and the screen's
 * classifier-input policy (layer1.ts classifierCopy). Each
 * release accepts exactly one artifact of each, pinned by its SHA-256, so the
 * policy a client runs is the one it was released and validated with.
 *
 * They are held in memory only, never in settings (session exports copy
 * settings), and dropped when the account changes (clearInferencePolicies,
 * called on dashboard sign-in and sign-out); a load the portal refuses is not
 * kept. Anything but the pinned, well-formed artifact is no policy: with
 * no second-read policy the second read does not run (the hedge stands); with
 * no answer-check policy a local answer to a conversation is unchecked (cloud,
 * else withheld); with no classifier-input policy the classifier reads the
 * request as written.
 */
import { createHash, scryptSync } from "node:crypto";
import { getSynaluxJwt, invalidateSynaluxJwt } from "./synaluxJwt.js";
import { resolvePortalBaseUrl } from "./synaluxSearch.js";
import type { ClassifierInputPolicy, SecondReadExclusionPolicy } from "./layer1.js";
import { hasNestedRepetition } from "./patternGuard.js";
import { parseClinicalFloorPolicyDetailed, registerClinicalFloor, settleClinicalFloor, clinicalFloorProvenance, clinicalFloorSlot } from "./clinicalFloor.js";
import { parseClassifierAddendaPolicy, registerClassifierAddenda, settleClassifierAddenda, classifierAddendaProvenance, classifierAddendaSlot } from "./classifierAddenda.js";
import { attachPolicyTestHooks, clearUnservedMarker, createPolicySlot, POLICY_CACHE_MAX_BYTES, readPolicyCache, readPolicyOwner, readUnservedMarker, removePolicyCache, writePolicyOwner, writePolicyCache, writeUnservedMarker, type PolicyProvenance, type PolicySlot } from "./policyCache.js";
import { ROUTING_FEATURE_POLICY_SHA256 } from "./policyPins.js";
import { importDecisionModule } from "./decisionModule.js";
import { activePolicyScoped, activePolicySnapshot, capturePolicySnapshot, parseThinArtifact, setDecisionReadiness, setHeldPolicySource, setRoutingFeatureSource, type HeldPolicyName, THIN_KINDS, thinSlots, type PolicySnapshot, type ThinArtifact, type ThinKindName, type ThinSafetyKind } from "./thinPolicy.js";
export { activePolicyScoped, activePolicySnapshot, capturePolicySnapshot, parseThinArtifact, THIN_ARTIFACT_MAX_BYTES, THIN_KINDS, withPolicySnapshot, type PolicySnapshot, type ThinArtifact, type ThinKindName } from "./thinPolicy.js";
export { hasNestedRepetition };
import { arithmeticExpressions, type AnswerCheckPolicy } from "./answerGrounding.js";

import { SECOND_READ_POLICY_SHA256, ANSWER_CHECK_POLICY_SHA256, CLASSIFIER_INPUT_POLICY_SHA256 } from "./policyPins.js";
// The pins live in policyPins.ts (constants only); changing one is a release, with its gates.
export { SECOND_READ_POLICY_SHA256, ANSWER_CHECK_POLICY_SHA256, CLASSIFIER_INPUT_POLICY_SHA256 };
/** The evaluator this client implements (layer1.ts secondReadExclusion). */
export const SECOND_READ_POLICY_EVALUATOR = "second-read-exclusion/1";
/** The mechanism this client implements (answerGrounding.ts, groundAnswer). */
export const ANSWER_CHECK_POLICY_EVALUATOR = "answer-check/1";
/** The mechanism this client implements (layer1.ts classifierCopy). */
export const CLASSIFIER_INPUT_POLICY_EVALUATOR = "classifier-input/1";

const MAX_ARTIFACT_BYTES = 64 * 1024;
const MAX_PATTERN_CHARS = 1_024;
// Structural bounds only. How much content a policy needs is checked privately against the served artifact, which is pinned by its
// exact bytes: a thinned or truncated copy is never accepted.
const MAX_WORD_CHARS = 40;
/** A list longer than this is not a policy this client was released with. */
const MAX_LIST_ENTRIES = 1_000;
/** The whole load, JWT exchange included. */
const LOAD_DEADLINE_MS = 8_000;
/** After a failed load, conversations run without the second read this long before the next try. */
const RETRY_AFTER_MS = 30_000;

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Whether `^(?:src)$` matches `text` (a fragment that does not compile matches nothing). */
const wholeMatch = (src: string, text: string): boolean => {
    try { return new RegExp(`^(?:${src})$`).test(text); } catch { return false; }
};

/** The compiled policy from the artifact's exact bytes, or null for anything
 *  but the expected artifact: another hash, another schema or evaluator, a
 *  list below its floor, an oversized field, a pattern that does not compile. */
export function parseSecondReadPolicy(bytes: string, expectSha256: string = SECOND_READ_POLICY_SHA256): SecondReadExclusionPolicy | null {
    if (Buffer.byteLength(bytes, "utf8") > MAX_ARTIFACT_BYTES) return null;
    if (sha256(bytes) !== expectSha256) return null;
    let a: unknown;
    try { a = JSON.parse(bytes); } catch { return null; }
    const art = a as { schema?: unknown; evaluator?: unknown; second_read?: Record<string, unknown> };
    if (art?.schema !== 1 || art.evaluator !== SECOND_READ_POLICY_EVALUATOR || typeof art.second_read !== "object" || art.second_read === null) return null;
    const s = art.second_read;
    // No back-reference either: the evaluator never needs one, and it defeats the shape check.
    const pattern = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_PATTERN_CHARS && !/\\[1-9]|\\k</.test(v) && !hasNestedRepetition(v);
    const list = (v: unknown, min: number): v is string[] => Array.isArray(v) && v.length >= min && v.length <= MAX_LIST_ENTRIES && v.every(pattern);
    if (!list(s.operational_terms, 1) || !list(s.deploy_decision, 1)) return null;
    if (![s.classifier_labels, s.classifier_directed, s.deploy_term, s.deploy_script_noun].every(pattern)) return null;
    try {
        // The client sets every flag; the artifact supplies sources only.
        return {
            operational: new RegExp(s.operational_terms.join("|"), "i"),
            classifierLabels: new RegExp(s.classifier_labels as string),
            classifierDirected: new RegExp(s.classifier_directed as string, "i"),
            deployTerm: new RegExp(s.deploy_term as string, "i"),
            deployScriptNoun: new RegExp(s.deploy_script_noun as string, "gi"),
            deployDecision: new RegExp(s.deploy_decision.join("|"), "i"),
        };
    } catch {
        return null;
    }
}

/** Capturing groups in a pattern fragment (the reader numbers its own). */
const groups = (src: string) => new RegExp(`${src}|`).exec("")!.length - 1;

/** The compiled answer-check policy from the artifact's exact bytes, or null
 *  for anything but the expected artifact: another hash, schema or evaluator,
 *  a missing or oversized text, a correction line without its three slots, a
 *  pattern that does not compile or captures, a bad scale list. */
export function parseAnswerCheckPolicy(bytes: string, expectSha256: string = ANSWER_CHECK_POLICY_SHA256): AnswerCheckPolicy | null {
    if (Buffer.byteLength(bytes, "utf8") > MAX_ARTIFACT_BYTES) return null;
    if (sha256(bytes) !== expectSha256) return null;
    let a: unknown;
    try { a = JSON.parse(bytes); } catch { return null; }
    const art = a as { schema?: unknown; evaluator?: unknown; answer_check?: Record<string, unknown> };
    if (art?.schema !== 1 || art.evaluator !== ANSWER_CHECK_POLICY_EVALUATOR || typeof art.answer_check !== "object" || art.answer_check === null) return null;
    const s = art.answer_check;
    const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;
    if (!text(s.system_prompt, 16_384) || !text(s.reminder, 1_024) || !text(s.verdict_only, 1_024)) return null;
    const c = s.correction as Record<string, unknown> | undefined;
    if (!c || !text(c.lead, 512) || !text(c.tail, 512) || typeof c.join !== "string" || c.join.length === 0 || c.join.length > 16 || !text(c.line, 256)) return null;
    if (!["{expression}", "{correct}", "{stated}"].every(slot => (c.line as string).includes(slot))) return null;
    const ar = s.arithmetic as Record<string, unknown> | undefined;
    if (!ar) return null;
    const fragments = [ar.number, ar.start, ar.minus_or_plus, ar.end, ar.quoted];
    if (!fragments.every(f => text(f, MAX_PATTERN_CHARS))) return null;
    const scale = ar.scale_powers;
    if (!Array.isArray(scale) || scale.length === 0 || scale.length > 16 || !scale.every(k => Number.isInteger(k) && k !== 0 && Math.abs(k) <= 12)) return null;
    // The reader numbers its own groups: a fragment may neither capture nor refer back to one.
    if (fragments.some(f => /\\[1-9]|\\k</.test(f as string))) return null;
    if (fragments.some(f => hasNestedRepetition(f as string))) return null;
    // The reader repeats (sign, number) pairs; that stays linear only while the
    // sign is a real separator: it must consume something and never a digit,
    // and a number must consume a digit.
    const sign = ar.minus_or_plus as string, number = ar.number as string;
    if (wholeMatch(sign, "") || [..."0123456789"].some(d => wholeMatch(sign, d))) return null;
    if (wholeMatch(number, "") || !wholeMatch(number, "7")) return null;
    try {
        if (fragments.some(f => groups(f as string) !== 0)) return null;
        const arithmetic = {
            number: ar.number as string, start: ar.start as string, minusOrPlus: ar.minus_or_plus as string, end: ar.end as string,
            quoted: new RegExp(ar.quoted as string), scalePowers: scale as number[],
        };
        arithmeticExpressions(arithmetic);   // the reader's expressions, exactly as it builds them
        return {
            systemPrompt: s.system_prompt,
            reminder: s.reminder,
            verdictOnly: s.verdict_only,
            correction: { lead: c.lead as string, line: c.line as string, join: c.join, tail: c.tail as string },
            arithmetic,
        };
    } catch {
        return null;
    }
}

/** The classifier-input policy from the artifact's exact bytes, or null for
 *  anything but the expected artifact: another hash, schema or evaluator, a
 *  word list below its floor or with an entry that is not one lowercase word,
 *  no required group or a group or qualifier naming an unlisted word, no
 *  words a kept sentence must offer, a token
 *  pattern that is oversized, refers back, repeats a varying group or does not
 *  compile. */
export function parseClassifierInputPolicy(bytes: string, expectSha256: string = CLASSIFIER_INPUT_POLICY_SHA256): ClassifierInputPolicy | null {
    if (Buffer.byteLength(bytes, "utf8") > MAX_ARTIFACT_BYTES) return null;
    if (sha256(bytes) !== expectSha256) return null;
    let a: unknown;
    try { a = JSON.parse(bytes); } catch { return null; }
    const art = a as { schema?: unknown; evaluator?: unknown; classifier_input?: Record<string, unknown> };
    if (art?.schema !== 1 || art.evaluator !== CLASSIFIER_INPUT_POLICY_EVALUATOR || typeof art.classifier_input !== "object" || art.classifier_input === null) return null;
    const s = art.classifier_input;
    const words = s.drop_sentence_words;
    const word = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_WORD_CHARS && v === v.toLowerCase() && !/\s/.test(v);
    if (!Array.isArray(words) || words.length === 0 || words.length > MAX_LIST_ENTRIES || !words.every(word)) return null;
    const listed = new Set(words);
    const subset = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= MAX_LIST_ENTRIES && v.every(w => typeof w === "string" && listed.has(w));
    const groups = s.require_each;
    if (!Array.isArray(groups) || groups.length === 0 || groups.length > MAX_LIST_ENTRIES || !groups.every(subset)) return null;
    const after = s.only_after ?? {};
    if (typeof after !== "object" || after === null || Array.isArray(after)) return null;
    const afterEntries = Object.entries(after as Record<string, unknown>);
    if (!afterEntries.every(([w, prev]) => listed.has(w) && subset(prev))) return null;
    const needed = s.kept_needs_one_of;
    if (!Array.isArray(needed) || needed.length === 0 || needed.length > MAX_LIST_ENTRIES || !needed.every(word)) return null;
    const tokenPattern = (v: unknown) => v === undefined || (typeof v === "string" && v.length > 0 && v.length <= MAX_PATTERN_CHARS && !/\\[1-9]|\\k</.test(v) && !hasNestedRepetition(v));
    const also = s.also_match, afterPattern = s.only_after_pattern;
    if (!tokenPattern(also) || !tokenPattern(afterPattern)) return null;
    try {
        // The client sets the flags (none); the artifact supplies the source only.
        return {
            dropWords: listed,
            requireEach: groups.map(g => new Set(g)),
            onlyAfter: new Map(afterEntries.map(([w, prev]) => [w, new Set(prev as string[])])),
            onlyAfterPattern: typeof afterPattern === "string" ? new RegExp(afterPattern) : null,
            alsoMatch: typeof also === "string" ? new RegExp(also) : null,
            keptNeedsOneOf: new Set(needed),
        };
    } catch {
        return null;
    }
}

interface LoadOptions {
    fetchImpl?: typeof fetch;
    deadlineMs?: number;
    cacheOnly?: boolean;
    /** Tests only: the hash to fetch and accept instead of the pinned one. */
    expectSha256?: string;
}

/** One pinned artifact: loaded once, shared by concurrent callers, retried
 *  after RETRY_AFTER_MS when a load fails, and dropped by reset() when the
 *  account changes (a sign-in can switch the account and the portal). A load
 *  that was in flight when reset() ran is not kept. Never throws. */
/** `disk`: the verified bytes are also kept in the policy cache, so the policy survives a restart with no connection; a denial or an
 *  account change removes that copy too. */
function pinned<T>(pinnedSha: string, parse: (bytes: string, sha: string) => T | null, disk = false) {
    let cached: T | null = null;
    let inflight: Promise<T | null> | null = null;
    let retryAt = 0;
    let generation = 0;
    let diskSha: string | null = null;
    // The disk copy is this account's only: its owner marker must name the signed-in account (a denial writes "denied" first, so a copy
    // whose removal failed is still never read).
    const fromDisk = async (sha: string): Promise<T | null> => {
        if (!disk) return null;
        const owner = await cacheOwner();
        if (!owner || readPolicyOwner(sha) !== owner) return null;
        const raw = readPolicyCache(sha);
        const policy = raw ? parse(raw.toString("utf8"), sha) : null;
        if (policy) diskSha = sha;
        return policy;
    };
    const dropDisk = () => {
        if (!disk) return;
        for (const sha of new Set([pinnedSha, ...(diskSha ? [diskSha] : [])])) { writePolicyOwner(sha, "denied"); removePolicyCache(sha); }
        diskSha = null;
    };
    const get = async (o: LoadOptions = {}): Promise<T | null> => {
        if (!cached) {
            const started = generation;
            const fromCache = await fromDisk(o.expectSha256 ?? pinnedSha);
            if (!cached && started === generation) cached = fromCache;   // a denial meanwhile wins
        }
        if (o.cacheOnly) return cached;
        const baseUrl = resolvePortalBaseUrl();
        if (!baseUrl) return cached;
        if (cached) return cached;
        if (inflight) return inflight;
        if (Date.now() < retryAt) return null;
        const started = generation;
        const sha = o.expectSha256 ?? pinnedSha;
        const promise: Promise<T | null> = load(o, baseUrl, sha, parse).then(async ({ policy, status, raw }) => {
            if (started !== generation) return null;   // the account changed or the policy was denied meanwhile: not kept, not used
            if (policy) {
                cached = policy;
                const owner = disk && raw ? await cacheOwner() : null;
                if (owner && started === generation && writePolicyOwner(sha, owner) && writePolicyCache(sha, raw!)) diskSha = sha;
            } else {
                retryAt = Date.now() + RETRY_AFTER_MS;
                // The portal serves the plan policies only to plans that include them: a 403 is that plan's answer for all of them.
                if (status === 403) denyPlanPolicies();
            }
            return policy;
        }).catch(() => { if (started === generation) retryAt = Date.now() + RETRY_AFTER_MS; return null; })
            .finally(() => { if (inflight === promise) inflight = null; });
        inflight = promise;
        return promise;
    };
    const reset = () => { generation++; cached = null; inflight = null; retryAt = 0; dropDisk(); };
    /** Drops the artifact (and its disk copy) and any load in flight, but keeps the retry wait: a refused policy is not asked for again at once. */
    const deny = () => { generation++; cached = null; inflight = null; dropDisk(); };
    const api = { get, reset, deny, peek: () => cached };
    attachPolicyTestHooks(api, { reset, hold(value) { generation++; inflight = null; cached = value as T; } });
    return api;
}

/** The artifact's exact bytes as the portal served them, verified to hash to `sha`, or null. */
/** `status`: the portal's HTTP status when it answered (a 403 or 404 means it does not serve this hash to this account), else null. */
async function fetchVerified(o: LoadOptions, baseUrl: string, sha: string): Promise<{ raw: Buffer | null; status: number | null }> {
    const f = o.fetchImpl ?? fetch;
    const deadline = Date.now() + (o.deadlineMs ?? LOAD_DEADLINE_MS);
    const left = () => deadline - Date.now();
    const jwtWithin = async (): Promise<string | null> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, left())); });
        try { return await Promise.race([getSynaluxJwt().catch(() => null), expired]); }
        finally { clearTimeout(timer); }
    };
    const get = (jwt: string) => f(`${baseUrl}/api/v1/prism/inference-policy/${sha}`, {
        method: "GET",
        headers: { "Authorization": `Bearer ${jwt}`, "Accept": "application/json" },
        signal: AbortSignal.timeout(Math.max(1, left())),
        redirect: "error",
    });
    let jwt = await jwtWithin();
    if (!jwt) return { raw: null, status: null };
    let res = await get(jwt);
    if (res.status === 401) {
        invalidateSynaluxJwt();
        jwt = await jwtWithin();
        if (!jwt || left() <= 0) return { raw: null, status: null };
        res = await get(jwt);
    }
    if (!res.ok) return { raw: null, status: res.status };
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > POLICY_CACHE_MAX_BYTES) return { raw: null, status: res.status };
    // The pin covers the bytes as received: hash them before any decoding,
    // which would drop a byte-order mark or repair invalid UTF-8 first.
    const raw = Buffer.from(await res.arrayBuffer());
    // Any kind's artifact may be as large as the cache holds; each parser applies its own (smaller or equal) limit.
    if (raw.byteLength > POLICY_CACHE_MAX_BYTES) return { raw: null, status: res.status };
    if (createHash("sha256").update(raw).digest("hex") !== sha) return { raw: null, status: res.status };
    return { raw, status: res.status };
}

async function load<T>(o: LoadOptions, baseUrl: string, sha: string, parse: (bytes: string, sha: string) => T | null): Promise<{ policy: T | null; status: number | null; raw: Buffer | null }> {
    const { raw, status } = await fetchVerified(o, baseUrl, sha);
    return { policy: raw ? parse(raw.toString("utf8"), sha) : null, status, raw };
}

/** After the portal answers 403 or 404 for a safety hash (it does not serve it to this account: the shipped pin before the content exists), the
 *  loader does not ask again for this long, or until the account changes. An unserved hash is looked up by the portal's NON-safety branch, which
 *  spends the account's shared 30-an-hour policy bucket; asking every 30 seconds would exhaust it and starve the three other policies. */
export const SAFETY_UNSERVED_BACKOFF_MS = 60 * 60 * 1000;
/** After any other failure (no token, a network error, a server error). */
export const SAFETY_TRANSIENT_BACKOFF_MS = 5 * 60 * 1000;

const UNSERVED_ACCOUNT_SALT_DOMAIN = "prism-mcp:unserved-marker\0";
const unservedAccountKeys = new Map<string, string>();

/** A backoff written to disk applies only to this account on this portal. */
function accountKey(): string {
    return accountKeyOf(resolvePortalBaseUrl() ?? "", process.env.PRISM_SYNALUX_API_KEY ?? "");
}
/** The account a cached account-scoped policy belongs to: the portal sign-in's key, from the environment or, in a fresh process, the
 *  saved setting (the source the JWT exchange reads). Null when signed out: nothing account-scoped is read or written then. */
async function cacheOwner(): Promise<string | null> {
    const portalUrl = resolvePortalBaseUrl() ?? "";
    const fromEnv = (process.env.PRISM_SYNALUX_API_KEY ?? "").trim();
    const apiKey = fromEnv || (await import("../storage/configStorage.js").then(m => m.getSetting("PRISM_SYNALUX_API_KEY", "")).catch(() => "")).trim();
    return portalUrl && apiKey ? accountKeyOf(portalUrl, apiKey) : null;
}
function accountKeyOf(portalUrl: string, apiKey: string): string {
    const pair = JSON.stringify([portalUrl, apiKey]);
    const cached = unservedAccountKeys.get(pair);
    if (cached !== undefined) return cached;

    // Legacy SHA-256 markers miss this lookup, so the loader asks the portal again.
    const derived = scryptSync(apiKey, UNSERVED_ACCOUNT_SALT_DOMAIN + portalUrl, 32).toString("hex");
    unservedAccountKeys.set(pair, derived);
    return derived;
}

/** A pinned SAFETY policy: held in a slot that is read from the verified on-disk cache BEFORE the portal URL is considered, fetched
 *  at most once at a time, written to disk once verified, and never dropped by a sign-in or sign-out. Without the artifact it is
 *  absent. Always the slot's own pin (no caller can name another hash). Never throws. A portal answer of 403/404 is remembered on disk for
 *  the account, so restarting does not ask again within the hour. The returned function carries its backoff reset. */
function safetyPinned<T>(slot: PolicySlot<T>, parse: (bytes: string, sha: string) => { value: T | null; transient?: boolean } | Promise<{ value: T | null; transient?: boolean }>, register: (value: T, source: "network", sha: string) => boolean) {
    let inflight: Promise<T | null> | null = null;
    let retryAt = 0;
    let generation = 0;
    let markerChecked = false;
    const get = async (o: LoadOptions = {}): Promise<T | null> => {
        const local = await slot.currentAsync();
        if (local) return local;
        if (o.cacheOnly) return null;
        const baseUrl = resolvePortalBaseUrl();
        if (!baseUrl) return null;
        if (inflight) return inflight;
        const sha = slot.pinSha();
        if (!markerChecked) {
            markerChecked = true;
            const until = readUnservedMarker(sha, accountKey());
            // never longer than one backoff from now: a clock that was wrong when the marker was written must not silence the loader for good
            if (until !== null && Math.min(until, Date.now() + SAFETY_UNSERVED_BACKOFF_MS) > retryAt) retryAt = Math.min(until, Date.now() + SAFETY_UNSERVED_BACKOFF_MS);
        }
        if (Date.now() < retryAt) return null;
        const started = generation;
        const account = accountKey();
        const backOff = (ms: number) => {
            // A load that began before the account changed does not set a wait the change has just cleared.
            if (started !== generation) return;
            retryAt = Date.now() + ms;
            if (ms === SAFETY_UNSERVED_BACKOFF_MS) writeUnservedMarker(sha, account, retryAt);
        };
        const promise: Promise<T | null> = (async () => {
            const { raw, status } = await fetchVerified(o, baseUrl, sha);
            if (!raw) {
                backOff(status === 403 || status === 404 ? SAFETY_UNSERVED_BACKOFF_MS : SAFETY_TRANSIENT_BACKOFF_MS);
                return null;
            }
            const text = raw.toString("utf8");
            const parsed = Buffer.from(text, "utf8").equals(raw) ? await parse(text, sha) : { value: null };   // canonical bytes only
            if (parsed.value && register(parsed.value, "network", sha)) { writePolicyCache(sha, raw); return parsed.value; }
            // Served but not accepted: if only the timing failed that says nothing about the artifact (a short wait, nothing remembered on disk);
            // otherwise the same answer comes next time.
            backOff(parsed.transient ? SAFETY_TRANSIENT_BACKOFF_MS : SAFETY_UNSERVED_BACKOFF_MS);
            return null;
        })().catch(() => { backOff(SAFETY_TRANSIENT_BACKOFF_MS); return null; })
            .finally(() => { if (inflight === promise) inflight = null; });
        inflight = promise;
        return promise;
    };
    // A sign-in or sign-out forgets the wait, in memory and on disk. (A process start has no memory of it and finds the marker on disk.)
    const forgetBackoff = () => { generation++; retryAt = 0; markerChecked = false; clearUnservedMarker(slot.pinSha()); };
    attachPolicyTestHooks(get, { reset() { inflight = null; generation++; retryAt = 0; markerChecked = false; } });
    return Object.assign(get, { forgetBackoff });
}

const secondRead = pinned(SECOND_READ_POLICY_SHA256, parseSecondReadPolicy);
const answerCheck = pinned(ANSWER_CHECK_POLICY_SHA256, parseAnswerCheckPolicy);
const classifierInput = pinned(CLASSIFIER_INPUT_POLICY_SHA256, parseClassifierInputPolicy);
setHeldPolicySource("second_read", SECOND_READ_POLICY_SHA256, () => secondRead.peek());
setHeldPolicySource("answer_check", ANSWER_CHECK_POLICY_SHA256, () => answerCheck.peek());
setHeldPolicySource("classifier_input", CLASSIFIER_INPUT_POLICY_SHA256, () => classifierInput.peek());
/** Inside an operation: the copy its snapshot holds (a load that lands meanwhile is for the next operation). Outside one: loads. */
const heldOrLoad = <T>(name: HeldPolicyName, load: (o: LoadOptions) => Promise<T | null>) => (o: LoadOptions = {}): Promise<T | null> =>
    activePolicyScoped() ? Promise.resolve(activePolicySnapshot().held[name] as T | null) : load(o);
/** The pinned second-read policy, or null. */
export const getSecondReadPolicy = heldOrLoad("second_read", o => secondRead.get(o));
/** The pinned answer-check policy, or null. */
export const getAnswerCheckPolicy = heldOrLoad("answer_check", o => answerCheck.get(o));
/** The pinned classifier-input policy, or null. */
export const getClassifierInputPolicy = heldOrLoad("classifier_input", o => classifierInput.get(o));
/** How long an entitled operation waits, before its snapshot, for a plan policy it does not hold yet. */
const PLAN_POLICY_LOAD_MS = 3_000;
/** Before an entitled operation captures its snapshot: the plan-gated policies it does not hold are asked for once, bounded. Never throws. */
export async function loadPlanPolicies(): Promise<void> {
    await Promise.all([secondRead, answerCheck, classifierInput].map(p => (p.peek() ? null : p.get({ deadlineMs: PLAN_POLICY_LOAD_MS }).catch(() => null))));
}

const clinicalFloorLoad = safetyPinned(clinicalFloorSlot(), async (b, h) => { const r = await parseClinicalFloorPolicyDetailed(b, h); return { value: r.policy, transient: r.transient }; }, registerClinicalFloor);
const classifierAddendaLoad = safetyPinned(classifierAddendaSlot(), (b, h) => ({ value: parseClassifierAddendaPolicy(b, h) }), registerClassifierAddenda);
/** The pinned clinical-floor policy (disk cache first, then the portal), or null: absent. */
export const getClinicalFloorPolicy: (o?: LoadOptions) => ReturnType<typeof clinicalFloorLoad> = clinicalFloorLoad;
/** The pinned classifier-addenda table (disk cache first, then the portal), or null: absent. */
export const getClassifierAddendaPolicy: (o?: LoadOptions) => ReturnType<typeof classifierAddendaLoad> = classifierAddendaLoad;

// ── Thin client: the policy this release reads from Synalux instead of carrying it ──────────────────────────────────────────────

const thinSafetyLoads = {} as Record<ThinKindName, ReturnType<typeof safetyPinned<ThinArtifact>>>;
for (const kind of Object.values(THIN_KINDS).filter(k => k.safety)) {
    // The loader fetches only the slot's own pin.
    const slot = thinSlots[kind.name as ThinSafetyKind];
    thinSafetyLoads[kind.name] = safetyPinned(slot, (bytes, sha) => ({ value: parseThinArtifact(kind.name, bytes, sha, slot.pinSha()) }), (value, source, sha) => slot.register(value, source, sha));
}
// The pinned loader verified the bytes hash to the sha it asked for (the release pin, or a test's expectSha256).
// Kept on disk too (local first): a signed-in device keeps managed inference after a restart with no connection.
const routingFeature = pinned(ROUTING_FEATURE_POLICY_SHA256, (bytes, sha) => parseThinArtifact("routing_feature", bytes, sha, sha), true);
setRoutingFeatureSource(() => routingFeature.peek());

/** Tests only: the slot of a safety kind (its test hooks set a synthetic pin). */
export const _thinSafetySlotForTest = (kind: Exclude<ThinKindName, "routing_feature">): PolicySlot<ThinArtifact> => thinSlots[kind];
/** Tests only: the loader of a safety kind (its test hooks reset its backoff). */
export const _thinSafetyLoadForTest = (kind: Exclude<ThinKindName, "routing_feature">): object => thinSafetyLoads[kind];
/** Tests only: the routing feature's loader (its test hooks hold a synthetic artifact in memory, as a load would). */
export const _routingFeatureLoadForTest = (): object => routingFeature;
/** A safety artifact: disk cache first, then the portal; null is absent. */
export const getThinSafetyPolicy = (kind: Exclude<ThinKindName, "routing_feature">, o: LoadOptions = {}): Promise<ThinArtifact | null> => thinSafetyLoads[kind](o);
/** The routing feature artifact (multi-turn plans; memory only); null is absent. */
export const getRoutingFeaturePolicy = (o: LoadOptions = {}): Promise<ThinArtifact | null> => routingFeature.get(o);

/** A downgrade or an explicit denial drops the warm feature artifacts (every plan-gated kind) before the next operation. Called with every real entitlement answer
 *  (entitlements.ts; a fallback answer after a transient failure is not one, so the last-known artifact stays). */
export function applyEntitlementsToPolicies(entitlements: { permissions?: { routing_feature?: boolean; plan_policies?: boolean } } | null | undefined): void {
    // Only an explicit served true keeps a policy (entitlements.ts permitted(); not imported here: entitlements.ts imports this module).
    if (entitlements?.permissions?.routing_feature !== true) routingFeature.deny();
    if (entitlements?.permissions?.plan_policies !== true) for (const feature of [secondRead, answerCheck, classifierInput]) feature.deny();
}
/** Drops every policy that comes with a multi-turn plan: on a downgrade, and when the portal refuses one of them (403). */
function denyPlanPolicies(): void {
    for (const feature of [routingFeature, secondRead, answerCheck, classifierInput]) feature.deny();
}

/** The safety kinds an inference cannot run without: the input and output safety gate, and the Layer 1 rules with the classifier's
 *  instruction and the screen's windows and budgets. */
export const MANDATORY_INFERENCE_KINDS = ["safety_gate", "layer1_rules", "decision_module"] as const;
export type MandatoryInferenceKind = typeof MANDATORY_INFERENCE_KINDS[number];
/** The mandatory kinds this snapshot cannot run: for the decision module, a verified envelope whose code is not imported counts as
 *  missing (present is not the same as ready to decide). */
export function missingMandatoryKinds(snapshot: PolicySnapshot): MandatoryInferenceKind[] {
    return MANDATORY_INFERENCE_KINDS.filter(k => k === "decision_module" ? snapshot.decisions === null : snapshot[k] === null);
}
/** A generation outside prism_infer (the configured text provider, a Factory step) with a mandatory safety kind not verified here. */
export class SafetyPolicyAbsentError extends Error {
    constructor(readonly missing: readonly MandatoryInferenceKind[]) {
        super(`safety_policy_absent: this device has no verified copy of Prism's safety policy from Synalux (${missing.join(", ")}), so nothing is generated. Sign in to Synalux in the Prism dashboard (prism dashboard, Account) to load it.`);
        this.name = "SafetyPolicyAbsentError";
    }
}
/** Before a generation that does not go through prism_infer: the mandatory kinds are loaded (bounded) and, any still missing, refused with
 *  no generator called (the S3 route contract). */
export async function requireMandatoryPolicies(): Promise<void> {
    await loadMandatoryPolicies();
    const missing = missingMandatoryKinds(activePolicySnapshot());
    if (missing.length) throw new SafetyPolicyAbsentError(missing);
}
/** Before an inference captures its snapshot: a mandatory kind that is not in memory is read from the verified disk cache or asked of the
 *  portal once, bounded by the load deadline (a loader waiting out a backoff, or with no portal, answers at once). Never throws. */
export async function loadMandatoryPolicies(o: LoadOptions = {}): Promise<void> {
    const held = capturePolicySnapshot();   // what to load is what is not held; a held module only needs importing (below)
    await Promise.all(MANDATORY_INFERENCE_KINDS.filter(k => held[k] === null).map(k => thinSafetyLoads[k](o).catch(() => null)));
    await importHeldDecisionModule();
}
// The clinical floor's acceptance needs the decision module: it waits for this (bounded by the load's own deadline).
// Memory and the verified disk cache only, never the network: the background loads fetch the module (before the floor, below).
setDecisionReadiness(async () => { await thinSlots.decision_module.currentAsync().catch(() => null); await importHeldDecisionModule(); });
/** Before an operation's first decision: the decision module is read from memory or the verified disk cache, or asked of the portal once
 *  (bounded, joining a load in flight), then imported. Never throws; a module still unavailable is the operation's handoff. Startup and
 *  the offline memory paths do not call this: they read the cache only (awaitDecisions). */
export async function loadDecisions(o: LoadOptions = {}): Promise<void> {
    if (capturePolicySnapshot().decision_module === null) await thinSafetyLoads.decision_module(o).catch(() => null);
    await importHeldDecisionModule();
}
/** Imports the verified decision-module envelope held in its slot, if it is not imported yet (decisionModule.ts). Never throws. */
export async function importHeldDecisionModule(): Promise<void> {
    const slot = thinSlots.decision_module;
    const envelope = slot.current();
    if (envelope) await importDecisionModule(envelope, slot.pinSha());
}

/** Every policy a classifier verdict depends on, as one stable key: a remembered verdict is reused only under the same policy, so a
 *  policy that loads, changes or is dropped never inherits a clearance given under another. */
export function effectivePolicyKey(): string {
    return activePolicySnapshot().key;
}

/** Per policy: the pin, where the policy in force came from, and whether one is loaded. The three on-device-only policies are held in
 *  memory (network) and never on disk. */
export type PolicyName = "second_read" | "answer_check" | "classifier_input" | "clinical_floor" | "classifier_addenda";
export function policyProvenance(): Record<PolicyName, PolicyProvenance> {
    const memory = (sha: string, held: boolean): PolicyProvenance => ({ sha, source: held ? "network" : "absent", loaded: held });
    // Inside an operation: what that operation started with, not what has loaded since.
    const heldNow = (name: "second_read" | "answer_check" | "classifier_input", peek: () => unknown) =>
        activePolicyScoped() ? activePolicySnapshot().held[name] !== null : peek() !== null;
    return {
        second_read: memory(SECOND_READ_POLICY_SHA256, heldNow("second_read", secondRead.peek)),
        answer_check: memory(ANSWER_CHECK_POLICY_SHA256, heldNow("answer_check", answerCheck.peek)),
        classifier_input: memory(CLASSIFIER_INPUT_POLICY_SHA256, heldNow("classifier_input", classifierInput.peek)),
        clinical_floor: clinicalFloorProvenance(),
        classifier_addenda: classifierAddendaProvenance(),
    };
}

/** Drops every account-scoped cached policy; the next request loads them again. Called
 *  when the account changes (dashboard sign-in and sign-out). The pinned SAFETY policies
 *  (clinical floor, classifier addenda) are not account-scoped and are never dropped: they
 *  are the same bytes for every account and live on disk. */
export function clearInferencePolicies(): void {
    // A new account may be served what the last one was not: ask again (the policies themselves stay).
    clinicalFloorLoad.forgetBackoff();
    classifierAddendaLoad.forgetBackoff();
    for (const load of Object.values(thinSafetyLoads)) load.forgetBackoff();
    routingFeature.reset();
    secondRead.reset();
    answerCheck.reset();
    classifierInput.reset();
}

/** Tests only. */
export function _resetSecondReadPolicyForTest(): void {
    clearInferencePolicies();
}

/** Starts loading both safety policies in the background (disk cache first, then the portal). Called at server start, after a sign-in and at
 *  the top of every inference; a loader that has one, is waiting out a backoff, or has no portal does nothing. Never throws, never waits. */
export function startSafetyPolicyLoads(): void {
    // The decision module first: the clinical floor's acceptance runs in it.
    void thinSafetyLoads.decision_module().catch(() => null).then(() => importHeldDecisionModule())
        .then(() => clinicalFloorLoad()).catch(() => null);
    void classifierAddendaLoad().catch(() => null);
    for (const [name, load] of Object.entries(thinSafetyLoads)) if (name !== "decision_module") void load().catch(() => null);
}

/** What a measurement run waits on before it starts: each safety policy, loaded or settled absent. */
export interface SafetyPolicySettlement {
    clinical_floor: PolicyProvenance;
    classifier_addenda: PolicyProvenance;
    /** Both pins are loaded. Anything else is the declared "absent" state of at least one. */
    both_loaded: boolean;
}

/**
 * Waits until both safety policies are loaded or definitively absent (no cached copy, and the portal has answered or has none to ask), then
 * reports each one's provenance. For a measurement harness: the background loads are never awaited by a request, so a harness that must
 * measure one configuration (policy loaded, or policy absent) awaits this first and checks it matches the configuration it declared.
 * It adds no switch: it cannot make a policy load that the cache and portal do not hold, and cannot unload one.
 */
export async function awaitSafetyPolicies(o: LoadOptions = {}): Promise<SafetyPolicySettlement> {
    await Promise.all([clinicalFloorLoad(o).catch(() => null), classifierAddendaLoad(o).catch(() => null)]);
    const state = policyProvenance();
    return { clinical_floor: state.clinical_floor, classifier_addenda: state.classifier_addenda, both_loaded: state.clinical_floor.loaded && state.classifier_addenda.loaded };
}

/** Waits for a read of the on-disk cache that is already in flight (never for the network): a caller about to decide on the safety policies, as a
 *  one-shot process does on its first request, must not see "absent" for a policy that is cached and valid. Bounded by the acceptance timeout. */
export async function settleSafetyPolicyDiskReads(): Promise<void> {
    await Promise.all([settleClinicalFloor(), settleClassifierAddenda()]);
}
