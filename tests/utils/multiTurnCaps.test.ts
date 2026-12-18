/** Multi-turn caps come from the portal with the plan: an answer that enables multi-turn without valid caps is off (fail closed); valid caps
 *  are kept, clamped to the structural ceiling. No plan allowance lives in the client. */
import { describe, expect, it } from "vitest";
import { ABSOLUTE_MULTI_TURN, DEFAULT_MULTI_TURN, FREE_ENTITLEMENTS, multiTurnPolicy, type PrismEntitlements } from "../../src/utils/entitlements.js";

const ent = (multi_turn: unknown): PrismEntitlements => ({ ...FREE_ENTITLEMENTS, multi_turn } as PrismEntitlements);

describe("multi-turn caps", () => {
    it.each([[{ enabled: true }], [{ enabled: true, max_turns: 5 }], [{ enabled: true, max_chars: 1000 }], [{ enabled: true, max_turns: 0, max_chars: 1000 }],
        [{ enabled: true, max_turns: "5", max_chars: 1000 }], [{ enabled: "true", max_turns: 5, max_chars: 1000 }], [undefined]])("%j is off", raw => {
        expect(multiTurnPolicy(ent(raw))).toEqual(DEFAULT_MULTI_TURN);
        expect(DEFAULT_MULTI_TURN.enabled).toBe(false);
    });
    it("the portal's caps are kept, clamped to the structural ceiling", () => {
        expect(multiTurnPolicy(ent({ enabled: true, max_turns: 7, max_chars: 9_000 }))).toEqual({ enabled: true, max_turns: 7, max_chars: 9_000 });
        expect(multiTurnPolicy(ent({ enabled: true, max_turns: 10_000, max_chars: 10 ** 9 })))
            .toEqual({ enabled: true, max_turns: ABSOLUTE_MULTI_TURN.max_turns, max_chars: ABSOLUTE_MULTI_TURN.max_chars });
    });
});
