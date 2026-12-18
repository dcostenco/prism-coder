/** The synthetic decision-module envelope the tests pin (tests/fixtures/testPolicyPins.ts) and load (thinPolicySynthetic.ts). */
import { readFileSync } from "node:fs";
import * as syntheticDecisions from "./decisionModule.synthetic.mjs";
import { _setImportedDecisionModuleForTest, type DecisionModule } from "../../src/utils/decisionModule.js";
import { parseThinArtifact, thinSlots } from "../../src/utils/thinPolicy.js";
import { policySlotTestHooks } from "../../src/utils/policyCache.js";
import { createHash } from "node:crypto";

const SOURCE_URL = new URL("./decisionModule.synthetic.mjs", import.meta.url);
/** The export names, read from the source's `export const <name>` lines, so the envelope lists exactly what the source exports. */
const exportsOf = (source: string): string[] => [...source.matchAll(/^export const ([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);

export function syntheticDecisionEnvelope(source: string = readFileSync(SOURCE_URL, "utf8")): Record<string, unknown> {
    return { evaluator: "decision-module/1", version: 1, interface: 1, exports: exportsOf(source), source };
}

/** Makes the synthetic module the operation's decision module, synchronously, in the module registry the caller uses now (a test that
 *  reset its modules gets the new instances): the envelope is held in its slot and its import registered. True when it is in force. */
export function ensureSyntheticDecisions(): boolean {
    const bytes = JSON.stringify(syntheticDecisionEnvelope());
    const sha = createHash("sha256").update(bytes, "utf8").digest("hex");
    const slot = thinSlots.decision_module;
    if (!slot.current()) {
        policySlotTestHooks(slot).setPin!(sha === slot.pinSha() ? null : sha);
        const parsed = parseThinArtifact("decision_module", bytes, sha, sha);
        if (!parsed || !slot.register(parsed, "network", sha)) return false;
    }
    // A run that supplies another module for the pinned envelope (the served module's own test suite) is honoured.
    const override = (globalThis as { __PRISM_DECISIONS_OVERRIDE__?: DecisionModule }).__PRISM_DECISIONS_OVERRIDE__;
    _setImportedDecisionModuleForTest(slot.pinSha(), override ?? (syntheticDecisions as unknown as DecisionModule));
    return true;
}
