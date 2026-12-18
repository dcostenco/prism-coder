import { parseRouteCalls, parseRouteOutput } from "./routeContract.js";

/** JSON with object keys sorted at every level: the same arguments in any order give one string. */
function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

/**
 * Quality Gate — deterministic check for obvious inference failures.
 *
 * NARROW by design: only high-precision signals that rarely false-positive.
 * Does NOT judge correctness — that's the grounding verifier's job.
 * Does NOT use refusal regex (too many false positives on legitimate output).
 *
 * Returns: { pass: boolean, reason?: string }
 */

export interface QualityGateResult {
    pass: boolean;
    reason?: string;
}

/**
 * Code mode's loop: the same block of non-blank lines 5 times in a row, with a line over 10
 * characters in it. Lines compare exactly (trimmed), so copies that differ in any character,
 * a comment or spacing included, are not a loop. Source code repeats lines across a file; a
 * loop repeats them back to back.
 */
function codeRepeatsBackToBack(text: string): boolean {
    const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
    for (let size = 1; size * 5 <= lines.length; size++) {
        // Five copies of a block of `size` lines = 4 * size lines in a row each equal to the line `size` later.
        let run = 0;
        for (let i = 0; i + size < lines.length; i++) {
            run = lines[i] === lines[i + size] ? run + 1 : 0;
            if (run === 4 * size && lines.slice(i + 1 - run, i + 1 - run + size).some(line => line.length > 10)) return true;
        }
    }
    return false;
}

/**
 * Signal 5 — Tool-call bleed: pipe-delimited format leaking into non-tool turns.
 * Matches <|tool_call|> and <|tool_call_end|> only — NOT angle-bracket <tool_call> variants
 * (those are normalized by normalizeToolCallFormat, not gated as failures).
 */
export const TOOL_CALL_BLEED_RE = /<\|tool_call\|>|<\|tool_call_end\|>/;

/**
 * Check if a model response passes the quality gate.
 * @param stripped  Response AFTER think-stripping (use stripThink first)
 * @param thinkOnly  True if the response was only <think> blocks with no answer
 * @param finishReason  Ollama's finish_reason if available (e.g. "length" = truncated)
 * @param mode  Inference mode — "route": empty only when blank; "chat": empty only with no letter or digit; "code"/unset: 4 chars or fewer
 * @param options.allowParallelCalls  Route mode: a reply of several complete calls is valid
 */
export function passesQualityGate(
    stripped: string,
    thinkOnly: boolean,
    finishReason?: string,
    mode?: "route" | "code" | "chat",
    options: { allowParallelCalls?: boolean } = {},
): QualityGateResult {
    // Signal 1: Think-only — model reasoned but produced no answer (check before empty)
    if (thinkOnly) {
        return { pass: false, reason: "think_only" };
    }

    // Signal 2: Mode-aware empty floor.
    // Route legitimately returns 1–4 char labels ("P1", "YES", "CO4", "FIXED").
    // Chat answers can be one short value: a follow-up asking "what is x times
    // 6?" is correctly answered "42". A length floor would throw correct short
    // chat answers away and, when cloud is allowed, re-ask them of the cloud. So chat
    // is empty only when it has no letter or digit at all.
    // Code keeps <5: a 1–4 char code answer ("Hi", "DONE") is not an answer.
    const trimmed = stripped.trim();
    const empty =
        mode === "route" ? trimmed.length === 0
        : mode === "chat" ? !/[\p{L}\p{N}]/u.test(trimmed)
        : trimmed.length <= 4;
    if (empty) {
        return { pass: false, reason: "empty_response" };
    }

    // Signal 3: Hard truncation — Ollama reports finish_reason="length"
    // meaning the model hit num_predict before finishing
    if (finishReason === "length") {
        return { pass: false, reason: "hard_truncation" };
    }

    // Several complete calls, when the caller asked for them (route mode). The
    // envelopes repeat by design, so the prose loop checks below would fail any
    // three calls; a loop here is the same call again and again.
    if (mode === "route" && options.allowParallelCalls) {
        const several = parseRouteCalls(stripped);
        if (several.kind === "tool_calls") {
            const seen = new Map<string, number>();
            for (const c of several.calls) {
                const key = canonicalJson([c.name, c.args]);
                seen.set(key, (seen.get(key) ?? 0) + 1);
                if ((seen.get(key) ?? 0) >= 3) return { pass: false, reason: "loop_detected" };
            }
            return { pass: true };
        }
    }

    // Signal 5: Tool-call bleed. The pipe envelope is invalid in chat/code,
    // but it is the canonical trained output in route mode. Route mode parses
    // the whole envelope and fails only when the contract is malformed.
    if (TOOL_CALL_BLEED_RE.test(stripped)) {
        if (mode === "route") {
            const parsedRoute = parseRouteOutput(stripped);
            if (parsedRoute.kind === "tool_call") {
                // Continue through the remaining generic loop checks.
            } else {
                return { pass: false, reason: "route_tool_call_malformed" };
            }
        } else {
            return { pass: false, reason: "tool_call_bleed" };
        }
    }

    // Signal 4: Exact-loop detection (two passes).
    //
    // Pass A (prose-only, threshold ≥3): strip structural markdown that
    // naturally repeats (code blocks, tables, headings, bold labels).
    // Catches loops in explanatory text.
    const proseOnly = stripped
        .replace(/```[\s\S]*?```/g, "")
        .replace(/^\|.*\|$/gm, "")
        .replace(/^#{1,6}\s+.*$/gm, "")
        .replace(/^[\s*-]*\*{1,2}[^*]+\*{1,2}:?\s*$/gm, "");
    const proseSentences = proseOnly.split(/[.!?\n]+/).map(s => s.trim()).filter(s => s.length > 10);
    // Plain source code often repeats structural lines across methods. In code
    // mode those are not prose loops, and splitting on "." corrupts member
    // access (`node = self.root` becomes `node = self`). Pass B below still
    // catches egregious repetition: back to back in code mode.
    if (mode !== "code" && proseSentences.length >= 6) {
        const counts = new Map<string, number>();
        for (const s of proseSentences) {
            const key = s.toLowerCase();
            counts.set(key, (counts.get(key) ?? 0) + 1);
            if ((counts.get(key) ?? 0) >= 3) {
                return { pass: false, reason: "loop_detected" };
            }
        }
    }

    // Pass B (full text, threshold ≥5): catches egregious loops hidden
    // inside fake code blocks or other structural elements. Higher
    // threshold avoids false positives on legitimate prose patterns.
    // In code mode, periods are member-access operators, not sentence
    // boundaries. Splitting `input.length` at "." made several different
    // loops share the fragment `while (i < input` and falsely counted it as
    // repeated output; code mode compares whole lines, back to back.
    const fullTextUnits = mode === "code"
        ? stripped.split(/\n+/)
        : stripped.split(/[.!?\n]+/);
    const allSentences = fullTextUnits
        .map(s => s.trim())
        .filter(s => s.length > 10);
    // Code repeats lines across a file by design: the same setup line in several
    // tests, a column in several tables, the "file" key of several edits. Counting
    // them anywhere would fail correct multi-edit answers, so code mode counts
    // only repetition back to back.
    if (mode === "code") {
        if (allSentences.length >= 10 && codeRepeatsBackToBack(stripped)) {
            return { pass: false, reason: "loop_detected" };
        }
    } else if (allSentences.length >= 10) {
        const counts = new Map<string, number>();
        for (const s of allSentences) {
            const key = s.toLowerCase();
            counts.set(key, (counts.get(key) ?? 0) + 1);
            if ((counts.get(key) ?? 0) >= 5) {
                return { pass: false, reason: "loop_detected" };
            }
        }
    }

    return { pass: true };
}
