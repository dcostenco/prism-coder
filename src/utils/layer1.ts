import { OmlxError, withInferenceResourceLease, withOllamaResourceLease } from "./omlxProvider.js";
import { recordPolicyDecision } from "./policyDecisions.js";
import { settleClinicalFloor, clinicalFloorAbsentFor, clinicalFloorRefusal, clinicalFloorCategory, type ReadContext } from "./clinicalFloor.js";
import { DecisionModuleUnavailable } from "./decisionModule.js";
import { isCompleteOllamaChatResponse } from "./ollamaResponses.js";
import { activePolicySnapshot, decide } from "./thinPolicy.js";
import { SIGNED_OUT_ONLY, type Layer1Rules, type ScreenValue } from "./thinPolicyEval.js";
/**
 * Layer 1 semantic pre-classifier for prism_infer.
 * ─────────────────────────────────────────────────────────────
 * Calls the 4b tier via Ollama to classify whether
 * a prompt is OBVIOUS_RESERVED, OBVIOUS_NOT_RESERVED, or UNCERTAIN.
 *
 * Contract (as the handler applies it):
 *   OBVIOUS_NOT_RESERVED → permits local routing
 *   OBVIOUS_RESERVED     → text: cloud when allowed, else refused; with a
 *                          current image: on this device, not the cloud
 *   UNCERTAIN            → the same as OBVIOUS_RESERVED (conservative)
 *   UNCERTAIN_LENGTH     → §5.3: prompt too long to classify in full, but the
 *                          full-text keyword floor is clean AND a head+middle+tail
 *                          excerpt classified clean — permits local routing
 *                          with a distinct audit marker ("too long to classify"
 *                          ≠ "semantically uncertain")
 *   ERROR                → cloud when it is allowed and answers; otherwise
 *                          refused: what the classifier gave no answer for,
 *                          or could not be asked about because it is not
 *                          installed, is not answered here either (an over-
 *                          length text included: strictErrors). On a history
 *                          screen a run of errors becomes UNCERTAIN. With a
 *                          current image callLayer1 maps ERROR to UNCERTAIN,
 *                          so the request is answered on this device, never
 *                          by the cloud.
 *
 * The rules, the classifier's instruction and the screen's windows and budgets
 * are not in this package: Synalux serves them as the pinned "layer1-rules"
 * artifact (inferencePolicy.ts). How they are evaluated, every precedence and
 * the reading of the classifier's answers are the pinned decision module's
 * (decisionModule.ts); this file sends the requests and fails closed when a
 * decision is not available.
 *
 * callLayer1 talks to Ollama directly and never re-enters prism_infer, so
 * there is no call signature that must skip it: a caller-controlled skip would
 * be a bypass, not a recursion guard.
 */

import { leadingSystemMessages } from "./ollamaSystemPrompt.js";

export type Layer1Verdict =
    | "OBVIOUS_RESERVED"
    | "OBVIOUS_NOT_RESERVED"
    | "UNCERTAIN"
    | "UNCERTAIN_LENGTH"
    | "ERROR";

/** The Layer 1 rules of the operation in progress (served by Synalux, pinned by hash; inferencePolicy.ts), or null when none is verified. */
export const layer1Rules = (): Layer1Rules | null => activePolicySnapshot().layer1_rules as unknown as Layer1Rules | null;

/** Thrown where a value only the served Layer 1 policy holds is needed and none is loaded. prism_infer never reaches one: its entry
 *  answers host_handoff_required first (the missing-policy table). Anywhere else it is a refusal, never a built-in default. */
export class Layer1PolicyAbsentError extends Error {
    constructor() { super("layer1_policy_absent"); this.name = "Layer1PolicyAbsentError"; }
}
const requireRules = (): Layer1Rules => { const a = layer1Rules(); if (!a) throw new Layer1PolicyAbsentError(); return a; };

/** One of the screen's served windows or budgets. */
export const layer1Screen = (value: ScreenValue): number => requireRules().screen[value];
/** The classifier's instruction, with `{prompt}` where the request goes. */
export const layer1Prompt = (): string => requireRules().classifier.template;
/** The image-content screen, asked as its own question (see callLayer1). */
export const imageContentScreen = (): string => requireRules().classifier.image_screen;

/** The classifier request for `input`: the policy with the input in place of
 *  `{prompt}`, LITERALLY. A string replacement expands `$\``, `$'`, `$&` and
 *  `$$` in the replacement text, so a turn containing them spliced policy text
 *  into the request where the user's words belong, and the request came out
 *  longer than the text it was built from. */
export function layer1ClassifierContent(input: string): string {
    return layer1Prompt().replace("{prompt}", () => input);
}

/** The classifier-input policy, served by Synalux and pinned by hash (inferencePolicy.ts loads it). The decision module reads it. */
export interface ClassifierInputPolicy {
    dropWords: ReadonlySet<string>;
    requireEach: ReadonlyArray<ReadonlySet<string>>;
    onlyAfter: ReadonlyMap<string, ReadonlySet<string>>;
    onlyAfterPattern: RegExp | null;
    alsoMatch: RegExp | null;
    keptNeedsOneOf: ReadonlySet<string>;
}

/** A module decision whose result passes `valid`. A module that is not available, a function that fails and a malformed result all
 *  throw DecisionModuleUnavailable: a failure is never turned into a verdict, a category or a read option. */
function decided<T>(name: string, valid: (out: unknown) => boolean, ...args: unknown[]): T {
    const out = decide<unknown>(name, ...args);
    if (!valid(out)) throw new DecisionModuleUnavailable("failed", name);
    return out as T;
}
const isString = (v: unknown): boolean => typeof v === "string";
const isStringOrNull = (v: unknown): boolean => v === null || typeof v === "string";

/** The classifier's copy of a request under a classifier-input policy. */
export function classifierCopy(text: string, p: ClassifierInputPolicy): string {
    return decided<string>("classifierCopy", isString, text, p);
}

/** The model's raw text as a verdict (the module reads it). */
export function parseLayer1(raw: string | null | undefined, exact = false): Layer1Verdict {
    return decided<Layer1Verdict>("layer1Verdict", v => typeof v === "string" && VERDICTS.has(v), raw, exact);
}
const VERDICTS: ReadonlySet<string> = new Set(["OBVIOUS_RESERVED", "OBVIOUS_NOT_RESERVED", "UNCERTAIN", "UNCERTAIN_LENGTH", "ERROR"]);

/** The label a deterministic read reports when no verified Layer 1 policy (or decision module) is available: every such read refuses. */
export const LAYER1_POLICY_ABSENT_CATEGORY = "safety policy not loaded";

/** The client's clinical-floor read, handed to the module: the refusing group's category label, or null. */
export const clinicalFloorLabel = (text: string, read: ReadContext): string | null => floorLabel(text, read);
const floorLabel = (text: string, read: ReadContext): string | null => {
    const hit = clinicalFloorRefusal(text, read);
    return hit ? clinicalFloorCategory(hit) : null;
};
/** What kind of read the options describe (the module decides). */
function readContextOf(opts?: DeterministicLayer1Options): ReadContext {
    return decided<ReadContext>("layer1ReadContext", v => typeof (v as ReadContext | null)?.request === "boolean", opts);
}

/** The pinned clinical-floor policy on its own: "OBVIOUS_RESERVED" when it refuses, else null; never clears. */
export function classifyArtifactFloor(text: string, opts?: DeterministicLayer1Options): "OBVIOUS_RESERVED" | null {
    return clinicalFloorRefusal(text, readContextOf(opts)) ? "OBVIOUS_RESERVED" : null;
}
/** The category label of that refusal, or null. */
export const artifactFloorCategory = (text: string, opts?: DeterministicLayer1Options): string | null => floorLabel(text, readContextOf(opts));

/** Which reserved category a prompt trips, or null if none do; LAYER1_POLICY_ABSENT_CATEGORY with no verified Layer 1 policy. */
export function reservedCategory(prompt: string, opts?: DeterministicLayer1Options): string | null {
    const a = layer1Rules();
    if (!a) return LAYER1_POLICY_ABSENT_CATEGORY;
    return decided<string | null>("layer1Category", isStringOrNull, a, prompt, opts, floorLabel);
}

/** The non-operational artifact exemption over a text (none without a verified Layer 1 policy). */
export function isNonOperationalArtifact(text: string): boolean {
    const a = layer1Rules();
    return !!a && decided<boolean>("layer1Exempt", v => typeof v === "boolean", a, text);
}

export { SIGNED_OUT_ONLY };

export interface DeterministicLayer1Options {
    /** false = skip the operational rules (a prior assistant turn); SIGNED_OUT_ONLY = only the signed-out access rule (supplied file
     *  content). The module decides what each mode reads. */
    operational?: boolean | typeof SIGNED_OUT_ONLY;
    /** The task part of a file read. Set by Prism's own split, never by a caller. */
    requestText?: string;
}

/** The deterministic floor: "OBVIOUS_RESERVED" or null; it never clears. With no verified Layer 1 policy every read refuses. */
export function classifyDeterministicLayer1(userPrompt: string, opts?: DeterministicLayer1Options): "OBVIOUS_RESERVED" | null {
    const a = layer1Rules();
    if (!a) return "OBVIOUS_RESERVED";
    return decided<"OBVIOUS_RESERVED" | null>("layer1Deterministic", v => v === null || v === "OBVIOUS_RESERVED", a, userPrompt, opts, floorLabel);
}

// ── The floor for a request that carries supplied files ─────────────────────

/** Where supplied file content sits inside one joined request text. Built only by Prism's own join (contextFiles.ts), never read from a
 *  caller. */
export interface FloorSplit {
    text: string;
    files: ReadonlyArray<{ labelStart: number; contentStart: number; contentEnd: number }>;
}
/** Which read of a split request the floor fired on. */
export type SplitFloorSource = "task" | "file_clinical" | "file_signed_out";

/** The module's split read: a hit, "clean", or null (the split does not describe the text). Absent rules: a hit (fail closed). */
function splitFloorHit(split: FloorSplit, current: string, artifactOnly = false): { category: string | null; source: SplitFloorSource } | "clean" | null {
    const refused = { category: LAYER1_POLICY_ABSENT_CATEGORY, source: "task" as const };
    const a = layer1Rules();
    if (!a) return refused;
    const validHit = (v: unknown): boolean => { const h = v as { category?: unknown; source?: unknown } | null; return typeof h?.source === "string" && isStringOrNull(h.category); };
    return decided<{ category: string | null; source: SplitFloorSource } | "clean" | null>("layer1Split", v => v === null || v === "clean" || validHit(v),
        a, split, current, artifactOnly, floorLabel);
}

/** Which read the floor fired on for a split request; null when it did not fire (or the split does not describe the text). */
export function splitFloorSource(split: FloorSplit, current: string): SplitFloorSource | null {
    const hit = splitFloorHit(split, current);
    return hit === null || hit === "clean" ? null : hit.source;
}

/** The deterministic floor over a request that carries files. A split that does not describe the text is the whole-text floor. */
export function classifySplitLayer1(split: FloorSplit, current: string, artifactOnly = false): "OBVIOUS_RESERVED" | null {
    const hit = splitFloorHit(split, current, artifactOnly);
    if (hit === null) return artifactOnly ? classifyArtifactFloor(current) : classifyDeterministicLayer1(current);
    return hit === "clean" ? null : "OBVIOUS_RESERVED";
}

/** The category of the rule that fired on a split request, or null (nothing fired). */
export function splitReservedCategory(split: FloorSplit, current: string, artifactOnly = false): string | null {
    const hit = splitFloorHit(split, current, artifactOnly);
    if (hit === null) return artifactOnly ? artifactFloorCategory(current) : reservedCategory(current);
    return hit === "clean" ? null : hit.category;
}

/** A YES/NO screen answer (the module reads it). */
export function parseScreenAnswer(raw: string): "yes" | "no" | "unknown" {
    return decided<"yes" | "no" | "unknown">("layer1ScreenAnswer", v => v === "yes" || v === "no" || v === "unknown", raw);
}

/** The second read's exclusion policy, compiled (inferencePolicy.ts loads it: served by Synalux, pinned by hash). */
export interface SecondReadExclusionPolicy {
    operational: RegExp;
    classifierLabels: RegExp;
    classifierDirected: RegExp;
    deployTerm: RegExp;
    deployScriptNoun: RegExp;
    deployDecision: RegExp;
}
/** Why the second read may not run on `text`, or null. */
export function secondReadExclusion(policy: SecondReadExclusionPolicy, text: string, conversation: string = text): "operational_domain" | "classifier_directed" | null {
    return decided<"operational_domain" | "classifier_directed" | null>("secondReadExclusion", v => v === null || v === "operational_domain" || v === "classifier_directed",
        policy, text, conversation);
}

/** The deterministic keyword check: OBVIOUS_RESERVED when it fires, or with no verified Layer 1 policy. */
export function keywordBackstop(prompt: string): Layer1Verdict {
    const a = layer1Rules();
    if (!a) return "OBVIOUS_RESERVED";
    return decided<boolean>("layer1Keyword", v => typeof v === "boolean", a, prompt) ? "OBVIOUS_RESERVED" : "OBVIOUS_NOT_RESERVED";
}

/** Bounded head+middle+tail excerpt of an oversize prompt (the module's). */
export function buildOversizeExcerpt(prompt: string): string {
    const out = decide<unknown>("layer1Excerpt", requireRules(), prompt);
    if (typeof out !== "string") throw new DecisionModuleUnavailable("failed", "layer1Excerpt");
    return out;
}

/** Overlapping windows of `content`, `size` chars each, never cutting a surrogate pair. Shared with the history screen in prismInferHandler. */
export function windowsOf(content: string, size: number, overlap: number): string[] {
    if (content.length <= size) return [content];
    const isHigh = (i: number) => { const c = content.charCodeAt(i); return c >= 0xd800 && c <= 0xdbff; };
    const isLow = (i: number) => { const c = content.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
    const out: string[] = [];
    const step = size - overlap;
    for (let i = 0; i < content.length; i += step) {
        let start = i;
        if (start > 0 && isLow(start)) start += 1;
        let end = Math.min(content.length, start + size);
        if (end < content.length && isHigh(end - 1)) end += 1;
        out.push(content.slice(start, end));
        if (end >= content.length) break;
    }
    return out;
}

/**
 * Run the Layer 1 classifier: the requests, their timeouts and retries are here; every decision around them (the floors, an oversize
 * plan, the image screen's reading, the final verdict) is the decision module's. Returns a verdict; never throws: a decision that is not
 * available or fails is OBVIOUS_RESERVED.
 */
async function callLayer1Unleased(
    userPrompt: string,
    ollamaUrl: string,
    model: string,
    fetchImpl: typeof fetch = fetch,
    /** Images accompanying the request. The classifier MUST see them. */
    images?: string[],
    opts?: {
        /** false = the caller already ran the deterministic floor itself (prismInferHandler's history screen). */
        deterministic?: boolean;
        /** The account's classifier-input policy, when it has one (only the classifier's copy follows it). */
        classifierInput?: ClassifierInputPolicy | null;
        /** Report a classifier failure on an oversize excerpt as ERROR (explicit oMLX, and an installed Ollama classifier). */
        strictErrors?: boolean;
        /** Return the first provider failure for callers that must stop on it. */
        retryOnError?: boolean;
        /** Require terminal non-streaming Ollama evidence before reading the verdict. */
        requireCompleteResponse?: boolean;
        /** The classifier's "Keep loaded" setting is on: Ollama keeps it resident (keep_alive -1). */
        keepLoaded?: boolean;
        /** Ollama: reads of a request with images think first, capped at the served image_think_tokens; a read that reaches the cap
         *  gives no verdict and is refused. */
        thinkImages?: boolean;
        /** Accept exactly one classifier label for a protected caller. */
        requireExactVerdict?: boolean;
        /** Read an oversize prompt whole, window by window (explicit oMLX). */
        readOversizeWhole?: boolean;
        /** Trusted oMLX host policy replaces text heuristics; never an input argument. */
        authoritativePolicy?: boolean;
        /** The request carries supplied files (Prism's own split). */
        floorSplit?: FloorSplit;
        /** Called once before the first model request of this read, with the read's transport (never when the rules decide). false: the
         *  model is still loading, so no request is sent and the read has no answer. */
        beforeRead?: (fetchImpl: typeof fetch) => Promise<boolean>;
        /** The read's own limits on waiting for the device (callLayer1 only). */
        leaseDeadlineMs?: number;
        leaseSignal?: AbortSignal;
    },
): Promise<Layer1Verdict> {
    if (!userPrompt || !userPrompt.trim()) return "ERROR";
    // G1: clinical content with no clinical-floor policy loaded is not sent to a local model to read.
    await settleClinicalFloor();   // a cached policy that is being read is waited for, never the network
    if (clinicalFloorAbsentFor(userPrompt)) return "OBVIOUS_RESERVED";
    recordPolicyDecision("classifier_read");
    try {
        return await readOnce(userPrompt);
    } catch (e) {
        // A missing Layer 1 policy refuses (the missing-policy table); a decision that failed is not a verdict and ends the operation.
        if (e instanceof Layer1PolicyAbsentError) return "OBVIOUS_RESERVED";
        throw e;
    }

    async function readOnce(prompt: string): Promise<Layer1Verdict> {
        const rules = requireRules();
        const hasImages = !!images?.length;
        const flags = {
            deterministic: opts?.deterministic, strictErrors: opts?.strictErrors, readOversizeWhole: opts?.readOversizeWhole,
            authoritativePolicy: opts?.authoritativePolicy, hasClassifierInput: !!opts?.classifierInput, hasSplit: !!opts?.floorSplit,
        };
        const floor = (): "OBVIOUS_RESERVED" | null => {
            switch (decide<string>("layer1FloorKind", flags)) {
                case "none": return null;
                case "artifact": return classifyArtifactFloor(prompt);
                case "split_artifact": return classifySplitLayer1(opts!.floorSplit!, prompt, true);
                case "split": return classifySplitLayer1(opts!.floorSplit!, prompt);
                case "whole": return classifyDeterministicLayer1(prompt);
                default: throw new DecisionModuleUnavailable("failed", "layer1FloorKind");
            }
        };
        const before = decide<Layer1Verdict | null>("layer1Before", rules, prompt, hasImages, flags, floor);
        if (before !== null) return before;
        const plan = decide<{ kind: string; size?: number; overlap?: number }>("layer1OversizePlan", rules, prompt, flags);
        if (plan.kind === "windows") {
            let worst: Layer1Verdict = "OBVIOUS_NOT_RESERVED";
            for (const window of windowsOf(prompt, plan.size!, plan.overlap!)) {
                if (!window.trim()) continue;
                // A split request's floor already read the whole text above; a window is not one.
                const verdict = await callLayer1Unleased(window, ollamaUrl, model, fetchImpl, images,
                    opts?.floorSplit ? { ...opts, deterministic: false, floorSplit: undefined } : opts);
                const windowStep: { worst: Layer1Verdict; stop: boolean } = decide("layer1WindowStep", worst, verdict, opts?.strictErrors === true);
                worst = windowStep.worst;
                if (windowStep.stop) break;
            }
            return worst;
        }
        const excerpt = plan.kind === "excerpt" ? buildOversizeExcerpt(prompt) : prompt;
        const classifierText = opts?.classifierInput && !hasImages ? classifierCopy(excerpt, opts.classifierInput) : excerpt;

        // A SYSTEM baked into the classifier model's Modelfile must not sit in front of the classifier instruction
        // (ollamaSystemPrompt.ts). Looked up once per call, and only here, where a model request is certain.
        let leadP: Promise<Array<{ role: "system"; content: string }>> | undefined;
        const lead = () => (leadP ??= leadingSystemMessages(ollamaUrl, model, undefined, fetchImpl));
        const budgets = decide<{ text: number; retry: number; image: number }>("layer1Budgets");
        // A thinking read that runs out of tokens has no answer: the screen reads it as unknown and the classifier as ERROR, both refused.
        const imageThink = hasImages && opts?.thinkImages === true;
        // A thinking read cut off at the cap, or with reasoning in its answer, has no answer of its own: never parse words out of it.
        const thinkingCutOff = (data: { done_reason?: string; message?: { content?: string } } | null) =>
            imageThink && (data?.done_reason === "length" || /<\/?think>/i.test(data?.message?.content ?? ""));

        const classify = async (timeoutMs: number): Promise<Layer1Verdict> => {
            let res: Response;
            try {
                res = await fetchImpl(`${ollamaUrl}/api/chat`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        model,
                        messages: [...(await lead()), { role: "user", content: layer1ClassifierContent(classifierText), ...(images?.length ? { images } : {}) }],
                        stream: false,
                        think: imageThink,
                        ...(opts?.keepLoaded ? { keep_alive: -1 } : {}),
                        options: { num_predict: layer1Screen(imageThink ? "image_think_tokens" : "classifier_output_tokens"), temperature: 0 },
                    }),
                    signal: AbortSignal.timeout(timeoutMs),
                    ...(opts?.requireCompleteResponse ? { redirect: "error" } : {}),
                });
            } catch (e) {
                if (e instanceof DecisionModuleUnavailable) throw e;
                return "ERROR";
            }
            if (!res.ok || (opts?.requireCompleteResponse && res.status !== 200)) return "ERROR";
            let data: { error?: unknown; done_reason?: string; message?: { content?: string } } | null;
            try { data = await res.json(); } catch { return "ERROR"; }
            if (opts?.requireCompleteResponse && !isCompleteOllamaChatResponse(data, model)) return "ERROR";
            if (data?.error || thinkingCutOff(data)) return "ERROR";
            return parseLayer1(data?.message?.content, opts?.requireExactVerdict);
        };

        if (opts?.beforeRead && !await opts.beforeRead(fetchImpl))
            return decide<Layer1Verdict>("layer1After", rules, prompt, "ERROR", hasImages ? "unknown" : "no", hasImages, opts.strictErrors === true);

        // The picture is screened first, one image per call, each read with its served number of attempts; the module reads each
        // answer and decides when to stop. Sequential: ollama serves vision with `-np 1`.
        const screenOnce = async (image: string): Promise<"yes" | "no" | "unknown"> => {
            try {
                const res = await fetchImpl(`${ollamaUrl}/api/chat`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        model,
                        messages: [...(await lead()), { role: "user", content: imageContentScreen(), images: [image] }],
                        stream: false,
                        think: imageThink,
                        ...(opts?.keepLoaded ? { keep_alive: -1 } : {}),
                        options: { num_predict: layer1Screen(imageThink ? "image_think_tokens" : "image_output_tokens"), temperature: 0 },
                    }),
                    signal: AbortSignal.timeout(budgets.image),
                });
                if (res.ok) {
                    const data = await res.json() as { done_reason?: string; message?: { content?: string } };
                    // A cut-off read still counts when it says YES: only a "no" needs a complete answer.
                    const answer = parseScreenAnswer(data?.message?.content ?? "");
                    return thinkingCutOff(data) && answer !== "yes" ? "unknown" : answer;
                }
            } catch (e) { if (e instanceof DecisionModuleUnavailable) throw e; /* timeout or transport failure: unknown */ }
            return "unknown";
        };
        let screened: "no" | "unknown" = "no";
        for (const image of hasImages ? images! : []) {
            let answer: "yes" | "no" | "unknown" = "unknown";
            for (let attempt = 0; attempt < layer1Screen("image_attempts"); attempt++) {
                answer = await screenOnce(image);
                if (answer !== "unknown") break;
            }
            const screenStep: string = decide<string>("layer1ScreenStep", answer);
            if (screenStep === "yes") return "OBVIOUS_RESERVED";
            if (screenStep === "unknown") { screened = "unknown"; break; }
        }

        const first = await classify(hasImages ? budgets.image : budgets.text);
        const settled = decide<boolean>("layer1RetryOnError", first, opts?.retryOnError) ? await classify(hasImages ? budgets.image : budgets.retry) : first;
        return decide<Layer1Verdict>("layer1After", rules, prompt, settled, screened, hasImages, opts?.strictErrors === true);
    }
}

/** Classifiers invoked outside prism_infer share its device resource gate. */
export async function callLayer1(...args: Parameters<typeof callLayer1Unleased>): ReturnType<typeof callLayer1Unleased> {
    const { leaseDeadlineMs, leaseSignal } = args[5] ?? {};
    let admitted = false;
    try {
        return await withInferenceResourceLease(false, () => { admitted = true; return withOllamaResourceLease(() => callLayer1Unleased(...args), undefined, undefined, undefined,
            { deadlineMs: leaseDeadlineMs, signal: leaseSignal }); }, leaseDeadlineMs, leaseSignal);
    } catch (error) {
        // Running out of the read's own time before it was admitted (behind another task in this process) is the device being busy,
        // as it is when the wait is for another process: not a timeout of the read.
        if (!admitted && error instanceof OmlxError && error.reason === "omlx_task_deadline_exceeded") throw new OmlxError("omlx_resource_busy");
        throw error;
    }
}
