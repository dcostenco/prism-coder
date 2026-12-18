/** SYNTHETIC thin-client artifacts for tests ("layer1-rules/1", "safety-gate/1", "behaviour-protocol/1"): made-up tokens only
 *  ("quokka hold", "axolotl dose"), never real clinical phrasing, rule text or instructions (this repository is public; the real
 *  artifacts are Synalux's). They exercise the generic evaluators and lifecycles. */
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { policyCacheDir, policySlotTestHooks, writePolicyCache } from "../../src/utils/policyCache.js";
import { parseThinArtifact, THIN_KINDS, thinSlots, type ThinKindName } from "../../src/utils/thinPolicy.js";
import { syntheticBehaviourProtocol, syntheticLayer1Rules, syntheticSafetyGate } from "./thinPolicySyntheticData.js";
import { syntheticDecisionEnvelope } from "./syntheticDecisionModule.js";
import { jsonFixtureUrl } from "./fixtureOverrides.js";
export { syntheticBehaviourProtocol, syntheticLayer1Rules, syntheticSafetyGate };

type SafetyKind = Exclude<ThinKindName, "routing_feature">;

const fixtureJson = (name: string) => (): Record<string, unknown> => JSON.parse(readFileSync(jsonFixtureUrl(name), "utf8"));
export const syntheticRoutingSafety = fixtureJson("routing-safety");
export const syntheticRoutingFeature = fixtureJson("routing-feature");
export const syntheticModelCatalogue = fixtureJson("model-catalogue");
/** The synthetic screen numbers (windows, budgets, caps) and inference budgets, for tests that assert them: a test reads the
 *  value from the artifact it runs on instead of restating it. */
export const syntheticScreen = (): Record<string, number> => (syntheticLayer1Rules() as { screen: Record<string, number> }).screen;
/** The synthetic classifier instruction without its request suffix: what the oMLX classifier receives as its system message. */
export const syntheticClassifierSystem = (): string => {
    const c = (syntheticLayer1Rules() as { classifier: { template: string; omlx: { request_suffix: string } } }).classifier;
    return c.template.slice(0, c.template.length - c.omlx.request_suffix.length);
};
export const syntheticInference = () => (syntheticRoutingFeature() as { inference: {
    budgets: { role_max_tokens: { omlx: number; ollama: number } };
    tiers: Record<string, { prefers_thinking?: boolean; min_local_tokens?: number }>;
    functions: { runInferCore: number[] };
} }).inference;
const SYNTHETIC: Record<SafetyKind, () => Record<string, unknown>> = {
    decision_module: () => syntheticDecisionEnvelope(),
    layer1_rules: syntheticLayer1Rules, safety_gate: syntheticSafetyGate, behaviour_protocol: syntheticBehaviourProtocol,
    routing_safety: syntheticRoutingSafety, model_catalogue: syntheticModelCatalogue,
};

export const shaOf = (bytes: string): string => createHash("sha256").update(bytes, "utf8").digest("hex");
/** The canonical bytes the portal serves for an artifact value. */
export const canonical = (value: unknown): string => JSON.stringify(value);

/** Loads `value` (canonicalised) as `kind`, in memory: its hash stands in for the release pin, unless it is the release artifact itself. */
export function loadThinPolicy(kind: SafetyKind, value: unknown): boolean {
    const bytes = canonical(value), sha = shaOf(bytes);
    const slot = thinSlots[kind];
    policySlotTestHooks(slot).setPin!(sha === THIN_KINDS[kind].sha ? null : sha);
    const parsed = parseThinArtifact(kind, bytes, sha, sha);
    return parsed !== null && slot.register(parsed, "network", sha);
}
/** Back to the release pin with nothing held, and nothing cached on disk: the kind is absent until something loads it. */
export function unloadThinPolicy(kind: SafetyKind): void {
    rmSync(join(policyCacheDir(), `${THIN_KINDS[kind].sha}.json`), { force: true });
    policySlotTestHooks(thinSlots[kind]).reset();
}

/** The shipped state every test meets by default: every safety kind verified and cached on disk under the release pin, exactly as on a
 *  device that has loaded them once (so a test that resets its modules finds them again, as a restarted Prism does), and the routing
 *  pins are the synthetic artifacts' (tests/fixtures/testPolicyPins.ts). The routing feature is memory
 *  only (by design): loadRoutingFeature holds it, before every test (tests/setup.ts) and after a test resets its modules. */
type DefaultKind = Exclude<SafetyKind, never>;
export function loadDefaultThinPolicies(): Record<DefaultKind, boolean> {
    const load = (kind: DefaultKind): boolean => {
        const value = SYNTHETIC[kind]();
        const bytes = canonical(value);
        if (shaOf(bytes) !== THIN_KINDS[kind].sha) return false;   // not the pinned artifact
        const slot = thinSlots[kind];
        policySlotTestHooks(slot).reset();
        return writePolicyCache(THIN_KINDS[kind].sha, Buffer.from(bytes, "utf8")) && slot.current() !== null;
    };
    const kinds = ["layer1_rules", "safety_gate", "behaviour_protocol", "routing_safety", "model_catalogue", "decision_module"] as const;
    return Object.fromEntries(kinds.map((k) => [k, load(k)])) as Record<DefaultKind, boolean>;
}
/** The synthetic routing feature with `mutate` applied: for a test of a path the default synthetic settings do not take (a reasoning
 *  tier's token floor, the think=false retry, a reasoning answer check). Load it with loadRoutingFeature; setup restores the default. */
export const routingFeatureVariant = (mutate: (inference: { tiers: Record<string, { prefers_thinking?: boolean }>; budgets: { answer_check: { think: boolean } } }) => void): Record<string, unknown> => {
    const value = syntheticRoutingFeature() as { inference: Parameters<typeof mutate>[0] };
    mutate(value.inference);
    return value as unknown as Record<string, unknown>;
};
/** The synthetic routing feature with the given tiers' reasoning flags overridden. */
export const routingFeatureThinking = (flags: Partial<Record<"9b" | "4b" | "2b", boolean>>): Record<string, unknown> =>
    routingFeatureVariant(inference => { for (const [tier, on] of Object.entries(flags)) inference.tiers[tier] = { ...inference.tiers[tier], prefers_thinking: on }; });
/** The synthetic routing feature with the answer check reasoning before its verdict (on) or not (off). */
export const answerCheckReasoning = (on: boolean): Record<string, unknown> => routingFeatureVariant(inference => { inference.budgets.answer_check.think = on; });
/** The routing feature of the shipped (entitled) state. */
export const defaultRoutingFeature = (): unknown => syntheticRoutingFeature();
/** Holds `value` (canonicalised) as the routing feature, in memory, as an entitled account's load would; null drops it. The loader module
 *  is imported here, lazily, so a test file's own mocks of the portal configuration apply to its first import. */
export async function loadRoutingFeature(value: unknown | null = defaultRoutingFeature()): Promise<boolean> {
    // Both from the module registry the test uses now (a test that reset its modules has new instances of both).
    const loader = await import("../../src/utils/inferencePolicy.js");
    const cache = await import("../../src/utils/policyCache.js");
    if (typeof loader._routingFeatureLoadForTest !== "function") return false;   // a test that replaced the loader module
    const hooks = cache.policySlotTestHooks(loader._routingFeatureLoadForTest());
    if (value === null) { hooks.reset(); return true; }
    const bytes = canonical(value), sha = shaOf(bytes);
    const parsed = parseThinArtifact("routing_feature", bytes, sha, sha);
    if (parsed) hooks.hold!(parsed);
    return parsed !== null;
}

/** After a test resets its modules (or moves HOME): the shipped state again, in the new module instances. The fixture is imported afresh
 *  so it binds the same new instances of the policy modules the test then imports. */
export async function reloadThinPolicies(): Promise<void> {
    const fresh = await import("./thinPolicySynthetic.js");
    fresh.loadDefaultThinPolicies();
    await fresh.loadRoutingFeature();
    await fresh.importDecisionModuleForTest();
}
/** Imports the held synthetic decision module into the module registry the test uses now (the snapshot reads only imported modules). */
export async function importDecisionModuleForTest(): Promise<boolean> {
    // The leaf modules only (never the loader, which a test file may mock): the slot holds the verified envelope; import it.
    const policy = await import("../../src/utils/thinPolicy.js");
    const decisions = await import("../../src/utils/decisionModule.js");
    const slot = policy.thinSlots?.decision_module;
    const envelope = slot?.current();
    if (!envelope) return false;
    const override = (globalThis as { __PRISM_DECISIONS_OVERRIDE__?: Record<string, never> }).__PRISM_DECISIONS_OVERRIDE__;
    if (override) { decisions._setImportedDecisionModuleForTest(slot.pinSha(), override); return true; }
    return (await decisions.importDecisionModule(envelope, slot.pinSha())) !== null;
}

/** The pinned artifacts of this run, by hash, as the portal serves them (canonical bytes): what an end-to-end portal hands out. */
export function pinnedArtifactBytes(): Map<string, string> {
    const out = new Map<string, string>();
    for (const kind of ["layer1_rules", "safety_gate", "behaviour_protocol", "routing_safety", "model_catalogue", "decision_module"] as const) {
        const value = SYNTHETIC[kind]();
        const bytes = canonical(value);
        out.set(shaOf(bytes), bytes);
    }
    const feature = canonical(defaultRoutingFeature());
    out.set(shaOf(feature), feature);
    return out;
}
