/**
 * The saved-role fallback walk executes what the decision module answers for a refusal before generation: "retry" waits and asks the
 * primary once more, "advance" moves to the next saved fallback in order, "stop" ends the walk. A generation that started never falls
 * back. The module's answers are scripted here (synthetic models); which refusals do what is tested privately.
 */
import { afterEach, describe, expect, it } from "vitest";
import { runInfer } from "../../src/tools/prismInferHandler.js";
import { _setImportedDecisionModuleForTest, type DecisionModule } from "../../src/utils/decisionModule.js";
import { thinSlots } from "../../src/utils/thinPolicy.js";
import * as synthetic from "../fixtures/decisionModule.synthetic.mjs";
import { ensureSyntheticDecisions } from "../fixtures/syntheticDecisionModule.js";
import { FALLBACK_ONE, FALLBACK_TWO, PRIMARY, ask, refusal, walk } from "./omlxFallbackHarness.js";

/** A provider refusal code (a protocol value); what it leads to is the scripted module's answer, not a property of the code. */
const REFUSAL = "omlx_not_admitted";
type Action = "retry" | "advance" | "stop";
/** The module answers `action(c)` for every refusal; every call is recorded. */
function scripted(action: (c: { primary: boolean; retriesLeft: boolean }) => Action) {
    const asked: Array<{ reason: string; primary: boolean; retriesLeft: boolean }> = [];
    _setImportedDecisionModuleForTest(thinSlots.decision_module.pinSha(), {
        ...(synthetic as unknown as DecisionModule),
        omlxRefusalAction: (_v: unknown, reason: string, c: { primary: boolean; retriesLeft: boolean }) => { asked.push({ reason, ...c }); return action(c); },
    } as unknown as DecisionModule);
    return asked;
}
afterEach(() => { ensureSyntheticDecisions(); });

describe("the walk does what the module answers", () => {
    it("advance: the next saved fallback serves, and the result names the primary's refusal", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        scripted(() => "advance");
        h.script(PRIMARY, refusal(REFUSAL));
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY, reason: REFUSAL } });
        expect(h.requested.filter(m => m === PRIMARY)).toHaveLength(1);
    });
    it("retry: the primary is asked once more (one retry), then the walk advances", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        const asked = scripted(c => c.primary && c.retriesLeft ? "retry" : "advance");
        h.script(PRIMARY, refusal(REFUSAL), refusal(REFUSAL));
        const result = await runInfer(ask(), h.deps);
        expect(h.requested.filter(m => m === PRIMARY)).toHaveLength(2);
        expect(result.attempts).toContainEqual({ tier: PRIMARY, reason: "omlx_primary_retry" });
        expect(result).toMatchObject({ model_picked: FALLBACK_ONE });
        expect(asked.some(a => a.primary && a.retriesLeft)).toBe(true);
    });
    it("stop: no fallback is asked, and the primary's refusal is the result", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        scripted(() => "stop");
        h.script(PRIMARY, refusal(REFUSAL));
        const result = await runInfer(ask(), h.deps);
        expect(h.requested).not.toContain(FALLBACK_ONE);
        expect(h.requested).not.toContain(FALLBACK_TWO);
        expect(result.model_picked).not.toBe(FALLBACK_ONE);
    });
    it("a generation that started never falls back, whatever the module would answer", async () => {
        const h = await walk({ fallbacks: [FALLBACK_ONE, FALLBACK_TWO] });
        scripted(() => "advance");
        h.script(PRIMARY, refusal("omlx_generation_failed", true));   // a failure after the provider started generating
        await runInfer(ask(), h.deps).catch(() => undefined);
        expect(h.requested).not.toContain(FALLBACK_ONE);
    });
});
