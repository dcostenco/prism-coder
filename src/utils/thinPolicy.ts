/**
 * The thin-client policy kinds: what each served artifact must look like, the pinned slot each safety kind is held in, and the per-operation
 * snapshot every decision reads. A leaf module (no import of the loaders), so the evaluators' consumers (the safety gate, the clinical floor,
 * Layer 1) can read the snapshot without an import cycle. inferencePolicy.ts loads the artifacts into these slots.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createPolicySlot, type PolicySlot } from "./policyCache.js";
import { LAYER1_RULES_POLICY_SHA256, SAFETY_GATE_POLICY_SHA256, BEHAVIOUR_PROTOCOL_POLICY_SHA256, ROUTING_SAFETY_POLICY_SHA256, MODEL_CATALOGUE_POLICY_SHA256, ROUTING_FEATURE_POLICY_SHA256, DECISION_MODULE_POLICY_SHA256 } from "./policyPins.js";
import { DECISION_MODULE_MAX_BYTES, DECISION_RESULT_CHECKS, DecisionModuleUnavailable, importedDecisionModule, validateDecisionEnvelope, type DecisionModule } from "./decisionModule.js";
import { validateBehaviourProtocol, validateLayer1Rules, validateModelCatalogue, validateSafetyGate, validateServedPaths } from "./thinPolicyEval.js";

/** One served kind: the evaluator this client implements, the artifact version it accepts, its exact top-level fields, and whether it is
 *  safety (served to every signed-in account, cached on disk, never dropped by a sign-out) or a feature (multi-turn plans, memory only). */
export interface ThinKind { name: ThinKindName; evaluator: string; version: number; fields: readonly string[]; sha: string; safety: boolean; validate?: (artifact: ThinArtifact) => boolean; maxBytes?: number }
export type ThinKindName = "layer1_rules" | "safety_gate" | "behaviour_protocol" | "routing_safety" | "model_catalogue" | "routing_feature" | "decision_module";
/** A served artifact: its parsed JSON, deep-frozen. Consumers read only the fields their evaluator defines. */
export type ThinArtifact = Readonly<Record<string, unknown>>;
/** The generic loader's limit; the clinical floor keeps its own. */
export const THIN_ARTIFACT_MAX_BYTES = 64 * 1024;

export const THIN_KINDS: Readonly<Record<ThinKindName, ThinKind>> = Object.freeze({
    layer1_rules: { name: "layer1_rules", evaluator: "layer1-rules/1", version: 3, sha: LAYER1_RULES_POLICY_SHA256, safety: true, validate: validateLayer1Rules,
        fields: ["artifact_exemption", "classifier", "clinical", "clinical_context", "evaluator", "keyword_backstop", "operational", "request_only", "rules", "screen", "signed_out_only", "version"] },
    safety_gate: { name: "safety_gate", evaluator: "safety-gate/1", version: 1, sha: SAFETY_GATE_POLICY_SHA256, safety: true, validate: validateSafetyGate,
        fields: ["evaluator", "input", "output", "prohibited_use_keywords", "version"] },
    behaviour_protocol: { name: "behaviour_protocol", evaluator: "behaviour-protocol/1", version: 1, sha: BEHAVIOUR_PROTOCOL_POLICY_SHA256, safety: true, validate: validateBehaviourProtocol,
        fields: ["evaluator", "local_prompt", "version"] },
    routing_safety: { name: "routing_safety", evaluator: "routing-safety/1", version: 1, sha: ROUTING_SAFETY_POLICY_SHA256, safety: true, validate: validateServedPaths("routing-safety"),
        fields: ["clinical_quality", "evaluator", "factory_prompt", "task_router", "version"] },
    model_catalogue: { name: "model_catalogue", evaluator: "model-catalogue/1", version: 2, sha: MODEL_CATALOGUE_POLICY_SHA256, safety: true, validate: validateModelCatalogue,
        fields: ["ceiling_size_classes", "embedding", "evaluator", "ollama", "omlx", "version"] },
    routing_feature: { name: "routing_feature", evaluator: "routing-feature/1", version: 2, sha: ROUTING_FEATURE_POLICY_SHA256, safety: false, validate: validateServedPaths("routing-feature"),
        fields: ["coding_quality", "evaluator", "factory_prompt", "inference", "memory_greeting", "memory_query", "task_router", "version"] },
    // The decision functions this client runs but does not ship (decisionModule.ts): a canonical envelope around one ES module.
    decision_module: { name: "decision_module", evaluator: "decision-module/1", version: 1, sha: DECISION_MODULE_POLICY_SHA256, safety: true, validate: validateDecisionEnvelope,
        maxBytes: DECISION_MODULE_MAX_BYTES, fields: ["evaluator", "exports", "interface", "source", "version"] },
});

const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const v of Object.values(value)) deepFreeze(v); }
    return value;
};

/** The artifact for `kind`, or null: the bytes must be the canonical JSON the portal serves (JSON.stringify of the parsed value), within the
 *  limit, name this kind's evaluator and version, and carry exactly its fields. Anything else is absent. The loader has already verified the
 *  bytes hash to the pin; `sha` must be that pin. */
export function parseThinArtifact(kindName: ThinKindName, bytes: string, sha: string, expectSha256: string = THIN_KINDS[kindName]?.sha): ThinArtifact | null {
    const kind = THIN_KINDS[kindName];
    if (!kind || sha !== expectSha256 || Buffer.byteLength(bytes, "utf8") > (kind.maxBytes ?? THIN_ARTIFACT_MAX_BYTES)) return null;
    let value: unknown;
    try { value = JSON.parse(bytes); } catch { return null; }
    if (!value || typeof value !== "object" || Array.isArray(value) || JSON.stringify(value) !== bytes) return null;
    const artifact = value as Record<string, unknown>;
    if (artifact.evaluator !== kind.evaluator || artifact.version !== kind.version) return null;
    const keys = Object.keys(artifact).sort();
    if (keys.length !== kind.fields.length || keys.some((k, i) => k !== [...kind.fields].sort()[i])) return null;
    const frozen = deepFreeze(artifact) as ThinArtifact;
    return kind.validate && !kind.validate(frozen) ? null : frozen;
}

export type ThinSafetyKind = Exclude<ThinKindName, "routing_feature">;
/** The slot of each safety kind: it reads only its own pin's verified bytes (memory, then the verified disk cache). */
export const thinSlots = {} as Record<ThinSafetyKind, PolicySlot<ThinArtifact>>;
for (const kind of Object.values(THIN_KINDS).filter(k => k.safety)) {
    thinSlots[kind.name as ThinSafetyKind] = createPolicySlot<ThinArtifact>(kind.sha, (bytes, sha) => parseThinArtifact(kind.name, bytes, sha, sha));
}
/** The routing feature artifact is held by its loader (memory only); until inferencePolicy.ts registers it, it is absent. */
let routingFeatureSource: () => ThinArtifact | null = () => null;
export function setRoutingFeatureSource(source: () => ThinArtifact | null): void { routingFeatureSource = source; }
/** The other policies a decision reads, each held by its own module, which registers how to read it and its pin. */
export type HeldPolicyName = "clinical_floor" | "classifier_addenda" | "classifier_input" | "second_read" | "answer_check";
const HELD: readonly HeldPolicyName[] = ["clinical_floor", "classifier_addenda", "classifier_input", "second_read", "answer_check"];
const heldSources: Partial<Record<HeldPolicyName, { sha: string; read: () => unknown; provenance?: () => unknown }>> = {};
/** `provenance`, when given, is read at the same moment as the policy, so what a result reports is what the operation used. */
export function setHeldPolicySource(name: HeldPolicyName, sha: string, read: () => unknown, provenance?: () => unknown): void {
    heldSources[name] = { sha, read, provenance };
}

/** Everything one operation decides with, captured once before its first decision and used through every nested call, retry,
 *  verification and stream of that operation: a load that lands meanwhile changes the next operation, never this one. */
export interface PolicySnapshot {
    readonly layer1_rules: ThinArtifact | null;
    readonly safety_gate: ThinArtifact | null;
    readonly behaviour_protocol: ThinArtifact | null;
    readonly routing_safety: ThinArtifact | null;
    readonly model_catalogue: ThinArtifact | null;
    readonly routing_feature: ThinArtifact | null;
    /** The verified decision-module envelope (null: absent). */
    readonly decision_module: ThinArtifact | null;
    /** The module imported from that envelope, or null: absent or not yet imported (the operation then has no decisions to call). */
    readonly decisions: DecisionModule | null;
    /** The held policies as they were when the operation started (null: absent). */
    readonly held: Readonly<Record<HeldPolicyName, unknown>>;
    /** Their provenance at that same moment (null where the holder reports none). */
    readonly provenance: Readonly<Record<HeldPolicyName, unknown>>;
    /** Stable for identical policy: the cache key component for anything this operation remembers (history verdicts). */
    readonly key: string;
}
/** The policy in force now, from memory and the verified disk cache only (never the network; the loads run in the background). */
export function capturePolicySnapshot(): PolicySnapshot {
    const pick = (kind: ThinSafetyKind) => thinSlots[kind].current();
    const parts = {
        layer1_rules: pick("layer1_rules"), safety_gate: pick("safety_gate"), behaviour_protocol: pick("behaviour_protocol"),
        routing_safety: pick("routing_safety"), model_catalogue: pick("model_catalogue"), routing_feature: routingFeatureSource(),
        decision_module: pick("decision_module"),
    };
    const decisions = parts.decision_module ? importedDecisionModule(thinSlots.decision_module.pinSha()) : null;
    const held = Object.freeze(Object.fromEntries(HELD.map(name => [name, heldSources[name]?.read() ?? null]))) as Record<HeldPolicyName, unknown>;
    const provenance = Object.freeze(Object.fromEntries(HELD.map(name => [name, heldSources[name]?.provenance?.() ?? null]))) as Record<HeldPolicyName, unknown>;
    const key = [
        ...(Object.keys(parts) as ThinKindName[]).map(k => (parts[k] ? (k === "routing_feature" ? THIN_KINDS[k].sha : thinSlots[k].pinSha()).slice(0, 12) : "-")),
        ...HELD.map(name => (held[name] !== null ? heldSources[name]!.sha.slice(0, 12) : "-")),
        decisions ? "d" : "-",
    ].join(".");
    return Object.freeze({ ...parts, decisions, held, provenance, key });
}

const operationSnapshot = new AsyncLocalStorage<PolicySnapshot>();
/** The snapshot of the operation in progress, or (outside one) the policy in force now. */
export function activePolicySnapshot(): PolicySnapshot {
    return operationSnapshot.getStore() ?? capturePolicySnapshot();
}
/** Calls the decision function `name` of the operation's module. Throws DecisionModuleUnavailable when the operation holds no module, the
 *  module lacks the function, or the function throws: a caller maps that to its terminal handoff, never to "no match". */
/** The decision module of the operation in progress, or (outside one) the one in force now. Outside an operation this reads only the
 *  module's own slot, never a full snapshot: a policy whose acceptance calls the module (the clinical floor) must not re-enter its own read. */
function currentDecisions(): DecisionModule | null {
    const op = operationSnapshot.getStore();
    if (op) return op.decisions;
    const slot = thinSlots.decision_module;
    return slot.current() ? importedDecisionModule(slot.pinSha()) : null;
}
export function decide<T>(name: string, ...args: unknown[]): T {
    const fn = currentDecisions()?.[name] as ((...a: unknown[]) => unknown) | undefined;
    if (!fn) throw new DecisionModuleUnavailable("absent", name);
    let out: unknown;
    try { out = fn(...args); } catch { throw new DecisionModuleUnavailable("failed", name); }
    const check = DECISION_RESULT_CHECKS[name];
    if (check && !check(out)) throw new DecisionModuleUnavailable("failed", name);   // a malformed action is a failed decision
    return out as T;
}
/** How the decision module is made available (loaded and imported), registered by the loader (inferencePolicy.ts): artifacts whose
 *  acceptance needs the module (the clinical floor) wait for it, so a valid artifact is never rejected for arriving first. */
let decisionReadiness: () => Promise<void> = async () => {};
export function setDecisionReadiness(ready: () => Promise<void>): void { decisionReadiness = ready; }
/** Waits until the decision module is loaded and imported, or definitively not available now. Never throws. */
export async function awaitDecisions(): Promise<void> { await decisionReadiness().catch(() => {}); }
/** Whether the operation in progress (or, outside one, the policy in force now) holds an accepted decision module. */
export const decisionsAvailable = (): boolean => currentDecisions() !== null;
/** Whether an operation is in progress (its snapshot is already taken). */
export const activePolicyScoped = (): boolean => operationSnapshot.getStore() !== undefined;
/** Runs `fn` as one operation: every decision in it, through nested calls, retries, verification and streams, reads one snapshot.
 *  Inside an operation already in progress it joins that one (a nested call never re-captures). */
export function withPolicySnapshot<T>(fn: () => T, snapshot?: PolicySnapshot): T {
    return operationSnapshot.getStore() ? fn() : operationSnapshot.run(snapshot ?? capturePolicySnapshot(), fn);
}

// ── Served routing, inference and model values ─────────────────────────────────────────────────────────────────────────────────

/** The kinds a served value is read from, by their artifact names. */
export type ServedKind = "routing-safety" | "routing-feature" | "model-catalogue" | "layer1-rules";
const KIND_OF: Readonly<Record<ServedKind, ThinKindName>> = {
    "routing-safety": "routing_safety", "routing-feature": "routing_feature", "model-catalogue": "model_catalogue", "layer1-rules": "layer1_rules",
};
/** Thrown where a value only a served kind holds is read and the operation has no verified copy of that kind. The routing entry points
 *  check routingPolicyState() first and take the host path (the no-routing-policy table), so this is reached only by a missed gate. */
export class ServedPolicyAbsentError extends Error {
    constructor(readonly kind: ServedKind) { super(`served_policy_absent:${kind}`); this.name = "ServedPolicyAbsentError"; }
}
const revived = new WeakMap<object, unknown>();
/** A served value in its runtime form: {re, flags} becomes a RegExp; lists and records are revived throughout. Cached per artifact node,
 *  so a value is one object for as long as its artifact is (as the constant it replaces was). */
function revive(v: unknown): unknown {
    if (!v || typeof v !== "object") return v;
    const hit = revived.get(v);
    if (hit !== undefined) return hit;
    const o = v as Record<string, unknown>;
    const out = Array.isArray(v) ? Object.freeze(v.map(revive))
        : Object.keys(o).length === 2 && typeof o.re === "string" && typeof o.flags === "string" ? new RegExp(o.re, o.flags)
        : Object.freeze(Object.fromEntries(Object.entries(o).map(([k, x]) => [k, revive(x)])));
    revived.set(v, out);
    return out;
}
/** The value at `path` (dot-separated) of the operation's verified `kind` artifact. */
export function served<T>(kind: ServedKind, path: string): T {
    const artifact = activePolicySnapshot()[KIND_OF[kind]];
    if (!artifact) throw new ServedPolicyAbsentError(kind);
    let v: unknown = artifact;
    for (const key of path.split(".")) {
        if (!v || typeof v !== "object" || !Object.hasOwn(v, key)) throw new Error(`served policy ${kind} has no ${path}`);
        v = (v as Record<string, unknown>)[key];
    }
    return revive(v) as T;
}
/** Which routing kinds the operation has: the no-routing-policy table reads this before any routing decision. */
export function routingPolicyState(snapshot: PolicySnapshot = activePolicySnapshot()): { safety: boolean; feature: boolean; catalogue: boolean } {
    return { safety: snapshot.routing_safety !== null, feature: snapshot.routing_feature !== null, catalogue: snapshot.model_catalogue !== null };
}
