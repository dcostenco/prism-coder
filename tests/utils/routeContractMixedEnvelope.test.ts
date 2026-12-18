import { describe, it, expect } from "vitest";
import { parseRouteOutput, applyLocalRouteContract } from "../../src/utils/routeContract.js";

/**
 * The route parser must accept the envelopes models actually emit.
 *
 * A model may open with the PIPE marker and close with the ANGLE one —
 *
 *   <|tool_call|>\n{"name": "session_save_ledger", ...}\n</tool_call>
 *
 * If parseRouteOutput detects the pipe START and then requires the pipe END,
 * never considering a mixed pair, a CORRECT tool call is classified malformed
 * and rewritten to "NO_TOOL" and served (gate_outcome degraded,
 * served_anyway: true). The caller sees no tool call at all.
 *
 * Both mixed shapes (the angle close and the `</|tool_call|>` close) must be
 * accepted alongside the two canonical pairs.
 */

const BODY = '{"name": "session_save_ledger", "arguments": {"note": "x"}}';

describe("route contract accepts the envelopes models actually emit", () => {
    it("parses a pipe open closed by the angle marker", () => {
        const parsed = parseRouteOutput(`<|tool_call|>\n${BODY}\n</tool_call>`);
        expect(parsed.kind, "a pipe open closed by the angle marker was rejected").toBe("tool_call");
    });

    it("parses a pipe open closed by the slash-pipe marker", () => {
        const parsed = parseRouteOutput(`<|tool_call|>\n${BODY}\n</|tool_call|>`);
        expect(parsed.kind, "a pipe open closed by the slash-pipe marker was rejected").toBe("tool_call");
    });

    it("parses an angle open closed by the pipe marker", () => {
        const parsed = parseRouteOutput(`<tool_call>\n${BODY}\n<|tool_call_end|>`);
        expect(parsed.kind).toBe("tool_call");
    });

    it("still parses both canonical pairs", () => {
        expect(parseRouteOutput(`<|tool_call|>\n${BODY}\n<|tool_call_end|>`).kind).toBe("tool_call");
        expect(parseRouteOutput(`<tool_call>\n${BODY}\n</tool_call>`).kind).toBe("tool_call");
    });

    it("does not suppress a correctly-routed call", () => {
        const outcome = applyLocalRouteContract(`<|tool_call|>\n${BODY}\n</tool_call>`);
        expect(outcome.output, "a correct tool call was rewritten to NO_TOOL").not.toBe("NO_TOOL");
        expect(outcome.action).not.toBe("suppressed");
        expect(outcome.output).toContain("session_save_ledger");
    });

    // Tolerance must not become "accept anything" — a body that is not a valid
    // tool call still has to be suppressed, whatever brackets surround it.
    it("still rejects a malformed body inside a mixed envelope", () => {
        expect(parseRouteOutput('<|tool_call|>\n{"nam\n</tool_call>').kind).toBe("malformed");
    });

    it("still rejects an unopened envelope", () => {
        expect(parseRouteOutput(`${BODY}\n</tool_call>`).kind).toBe("malformed");
    });

    it("parses an unterminated envelope whose body is complete", () => {
        // Some models emit `<|tool_call|> {...}` with no closing marker.
        const parsed = parseRouteOutput(`<|tool_call|> ${BODY}`);
        expect(parsed.kind, "a complete call without its terminator was rejected").toBe("tool_call");
    });

    it("still rejects an unterminated envelope that was CUT OFF", () => {
        // This is what makes accepting unterminated envelopes safe: a truncated
        // call leaves invalid JSON, so it cannot masquerade as a complete one.
        expect(parseRouteOutput('<|tool_call|> {"name": "session_save_led').kind).toBe("malformed");
        expect(parseRouteOutput('<|tool_call|> {"name": "x", "arguments": {"a"').kind).toBe("malformed");
    });

    it("leaves ordinary prose alone", () => {
        expect(parseRouteOutput("You could save that to the ledger.").kind).toBe("plain_text");
    });
});

// A conversation's route answer is checked like prose whenever it would put
// prose in front of the user (prose before an unterminated envelope must not
// be served unchecked).
import { routeServesProse } from "../../src/utils/routeContract.js";
describe("routeServesProse", () => {
    const CALL = '{"name":"session_load_context","arguments":{"project":"x"}}';
    it("plain text is prose; a bare tool call, terminated or not, raw JSON, and a malformed call are not", () => {
        expect(routeServesProse("You have 135 units left.")).toBe(true);
        expect(routeServesProse(`<|tool_call|>${CALL}<|tool_call_end|>`)).toBe(false);
        expect(routeServesProse(`<|tool_call|>${CALL}</tool_call>`)).toBe(false);
        expect(routeServesProse(`<tool_call>${CALL}</tool_call>`)).toBe(false);
        expect(routeServesProse(`<|tool_call|> ${CALL}`)).toBe(false);
        expect(routeServesProse(`  ${CALL}\n`)).toBe(false);
        expect(routeServesProse(`<|tool_call|>{"name":`)).toBe(false);
    });
    it("prose before an unterminated envelope is prose: the call parses and the draft is served whole", () => {
        const draft = `You have 195 units remaining.\n<|tool_call|>${CALL}`;
        expect(parseRouteOutput(draft).kind).toBe("tool_call");
        expect(applyLocalRouteContract(draft).output).toContain("195");
        expect(routeServesProse(draft)).toBe(true);
    });
    it("prose around a terminated envelope makes it malformed, served as NO_TOOL: no prose reaches the user", () => {
        for (const draft of [`You have 195 units remaining.\n<|tool_call|>${CALL}<|tool_call_end|>`, `<|tool_call|>${CALL}<|tool_call_end|>\nAlso, you have 195 units.`]) {
            expect(applyLocalRouteContract(draft).output, draft).toBe("NO_TOOL");
            expect(routeServesProse(draft), draft).toBe(false);
        }
    });
});
