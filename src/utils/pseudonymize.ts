/**
 * The pseudonymized copy for the cloud confirmation of a local answer. The decision module builds it on this device (identifiers replaced
 * by stable tokens; the mapping never leaves the device) and says whether it may be sent: a copy that is not sendable is never sent, and
 * the local verdict stands, as when cloud is off.
 */
import { DecisionModuleUnavailable } from "./decisionModule.js";
import { decide } from "./thinPolicy.js";

export interface PseudonymizedCheck {
    messages: { role: "user" | "assistant"; content: string }[];
    prompt: string;
    answer: string;
    /** How many distinct identifiers were replaced. */
    replaced: number;
    /** False when the copy must not be sent. */
    sendable: boolean;
}

export function pseudonymizeForCheck(messages: readonly { role: "user" | "assistant"; content: string }[], prompt: string, answer: string): PseudonymizedCheck {
    const out = decide<PseudonymizedCheck>("pseudonymizeForCheck", messages, prompt, answer);
    if (!out || typeof out.sendable !== "boolean" || typeof out.prompt !== "string" || typeof out.answer !== "string" || !Array.isArray(out.messages))
        throw new DecisionModuleUnavailable("failed", "pseudonymizeForCheck");
    return out;
}
