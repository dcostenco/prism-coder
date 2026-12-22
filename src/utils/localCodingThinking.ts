/**
 * Own record (not a field of the strict local_coding_config_v2 record, which older Prism versions reject when it has unknown keys).
 * An approved host execution never re-reads it because preparation froze the value into the task.
 */

import { getSetting } from "../storage/configStorage.js";
import { inApprovedExecution } from "./approvedExecutionScope.js";

export const LOCAL_CODING_THINKING_KEY = "local_coding_thinking_v1";

export const CODER_THINKING_CHOICES = ["auto", "on", "off"] as const;
export type CoderThinking = typeof CODER_THINKING_CHOICES[number];

export interface LocalCodingThinking { coder?: CoderThinking }

function isPlainObject(v: unknown): v is Record<string, unknown> {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

export function parseLocalCodingThinking(value: unknown): LocalCodingThinking {
    if (!isPlainObject(value)) throw new Error("local_coding_thinking_invalid");
    const keys = Object.keys(value);
    if (keys.length === 0) return {};
    if (keys.length !== 1 || keys[0] !== "coder") throw new Error("local_coding_thinking_invalid");
    const coder = value.coder;
    if (typeof coder !== "string" || !(CODER_THINKING_CHOICES as readonly string[]).includes(coder)) {
        throw new Error("local_coding_thinking_invalid");
    }
    return { coder: coder as CoderThinking };
}

export async function readCoderThinking(): Promise<CoderThinking> {
    try {
        const raw = await getSetting(LOCAL_CODING_THINKING_KEY, "", { fresh: true });
        if (!raw) return "auto";
        const parsed = parseLocalCodingThinking(JSON.parse(raw));
        return parsed.coder ?? "auto";
    } catch {
        return "auto";
    }
}

/** Why a saved On was left out of an Ollama call: the model reports no thinking capability, or could not be asked. */
export type CoderThinkingNotApplied = "no_thinking_capability" | "capability_unknown";

/** `canThink` asks Ollama whether a model reports the thinking capability; without it (a task being prepared) On is taken as saved. */
export async function withSavedCoderThinking<T extends { mode?: string; local_backend?: string; local_role?: string; local_model?: string; images?: unknown[]; think?: boolean }>(
    args: T,
    read: () => Promise<CoderThinking> = readCoderThinking,
    options: { preparing?: boolean; canThink?: (model: string) => Promise<boolean>; notApplied?: (why: CoderThinkingNotApplied) => void } = {},
): Promise<T> {
    // Preparing a host task freezes the current choice into the new packet, also when that preparation runs inside
    // another approved task (a coding-mode memory query prepares its own prism_infer packet). Only the execution of a
    // prepared packet never re-reads the record.
    if (!options.preparing && inApprovedExecution()) return args;
    if (args.local_backend !== "ollama" && args.local_backend !== "omlx") return args;
    if (args.mode !== "code") return args;
    if ((args.local_role ?? "coder") !== "coder") return args;
    if (args.images?.length) return args;
    if (args.think !== undefined) return args;

    const choice = await read();
    if (choice === "off") return { ...args, think: false };
    if (choice !== "on") return args;
    // Ollama answers HTTP 400 to think on a model without the capability, so On reaches only a model that reports it.
    if (args.local_backend === "ollama" && options.canThink) {
        const able = args.local_model ? await options.canThink(args.local_model).catch(() => undefined) : undefined;
        if (!able) {
            options.notApplied?.(able === false ? "no_thinking_capability" : "capability_unknown");
            return args;
        }
    }
    return { ...args, think: true };
}
