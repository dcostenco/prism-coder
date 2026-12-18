/**
 * L1 Safety Gate — deterministic crisis/medical interception for prism_infer.
 *
 * Runs BEFORE model output reaches the caller. High precision, low recall: it intercepts only text that the served policy unambiguously
 * marks (input) or replaces (output). This is a backstop, not a comprehensive filter.
 *
 * Nothing of the policy is in this package. Synalux serves the patterns as the pinned "safety-gate" artifact, and the replies and the
 * rules that choose them in the pinned decision module (decisionModule.ts); this file evaluates the served patterns with the generic
 * matcher and calls the module. With no verified gate or module every check throws DecisionModuleUnavailable, which callers treat as
 * intercepted (fail closed): nothing is generated and the request is handed to the host.
 */
import { DecisionModuleUnavailable } from "./decisionModule.js";
import { activePolicySnapshot, decide } from "./thinPolicy.js";
import { firstSafetyGroup, type SafetyGate } from "./thinPolicyEval.js";

const gate = (): SafetyGate | null => activePolicySnapshot().safety_gate as unknown as SafetyGate | null;
/** The served gate of the operation in progress; absent, a failure (never "no match"). */
function requireGate(): SafetyGate {
    const g = gate();
    if (!g) throw new DecisionModuleUnavailable("absent", "safety_gate");
    return g;
}
/** The client's generic matcher, handed to the module. */
const match = (groups: SafetyGate["input"], normalized: string): string | null => firstSafetyGroup(groups, normalized);

const textOrNull = (value: unknown, fn: string): string | null => {
    if (value === null || typeof value === "string") return value;
    throw new DecisionModuleUnavailable("failed", fn);
};

/** Whether the operation in progress has a verified safety gate and a decision module to answer it. */
export const safetyGateLoaded = (): boolean => gate() !== null && activePolicySnapshot().decisions !== null;

/** The text form every safety read compares (the served module's normalisation). */
export function normalize(text: string): string {
    const out = decide<unknown>("safetyNormalize", text);
    if (typeof out !== "string") throw new DecisionModuleUnavailable("failed", "safetyNormalize");
    return out;
}

/** The reply that intercepts `text` as input, or null. `coding`: the request is a coding session (isCodingSession). Throws
 *  DecisionModuleUnavailable when the gate or the module is not available or fails. */
export function checkInputSafety(text: string, coding = false): string | null {
    return textOrNull(decide("safetyInput", requireGate(), text, { coding }, match), "safetyInput");
}

/** The reply for the first user text that is a crisis, or null (the one reply given when another mandatory policy is absent). */
export function crisisReplyIfAny(texts: readonly string[]): string | null {
    return textOrNull(decide("safetyCrisisReply", requireGate(), texts, match), "safetyCrisisReply");
}

/** What may be served for `text`: itself, or the reply that replaces it (with the reason when the clinical floor replaced it).
 *  `gatePassed` runs when the served output gate let the text through; `doseAdvice` is the clinical floor's read of the final text. */
export function checkOutputSafety(text: string, opts: { coding?: boolean; gatePassed?: () => void; doseAdvice?: (text: string) => boolean } = {}): { text: string; reason?: string } {
    const out = decide<unknown>("safetyOutput", requireGate(), text, { coding: opts.coding === true }, match,
        { gatePassed: opts.gatePassed ?? (() => {}), doseAdvice: opts.doseAdvice ?? (() => false) });
    const result = out as { text?: unknown; reason?: unknown } | null;
    if (!result || typeof result.text !== "string" || (result.reason !== undefined && typeof result.reason !== "string")) {
        throw new DecisionModuleUnavailable("failed", "safetyOutput");
    }
    return result.reason === undefined ? { text: result.text } : { text: result.text, reason: result.reason as string };
}

/** The served replies that mark a text as a safety notice rather than content. */
export function safetyNotices(): ReadonlySet<string> {
    const out = decide<unknown>("safetyNotices");
    if (!Array.isArray(out) || !out.every(t => typeof t === "string")) throw new DecisionModuleUnavailable("failed", "safetyNotices");
    return new Set(out as string[]);
}
