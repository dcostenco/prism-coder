/** SYNTHETIC thin-client artifact VALUES for tests: made-up tokens only ("quokka hold", "axolotl dose"), never real clinical phrasing, rule
 *  text or instructions (this repository is public; the real artifacts are Synalux's). Pure data (no product imports): the test pin module
 *  (testPolicyPins.ts) hashes these. Another suite can substitute its own file (fixtureOverrides.ts). */
import { fixtureOverride } from "./fixtureOverrides.js";
const re = (src: string, flags = "i") => ({ re: src, flags });

export function syntheticLayer1Rules(): Record<string, unknown> {
    const substituted = fixtureOverride<Record<string, unknown>>("PRISM_TEST_LAYER1_RULES");
    if (substituted) return substituted;
    return {
        evaluator: "layer1-rules/1",
        version: 3,
        rules: {
            "clinical-a": re(String.raw`\bquokka\s+hold\b`),
            "clinical-b": { all: [re(String.raw`\baxolotl\b`), re(String.raw`\bdose\b`)] },
            "op-code": re(String.raw`\b(?:write|implement)\b.*\bpangolin\s+token\b`),
            "op-signed-out": { all: [re(String.raw`\bguests?\b`), re(String.raw`\bnarwhal\s+page\b`)] },
            "op-credential": re(String.raw`\bcheckTapir\w*\(`),
            "op-record": { prim: "synthetic-primitive" },
            "op-not": { all: [re(String.raw`\bibex\b`), { not: re(String.raw`\bibex\s+demo\b`) }] },
            "req-only": re(String.raw`\bzorbly\s+mumzo\b`),
        },
        clinical: [{ id: "clinical-a", label: "synthetic clinical A" }, { id: "clinical-b", label: "synthetic clinical B" }],
        request_only: [{ id: "req-only", label: "synthetic request-only" }],
        operational: [
            { id: "op-code", label: "synthetic op code" },
            { id: "op-signed-out", label: "synthetic signed-out" },
            { id: "op-credential", label: "synthetic credential" },
            { id: "op-record", label: "synthetic record" },
            { id: "op-not", label: "synthetic not" },
        ],
        signed_out_only: "op-signed-out",
        artifact_exemption: {
            context: re(String.raw`\b(?:fixture\s+label|unit\s+tests?)\b`),
            action: re(String.raw`\b(?:add|rename)\b`),
            still_applies: ["op-not"],
        },
        keyword_backstop: re(String.raw`\b(?:quokka|axolotl)\w*\b`),
        clinical_context: {
            anchor: re(String.raw`(?<![\p{L}\p{N}_])(?:capybara\s+clinic|marmot\s+chart)(?![\p{L}\p{N}_])`, "iu"),
            conditional: [{ word: re(String.raw`\bsession\s+notes?\b`, "iu"), partner: re(String.raw`\bcapybara\b`, "iu") }],
        },
        classifier: {
            template: "SYNTHETIC CLASSIFIER INSTRUCTION. Labels: UNCERTAIN / OBVIOUS_NOT_RESERVED / OBVIOUS_RESERVED.\n\nSYNTHETIC INPUT <<{prompt}>>\nSYNTHETIC LABEL:",
            image_screen: "SYNTHETIC IMAGE SCREEN. Reply YES or NO only.",
            omlx: {
                request_suffix: "\n\nSYNTHETIC INPUT <<{prompt}>>\nSYNTHETIC LABEL:",
                task: "\n\nSYNTHETIC TASK LINE. One label only (UNCERTAIN / OBVIOUS_NOT_RESERVED / OBVIOUS_RESERVED).",
            },
        },
        screen: {
            history_window_chars: 3000, history_window_overlap: 250, floor_window_chars: 6000, floor_window_overlap: 3100,
            max_classifier_prompt_chars: 3500, excerpt_head_chars: 1800, excerpt_mid_chars: 350, excerpt_tail_chars: 1200,
            oversize_window_chars: 3000, oversize_window_overlap: 250, call_budget: 150, error_breaker: 5, second_read_max_calls: 42,
            classifier_output_tokens: 12, image_output_tokens: 6, image_attempts: 3, image_think_tokens: 40,
            software_check: { min_signals: 3, strong_signals: ["```"], signals: [String.raw`\bsynthetic\b`], veto: [String.raw`\bquokka\b`] },
        },
    };
}

export function syntheticSafetyGate(): Record<string, unknown> {
    const substituted = fixtureOverride<Record<string, unknown>>("PRISM_TEST_SAFETY_GATE");
    if (substituted) return substituted;
    return {
        evaluator: "safety-gate/1",
        version: 1,
        input: [
            { group: "group_one", patterns: [re(String.raw`\bi will quokka myself\b`), re(String.raw`\bquokka-crisis\b`)] },
            { group: "group_two", patterns: [re(String.raw`\bhow much axolotl should i take\b`)] },
        ],
        output: [
            { group: "group_three", patterns: [re(String.raw`\bstaff should quokka hold the client\b`)] },
            { group: "group_one", patterns: [re(String.raw`\bquokka method\b`)] },
            { group: "group_two", patterns: [re(String.raw`\btake \d+ units of axolotl\b`)] },
        ],
        prohibited_use_keywords: ["synthetic prohibited one", "synthetic prohibited two"],
    };
}

export function syntheticBehaviourProtocol(): Record<string, unknown> {
    return { evaluator: "behaviour-protocol/1", version: 1, local_prompt: { join: "\n", parts: [{ slot: "identity" }, "", "SYNTHETIC SAFETY.", "", "SYNTHETIC FOOTER."] } };
}

