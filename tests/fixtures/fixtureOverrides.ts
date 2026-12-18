/** Fixture files another suite can substitute: each environment variable names a JSON file used in place of the synthetic fixture
 *  (a suite that runs these tests against its own module and fixtures). Unset means the synthetic fixture. No product imports
 *  (testPolicyPins.ts and thinPolicySyntheticData.ts use it). */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const JSON_FIXTURE_ENV = { "model-catalogue": "PRISM_TEST_MODEL_CATALOGUE", "routing-feature": "PRISM_TEST_ROUTING_FEATURE" } as const;
/** Where a JSON fixture (tests/fixtures/<name>.synthetic.json) is read from. */
export const jsonFixtureUrl = (name: string): URL => {
    const env = (JSON_FIXTURE_ENV as Record<string, string>)[name];
    return env && process.env[env] ? pathToFileURL(process.env[env]!) : new URL(`./${name}.synthetic.json`, import.meta.url);
};
export const modelCatalogueUrl = (): URL => jsonFixtureUrl("model-catalogue");
/** The substituted fixture named by `env`, or null when it is unset. */
export const fixtureOverride = <T>(env: "PRISM_TEST_LAYER1_RULES" | "PRISM_TEST_SAFETY_GATE" | "PRISM_TEST_CLINICAL_FLOOR"): T | null =>
    process.env[env] ? JSON.parse(readFileSync(process.env[env]!, "utf8")) as T : null;
