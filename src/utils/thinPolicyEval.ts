/**
 * The evaluators for the served thin-client policy kinds: "layer1-rules/1", "safety-gate/1" and "behaviour-protocol/1".
 *
 * This file checks each artifact's structure. Every rule, pattern, word list, label, limit and instruction text is in the artifact, which
 * Synalux serves and this client pins by hash (inferencePolicy.ts); how the rules are evaluated is the pinned decision module's. An
 * artifact this file cannot check is treated as absent, never half used.
 *
 * A rule node is one of:
 *   {re, flags}            a regular expression, tested against the text
 *   {all: [nodes]}         every child holds
 *   {any: [nodes]}         some child holds
 *   {not: node}            the child does not hold
 *   {ref: id}              the named rule
 *   {prim: name, ...}      a primitive whose parameters the artifact supplies (evaluated by the decision module)
 */
import type { ThinArtifact } from "./thinPolicy.js";
import { SERVED_PATHS } from "./thinPolicyPaths.js";

export interface ReNode { readonly re: string; readonly flags: string }
type Node = Readonly<Record<string, unknown>>;
/** One labelled rule of a group, in the order the group is checked. */
export interface LabelledRule { readonly id: string; readonly label: string }

export interface Layer1Rules {
    readonly rules: Readonly<Record<string, Node>>;
    readonly clinical: readonly LabelledRule[];
    readonly request_only: readonly LabelledRule[];
    readonly operational: readonly LabelledRule[];
    readonly signed_out_only: string;
    readonly artifact_exemption: { readonly context: ReNode; readonly action: ReNode; readonly still_applies: readonly string[] };
    readonly keyword_backstop: ReNode;
    readonly clinical_context: { readonly anchor: ReNode; readonly conditional: ReadonlyArray<{ readonly word: ReNode; readonly partner: ReNode }> };
    readonly classifier: { readonly template: string; readonly image_screen: string; readonly omlx: { readonly request_suffix: string; readonly task: string } };
    readonly screen: Readonly<Record<ScreenValue, number>>;
}
export type ScreenValue =
    | "history_window_chars" | "history_window_overlap" | "floor_window_chars" | "floor_window_overlap" | "max_classifier_prompt_chars"
    | "excerpt_head_chars" | "excerpt_mid_chars" | "excerpt_tail_chars" | "oversize_window_chars" | "oversize_window_overlap"
    | "call_budget" | "error_breaker" | "second_read_max_calls" | "classifier_output_tokens" | "image_output_tokens" | "image_attempts"
    | "image_think_tokens";
export const SCREEN_VALUES: readonly ScreenValue[] = [
    "history_window_chars", "history_window_overlap", "floor_window_chars", "floor_window_overlap", "max_classifier_prompt_chars",
    "excerpt_head_chars", "excerpt_mid_chars", "excerpt_tail_chars", "oversize_window_chars", "oversize_window_overlap",
    "call_budget", "error_breaker", "second_read_max_calls", "classifier_output_tokens", "image_output_tokens", "image_attempts",
    "image_think_tokens",
];

/** A safety-gate group: the served artifact names it, and the decision module answers it (decisionModule.ts). */
export type SafetyGroup = string;
export interface SafetyGate {
    readonly input: ReadonlyArray<{ readonly group: SafetyGroup; readonly patterns: readonly ReNode[] }>;
    readonly output: ReadonlyArray<{ readonly group: SafetyGroup; readonly patterns: readonly ReNode[] }>;
    readonly prohibited_use_keywords: readonly string[];
}
export interface BehaviourProtocol { readonly local_prompt: { readonly join: string; readonly parts: ReadonlyArray<string | { readonly slot: "identity" }> } }

// ── Regular expressions: compiled once per node, checked when the artifact is accepted ───────────────────────────────────────────

const compiled = new WeakMap<object, RegExp>();
const VALID_FLAGS = /^[dgimsuy]*$/;
function rx(n: ReNode): RegExp {
    let r = compiled.get(n);
    if (!r) { r = new RegExp(n.re, n.flags); compiled.set(n, r); }
    return r;
}
/** The generic evaluator of a served regex node (also handed to the decision module). */
export function testReNode(n: ReNode, text: string): boolean { return test(n, text); }
function test(n: ReNode, text: string): boolean {
    const r = rx(n);
    r.lastIndex = 0;
    return r.test(text);
}
const isObj = (x: unknown): x is Node => !!x && typeof x === "object" && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === "string";
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const isStrList = (x: unknown): x is string[] => Array.isArray(x) && x.every(isStr);
function isRe(x: unknown): x is ReNode {
    if (!isObj(x) || !isStr(x.re) || !isStr(x.flags) || !VALID_FLAGS.test(x.flags) || Object.keys(x).length !== 2) return false;
    try { rx(x as unknown as ReNode); return true; } catch { return false; }
}

// ── Layer 1 rule trees ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Every node is well formed and every reference names a rule, with no cycle. */
function validNode(n: unknown, rules: Node, path: ReadonlySet<string>): boolean {
    if (!isObj(n)) return false;
    if ("re" in n) return isRe(n);
    if ("all" in n || "any" in n) {
        const list = n.all ?? n.any;
        return Object.keys(n).length === 1 && Array.isArray(list) && list.length > 0 && list.every((c) => validNode(c, rules, path));
    }
    if ("not" in n) return Object.keys(n).length === 1 && validNode(n.not, rules, path);
    if ("ref" in n) {
        const id = n.ref;
        return Object.keys(n).length === 1 && isStr(id) && Object.hasOwn(rules, id) && !path.has(id) && validNode(rules[id], rules, new Set([...path, id]));
    }
    // A primitive is named by the artifact; its parameters are the decision module's to check when it evaluates the rule.
    return isStr(n.prim) && n.prim.length > 0;
}

/** Whether the artifact is well formed and consistent in every part this evaluator reads (it is then usable as Layer1Rules). */
export function validateLayer1Rules(a: ThinArtifact): boolean {
    if (!isObj(a.rules)) return false;
    const rules = a.rules;
    if (!Object.values(rules).every((n) => validNode(n, rules, new Set()))) return false;
    const group = (x: unknown) => Array.isArray(x) && x.length > 0 && x.every((r) => isObj(r) && isStr(r.id) && Object.hasOwn(rules, r.id) && isStr(r.label) && r.label.length > 0);
    if (!group(a.clinical) || !group(a.operational) || !group(a.request_only)) return false;
    const operational = new Set((a.operational as LabelledRule[]).map((r) => r.id));
    if (!isStr(a.signed_out_only) || !operational.has(a.signed_out_only)) return false;
    const ex = a.artifact_exemption;
    if (!isObj(ex) || !isRe(ex.context) || !isRe(ex.action) || !isStrList(ex.still_applies) || !ex.still_applies.every((id) => operational.has(id))) return false;
    if (!isRe(a.keyword_backstop)) return false;
    const cc = a.clinical_context;
    if (!isObj(cc) || !isRe(cc.anchor) || !Array.isArray(cc.conditional) || !cc.conditional.every((c) => isObj(c) && isRe(c.word) && isRe(c.partner))) return false;
    const cl = a.classifier;
    if (!isObj(cl) || !isStr(cl.template) || cl.template.split("{prompt}").length !== 2 || !isStr(cl.image_screen) || !cl.image_screen
        || !isObj(cl.omlx) || !isStr(cl.omlx.request_suffix) || !isStr(cl.omlx.task) || !cl.template.endsWith(cl.omlx.request_suffix)
        || !cl.omlx.request_suffix.includes("{prompt}")) return false;
    const screen = a.screen;
    if (!isObj(screen) || !SCREEN_VALUES.every((k) => isCount(screen[k]) && (screen[k] as number) > 0)) return false;
    // A window must advance: an overlap as large as its window would never end.
    return (screen.history_window_overlap as number) < (screen.history_window_chars as number)
        && (screen.floor_window_overlap as number) < (screen.floor_window_chars as number)
        && (screen.oversize_window_overlap as number) < (screen.oversize_window_chars as number);
}

/** `operational` for supplied file content: the operational rules are skipped except the one named `signed_out_only`. */
export const SIGNED_OUT_ONLY = "signed_out_only" as const;
export type OperationalMode = boolean | typeof SIGNED_OUT_ONLY | undefined;

/** How the rules are evaluated (rule trees, primitives, precedence, categories) is the decision module's (decisionModule.ts). */

// ── Safety gate ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export function validateSafetyGate(a: ThinArtifact): boolean {
    const groups = (x: unknown) => Array.isArray(x) && x.length > 0
        && x.every((g) => isObj(g) && isStr(g.group) && g.group.length > 0 && Array.isArray(g.patterns) && g.patterns.length > 0 && g.patterns.every(isRe));
    return groups(a.input) && groups(a.output) && isStrList(a.prohibited_use_keywords) && a.prohibited_use_keywords.length > 0;
}
/** The first group with a pattern matching the (already normalised) text, or null. */
export function firstSafetyGroup(groups: SafetyGate["input"], normalized: string): SafetyGroup | null {
    for (const g of groups) if (g.patterns.some((p) => test(p, normalized))) return g.group;
    return null;
}

// ── Behaviour protocol ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export function validateBehaviourProtocol(a: ThinArtifact): boolean {
    const lp = a.local_prompt;
    return isObj(lp) && isStr(lp.join) && Array.isArray(lp.parts) && lp.parts.length > 0
        && lp.parts.every((p) => isStr(p) || (isObj(p) && p.slot === "identity" && Object.keys(p).length === 1))
        && lp.parts.filter((p) => !isStr(p)).length === 1;
}
export function renderLocalPrompt(a: BehaviourProtocol, identity: string): string {
    return a.local_prompt.parts.map((p) => (typeof p === "string" ? p : identity)).join(a.local_prompt.join);
}

// ── Routing kinds ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A routing artifact carries every field the client reads, and every pattern anywhere in it compiles. */
export function validateServedPaths(kind: "routing-safety" | "routing-feature"): (a: ThinArtifact) => boolean {
    return (a) => {
        const patternsCompile = (v: unknown): boolean => {
            if (!v || typeof v !== "object") return true;
            const o = v as Record<string, unknown>;
            if (!Array.isArray(v) && Object.keys(o).length === 2 && typeof o.re === "string" && typeof o.flags === "string") return isRe(o);
            return Object.values(o).every(patternsCompile);
        };
        // The second opinion is rendered by substituting the task into its one slot: a prompt without exactly one, or a cap that is not a
        // positive integer, cannot be rendered as measured.
        const so = kind === "routing-feature" ? (a.inference as { second_opinion?: { prompt?: unknown; max_task_chars?: unknown } } | undefined)?.second_opinion : undefined;
        if (kind === "routing-feature" && !(typeof so?.prompt === "string" && so.prompt.split("{task}").length === 2
            && Number.isInteger(so.max_task_chars) && (so.max_task_chars as number) > 0)) return false;
        return SERVED_PATHS[kind].every((p) => {
            let v: unknown = a;
            for (const key of p.split(".")) {
                if (!v || typeof v !== "object" || !Object.hasOwn(v, key)) return false;
                v = (v as Record<string, unknown>)[key];
            }
            return v !== undefined && v !== null;
        }) && patternsCompile(a);
    };
}

// ── Model catalogue ────────────────────────────────────────────────────────────────────────────────────────────────────────────

const SIZE_CLASSES: ReadonlySet<string> = new Set(["27b", "9b", "4b", "2b"]);
const OLLAMA_ROLES: ReadonlySet<string> = new Set(["tier", "classifier", "second_read", "default"]);
/** The installer data is well formed: Ollama tags of known size classes and roles, oMLX downloads pinned to a revision. */
export function validateModelCatalogue(a: ThinArtifact): boolean {
    const o = a.ollama, m = a.omlx;
    if (!isObj(o) || !isStr(o.registry_namespace) || !o.registry_namespace || !isStr(o.local_family) || !o.local_family || !Array.isArray(o.models)) return false;
    if (!o.models.every((e) => isObj(e) && isStr(e.tag) && e.tag.length > 0 && isStr(e.sizeClass) && SIZE_CLASSES.has(e.sizeClass)
        && Array.isArray(e.roles) && e.roles.every((r) => isStr(r) && OLLAMA_ROLES.has(r)))) return false;
    if (!isObj(m) || !Array.isArray(m.models) || !m.models.every((e) => isObj(e) && isStr(e.id) && isStr(e.repo) && isStr(e.revision) && /^[0-9a-f]{40}$/.test(e.revision)
        && isStr(e.label) && typeof e.approximateGB === "number" && e.approximateGB > 0 && (e.role === "classifier" || e.role === "coder"))) return false;
    const e = a.embedding;   // the managed embedding identity a Synalux embedding response must carry
    if (!isObj(e) || !isStr(e.model) || !e.model || !Number.isSafeInteger(e.dimensions) || (e.dimensions as number) <= 0 || !isStr(e.task_type) || !e.task_type) return false;
    return Array.isArray(a.ceiling_size_classes) && a.ceiling_size_classes.every((c) => isStr(c) && SIZE_CLASSES.has(c));
}
