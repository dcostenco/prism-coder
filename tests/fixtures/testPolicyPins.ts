/** The pins a test run uses (vitest.config.ts aliases the product's policyPins module to this one): the release pins, except that the three clinical thin-client kinds are pinned to the synthetic artifacts'
 *  hashes, as are routing-safety, routing-feature and the model catalogue (tests/fixtures/*.synthetic.json), so the synthetic policy is
 *  "the shipped artifact" for every module instance, including one a test re-imports. */
import { createHash } from "node:crypto";
// The real module, by its .ts path (the alias matches only the product's .js specifiers).
export * from "../../src/utils/policyPins.ts";
import { readFileSync } from "node:fs";
import { syntheticBehaviourProtocol, syntheticLayer1Rules, syntheticSafetyGate } from "./thinPolicySyntheticData.js";
import { syntheticDecisionEnvelope } from "./syntheticDecisionModule.js";
import { jsonFixtureUrl } from "./fixtureOverrides.js";


const pin = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const fixture = (name: string): unknown => JSON.parse(readFileSync(jsonFixtureUrl(name), "utf8"));
export const LAYER1_RULES_POLICY_SHA256 = pin(syntheticLayer1Rules());
export const SAFETY_GATE_POLICY_SHA256 = pin(syntheticSafetyGate());
export const BEHAVIOUR_PROTOCOL_POLICY_SHA256 = pin(syntheticBehaviourProtocol());
export const ROUTING_SAFETY_POLICY_SHA256 = pin(fixture("routing-safety"));
export const ROUTING_FEATURE_POLICY_SHA256 = pin(fixture("routing-feature"));
/** The model catalogue is the synthetic one on every run: tests name fixture models, never the shipped ones (no model id is public). */
export const MODEL_CATALOGUE_POLICY_SHA256 = pin(fixture("model-catalogue"));
/** The decision module is the synthetic one (tests/fixtures/decisionModule.synthetic.mjs): public tests never run the served module. */
export const DECISION_MODULE_POLICY_SHA256 = pin(syntheticDecisionEnvelope());
