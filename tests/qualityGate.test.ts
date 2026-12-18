import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { passesQualityGate, TOOL_CALL_BLEED_RE } from "../src/utils/qualityGate.js";

describe("passesQualityGate", () => {
    it("passes normal response", () => {
        expect(passesQualityGate("The answer is 42.", false).pass).toBe(true);
    });

    it("fails empty response", () => {
        const r = passesQualityGate("", false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("empty_response");
    });

    it("fails near-empty response", () => {
        expect(passesQualityGate("Hi", false).pass).toBe(false);
    });

    it("fails think-only", () => {
        const r = passesQualityGate("", true);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("think_only");
    });

    it("fails hard truncation", () => {
        const r = passesQualityGate("Some partial response that was cut", false, "length");
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("hard_truncation");
    });

    it("fails loop detection", () => {
        const repeated = "The answer is always the same. ".repeat(7);
        const r = passesQualityGate(repeated, false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("loop_detected");
    });

    it("passes response with finish_reason=stop", () => {
        expect(passesQualityGate("Valid response here.", false, "stop").pass).toBe(true);
    });

    it("passes code with balanced braces (no false positive)", () => {
        const code = "function sort(arr) {\n  return arr.sort();\n}";
        expect(passesQualityGate(code, false).pass).toBe(true);
    });

    it("does not treat repeated member access in plain code as a prose loop", () => {
        const code = [
            "class Trie:",
            "    def insert(self, word):",
            "        node = self.root",
            "    def search(self, word):",
            "        node = self.root",
            "    def starts_with(self, prefix):",
            "        node = self.root",
            "    def autocomplete(self, prefix):",
            "        node = self.root",
        ].join("\n");
        expect(passesQualityGate(code, false, "stop", "code").pass).toBe(true);
    });

    it("does NOT false-positive on refusal text (no regex gate)", () => {
        expect(passesQualityGate("I cannot stress this enough: always use TypeScript.", false).pass).toBe(true);
    });

    it("does NOT false-positive on code with repeated patterns in fenced blocks", () => {
        const trieCode = [
            "Here's a Trie implementation:",
            "```python",
            "class Trie:",
            "    def insert(self, word):",
            "        node = self.root",
            "        for char in word:",
            "            node = node.children[char]",
            "",
            "    def search(self, word):",
            "        node = self.root",
            "        for char in word:",
            "            node = node.children[char]",
            "",
            "    def starts_with(self, prefix):",
            "        node = self.root",
            "        for char in prefix:",
            "            node = node.children[char]",
            "",
            "    def _get_node(self, key):",
            "        node = self.root",
            "        for char in key:",
            "            node = node.children[char]",
            "```",
        ].join("\n");
        const r = passesQualityGate(trieCode, false);
        expect(r.pass).toBe(true);
    });

    it("still detects loops in prose outside code blocks", () => {
        const loopyProse = "```python\nprint('ok')\n```\n" +
            "The model is working. ".repeat(7);
        const r = passesQualityGate(loopyProse, false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("loop_detected");
    });

    it("does NOT false-positive on markdown tables with repeated headers", () => {
        const bip = [
            "# Goal 1: Manding",
            "| Component | Details |",
            "|-----------|---------|",
            "| Baseline | 2/10 opportunities |",
            "",
            "# Goal 2: Tacting",
            "| Component | Details |",
            "|-----------|---------|",
            "| Baseline | 3/10 opportunities |",
            "",
            "# Goal 3: Listener Responding",
            "| Component | Details |",
            "|-----------|---------|",
            "| Baseline | 1/10 opportunities |",
            "",
            "# Goal 4: Social Skills",
            "| Component | Details |",
            "|-----------|---------|",
            "| Baseline | 0/10 opportunities |",
        ].join("\n");
        expect(passesQualityGate(bip, false).pass).toBe(true);
    });

    it("does NOT false-positive on repeated markdown headings in clinical templates", () => {
        const sessionNote = [
            "# Session Notes",
            "## Goal 1: AAC Manding",
            "### Intervention",
            "DTT with AAC device, 5-second delay prompting.",
            "### Response",
            "Client initiated 4/5 requests independently.",
            "### Progress",
            "80% accuracy, up from 60% baseline.",
            "## Goal 2: Following Instructions",
            "### Intervention",
            "Natural environment teaching with visual supports.",
            "### Response",
            "Client followed 3/5 two-step instructions.",
            "### Progress",
            "60% accuracy, stable from last session.",
            "## Goal 3: Peer Play",
            "### Intervention",
            "Structured play with peer model and reinforcement.",
            "### Response",
            "Client initiated 2 interactions during 15-min play.",
            "### Progress",
            "Improvement from 0 initiations at baseline.",
        ].join("\n");
        expect(passesQualityGate(sessionNote, false).pass).toBe(true);
    });

    it("does NOT false-positive on bold list labels repeated across template sections", () => {
        const checklist = [
            "# Release A: Web",
            "*   **Preparation:**",
            "Freeze the branch. Confirm the changelog is up to date.",
            "*   **Verification:**",
            "Run the smoke tests. Check the dashboards for new errors.",
            "*   **Rollback:**",
            "If checks fail, revert the tag. Record the reason in the log.",
            "",
            "# Release B: Mobile",
            "*   **Preparation:**",
            "Bump the build number. Upload the symbols.",
            "*   **Verification:**",
            "Install on two devices. Walk through the main flow.",
            "*   **Rollback:**",
            "Pull the build from distribution. Notify the channel.",
            "",
            "# Release C: Docs",
            "*   **Preparation:**",
            "Build the site locally. Check the navigation.",
            "*   **Verification:**",
            "Click through the new pages. Check the search index.",
            "*   **Rollback:**",
            "Redeploy the previous version. Note the difference.",
            "",
            "# Release D: Library",
            "*   **Preparation:**",
            "Update the version file. Tag the commit.",
            "*   **Verification:**",
            "Install from the package index in a clean directory.",
            "*   **Rollback:**",
            "Yank the version. Publish a patch with the fix.",
        ].join("\n");
        expect(passesQualityGate(checklist, false).pass).toBe(true);
    });

    // ── Signal 5: tool_call_bleed (R8) ───────────────────────────────────────

    it("tool_call_bleed: pipe-delimited format fails the gate", () => {
        const bleed = '<|tool_call|>{"name":"aac_route","arguments":{"phrase":"help"}}<|tool_call_end|>';
        const r = passesQualityGate(bleed, false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("tool_call_bleed");
    });

    it("tool_call_bleed: <|tool_call_end|> alone fails the gate", () => {
        const r = passesQualityGate("Some output <|tool_call_end|>", false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("tool_call_bleed");
    });

    it("tool_call_bleed: does NOT false-positive on prose mentioning 'tool call'", () => {
        const prose = "The model emits a tool call token when routing to AAC.";
        expect(passesQualityGate(prose, false).pass).toBe(true);
    });

    it("tool_call_bleed: does NOT false-positive on angle-bracket <tool_call> (normalized variant, not pipe)", () => {
        const angleVariant = '<tool_call>\n{"name":"x","arguments":{}}\n</tool_call>';
        // angle-bracket variant is handled by normalizeToolCallFormat, NOT gated as a failure
        expect(passesQualityGate(angleVariant, false).pass).toBe(true);
    });

    it("TOOL_CALL_BLEED_RE: exported regex matches pipe format only", () => {
        expect(TOOL_CALL_BLEED_RE.test("<|tool_call|>")).toBe(true);
        expect(TOOL_CALL_BLEED_RE.test("<|tool_call_end|>")).toBe(true);
        expect(TOOL_CALL_BLEED_RE.test("<tool_call>")).toBe(false);
        expect(TOOL_CALL_BLEED_RE.test("tool call")).toBe(false);
    });

    it("still catches real prose loops even with headings present", () => {
        const loopyWithHeadings = [
            "# Analysis",
            "The client needs more support. The intervention was effective.",
            "The client needs more support. The intervention was effective.",
            "The client needs more support. The intervention was effective.",
            "The client needs more support. The intervention was effective.",
            "The client needs more support. The intervention was effective.",
            "The client needs more support. The intervention was effective.",
            "The client needs more support. The intervention was effective.",
        ].join("\n");
        const r = passesQualityGate(loopyWithHeadings, false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("loop_detected");
    });

    // ── Loop evasion hardening (Pass B: full-text, threshold ≥5) ─────────

    it("catches egregious loop hidden inside fake code block (≥5 repeats)", () => {
        const fakeCodeLoop = [
            "Here is the answer to your question about the topic:",
            "Let me explain in detail below.",
            "```",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "The solution is to restart the service and clear the cache.",
            "```",
        ].join("\n");
        const r = passesQualityGate(fakeCodeLoop, false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("loop_detected");
    });

    it("does NOT false-positive on code with 4 repeated patterns (below threshold)", () => {
        const legitimateCode = [
            "```python",
            "class Trie:",
            "    def insert(self, word):",
            "        node = self.root",
            "    def search(self, word):",
            "        node = self.root",
            "    def starts_with(self, prefix):",
            "        node = self.root",
            "    def _get_node(self, key):",
            "        node = self.root",
            "```",
        ].join("\n");
        expect(passesQualityGate(legitimateCode, false).pass).toBe(true);
    });

    it("does NOT split member access into a false loop in code mode", () => {
        const parserCode = [
            "export function parse(input: string) {",
            "  while (i < input.length) i++;",
            "  while (i < input.length && input[i] !== ',') i++;",
            "  while (i < input.length && input[i] !== '=') i++;",
            "  while (i < input.length && input[i] !== '\\\"') i++;",
            "  while (i < input.length && /\\s/.test(input[i])) i++;",
            "  return input.slice(0, i);",
            "}",
        ].join("\n");

        expect(passesQualityGate(parserCode, false, "stop", "code")).toEqual({
            pass: true,
        });
    });

    it("still catches five identical full source lines in code mode", () => {
        const repeatedSourceLine = Array.from(
            { length: 5 },
            () => "  const repeatedValue = computeRepeatedValue(input);",
        );
        const code = [
            "export function broken(input: string) {",
            "  const firstGuard = validateInputShape(input);",
            "  const secondGuard = validateInputLength(input);",
            "  const thirdGuard = validateInputEncoding(input);",
            ...repeatedSourceLine,
            "  return repeatedValue;",
            "}",
        ].join("\n");

        expect(passesQualityGate(code, false, "stop", "code")).toEqual({
            pass: false,
            reason: "loop_detected",
        });
    });

    describe("code mode counts only repetition back to back", () => {
        const code = (lines: string[]) => passesQualityGate(lines.join("\n"), false, "stop", "code");

        it("passes the reproduced answer: six tests that each start with the same setup line", () => {
            // A correct multi-edit file answer that must not be served as loop_detected.
            const answer = readFileSync(new URL("./fixtures/code-answer-repeated-setup-line.md", import.meta.url), "utf8");
            expect(answer.split("\n").filter(l => l.trim() === "const goal = activate({ ...draft });")).toHaveLength(6);
            expect(passesQualityGate(answer, false, "stop", "code")).toEqual({ pass: true });
        });

        it("passes a pretty-printed edit list that names the same file in every edit", () => {
            const edits = Array.from({ length: 6 }, (_, i) => [
                "  {",
                '    "file": "src/goals.ts",',
                `    "replace": "export function step${i}(goal: Goal): Goal {",`,
                `    "with": "export function step${i}(goal: Goal, at: Date): Goal {"`,
                "  },",
            ]).flat();
            expect(code(["[", ...edits, "]"])).toEqual({ pass: true });
        });

        it("passes tables that share column lines", () => {
            const tables = ["goals", "targets", "probes", "sessions", "notes"].flatMap(name => [
                `create table ${name} (`,
                "    id uuid primary key default gen_random_uuid(),",
                `    ${name}_label text not null,`,
                "    created_at timestamptz not null default now()",
                ");",
            ]);
            expect(code(tables)).toEqual({ pass: true });
        });

        it("passes three identical lines in a row (below the single-line run of five)", () => {
            expect(code([
                "export function pad(rows: string[]): string[] {",
                "    const firstValue = rows[0] ?? 'missing';",
                "    rows.push('placeholder-value');",
                "    rows.push('placeholder-value');",
                "    rows.push('placeholder-value');",
                "    const secondValue = rows[1] ?? 'missing';",
                "    const thirdValue = rows[2] ?? 'missing';",
                "    const fourthValue = rows[3] ?? 'missing';",
                "    const fifthValue = rows[4] ?? 'missing';",
                "    return [firstValue, secondValue, thirdValue, fourthValue, fifthValue];",
                "}",
            ])).toEqual({ pass: true });
        });

        it("fails a block that repeats until the answer ends", () => {
            const block = ["it('keeps the id stable', () => {", "    expect(activate(draft).id).toBe('g1');"];
            expect(code(["describe('goals', () => {", ...Array.from({ length: 8 }, () => block).flat()]))
                .toEqual({ pass: false, reason: "loop_detected" });
        });

        // Cases that earlier versions of the check got wrong.
        it("passes records that differ only in a short line or in letter case", () => {
            const record = (id: number, label: string) => [
                "  {", `    id: ${id},`, `    label: "${label}",`,
                "    enabled: true, visible: true,", "    selected: false, archived: false,", "  },",
            ];
            expect(code(["export const rows = [", ...record(0, "Pending"), ...record(1, "PENDING"), ...record(2, "pending"), "];"]))
                .toEqual({ pass: true });
            expect(code(["export const rows = [", ...[0, 1, 2, 3, 4, 5].flatMap(i => record(i, "same")), "];"]))
                .toEqual({ pass: true });
        });

        it("passes data that intentionally repeats a pair of lines three times", () => {
            expect(code([
                "export const expectedEvents = [",
                '    "request:start",', '    "request:complete",',
                '    "request:start",', '    "request:complete",',
                '    "request:start",', '    "request:complete",',
                '    "shutdown:start",', '    "shutdown:drain",', '    "shutdown:complete",',
                "];",
            ])).toEqual({ pass: true });
        });

        it("passes five blocks that differ only in the letter case of a literal", () => {
            const answer = ["export function checkLabels() {", ...["Pending", "PENDING", "pending", "pEnding", "pendinG"]
                .flatMap(label => [`    validate("${label}");`, "    resetFixture();"]), "}"];
            expect(code(answer)).toEqual({ pass: true });
        });

        // Cases around comment and whitespace normalisation.
        it("passes string literals that differ only in their spaces", () => {
            expect(code(Array.from({ length: 10 }, (_, i) => `validate("first${" ".repeat(i + 1)}last");`))).toEqual({ pass: true });
        });

        it("passes code whose lines start like comments: decrements, preprocessor, list items", () => {
            const prefix = Array.from({ length: 6 }, (_, i) => `const fixtureValue${i} = ${i * 7};`);
            for (const varying of [(i: number) => `--counters[${i}];`, (i: number) => `#ifdef FEATURE_${i}`,
                (i: number) => `* Install package ${i}`, (i: number) => `## Install package ${i}`]) {
                expect(code([...prefix, ...[0, 1, 2, 3, 4].flatMap(i => [varying(i), "recordSnapshot(counters);"])])).toEqual({ pass: true });
            }
        });

        it("fails ten identical statements whose trimmed length is over 10 characters", () => {
            expect(code(Array(10).fill("x = x + 123;"))).toEqual({ pass: false, reason: "loop_detected" });
        });

        it("known limit: copies that differ in a comment or in spacing are not counted as a loop", () => {
            // Exact lines keep the gate high-precision; such a draft is served and reviewed by the host like every local draft.
            const wrap = (body: string[]) => code(["export function once(value: string, results: string[]) {", ...body, "    return results;", "}"]);
            expect(wrap([0, 1, 2, 3, 4].flatMap(i => [`    // Append item ${i}`, "    value = value.trim();", "    results.unshift(value);"])))
                .toEqual({ pass: true });
            expect(wrap([0, 1, 2, 3, 4].flatMap(i => ["    value = value.trim();", `    results.unshift(${" ".repeat(i)}value);`])))
                .toEqual({ pass: true });
        });

        it("checks a long answer of repeated short lines in linear time per block size", () => {
            const answer = [...Array.from({ length: 10 }, (_, i) => `const seed${i} = ${i};`), ...Array(4000).fill("}")];
            const started = performance.now();
            expect(code(answer)).toEqual({ pass: true });
            expect(performance.now() - started).toBeLessThan(1000);
        });

        it("fails a block repeated five times only when the fifth copy is there, up to the last line", () => {
            const prefix = [
                "export function track(events: string[]) {",
                "    const started = Date.now();",
                "    const label = 'tracking-events';",
                "    const sink: string[] = [];",
            ];
            // One line of 10 characters or fewer in the block: one longer line anywhere in it is enough.
            const block = ["tick();", "    sink.push(events.shift() ?? 'none');", "    console.log(label, sink.length);"];
            const copies = (n: number) => Array.from({ length: n }, () => block).flat();
            expect(code([...prefix, ...copies(4)])).toEqual({ pass: true });
            expect(code([...prefix, ...copies(5).slice(0, -1)])).toEqual({ pass: true });
            expect(code([...prefix, ...copies(5)])).toEqual({ pass: false, reason: "loop_detected" });
        });

        it("does not count repeated closing lines as a loop", () => {
            const checks = Array.from({ length: 10 }, (_, i) => `    if (level${i} === undefined) return 'missing-level-${i}';`);
            const nested = Array.from({ length: 5 }, (_, i) => `${"    ".repeat(i + 1)}for (const item${i} of items${i}) {`);
            const answer = ["export function deep(levels: unknown[]) {", ...checks, ...nested, "touch();", "}", "}", "}", "}", "}", "}"];
            expect(answer.filter(line => line.trim().length > 10).length).toBeGreaterThanOrEqual(10);
            expect(code(answer)).toEqual({ pass: true });
            const seeds = Array.from({ length: 10 }, (_, i) => `const seed${i} = ${i * 11};`);
            expect(code([...seeds, ...Array(5).fill("1234567890")])).toEqual({ pass: true });
            expect(code([...seeds, ...Array(5).fill("12345678901")])).toEqual({ pass: false, reason: "loop_detected" });
        });

        it.each([undefined, "chat"] as const)("leaves mode %s on the old count", mode => {
            const answer = readFileSync(new URL("./fixtures/code-answer-repeated-setup-line.md", import.meta.url), "utf8");
            expect(passesQualityGate(answer, false, "stop", mode)).toEqual({ pass: false, reason: "loop_detected" });
        });
    });

    it("catches loop wrapped in markdown heading evasion (≥5 full-text)", () => {
        const headingEvasion = Array.from({ length: 6 }, (_, i) =>
            `# Section ${i}\nThe model cannot answer this question at this time.`
        ).join("\n");
        const r = passesQualityGate(headingEvasion, false);
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("loop_detected");
    });

    // ── Signal 2: mode-aware empty floor (R9) ────────────────────────────────
    // Route mode returns short classification labels — they are valid, not empty.

    it("route: 'P1' (2 chars) passes the gate (not empty_response)", () => {
        const r = passesQualityGate("P1", false, undefined, "route");
        expect(r.pass).toBe(true);
    });

    it("route: 'YES' (3 chars) passes the gate", () => {
        expect(passesQualityGate("YES", false, undefined, "route").pass).toBe(true);
    });

    it("route: 'GO' (2 chars) passes the gate", () => {
        expect(passesQualityGate("GO", false, undefined, "route").pass).toBe(true);
    });

    it("route: 'CO4' (3 chars) passes the gate", () => {
        expect(passesQualityGate("CO4", false, undefined, "route").pass).toBe(true);
    });

    it("route: empty string still fails (empty_response)", () => {
        const r = passesQualityGate("", false, undefined, "route");
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("empty_response");
    });

    it("route: whitespace-only still fails (empty_response)", () => {
        const r = passesQualityGate("   ", false, undefined, "route");
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("empty_response");
    });

    it("code: 'Hi' (2 chars) still fails the gate (threshold <5 preserved)", () => {
        const r = passesQualityGate("Hi", false, undefined, "code");
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("empty_response");
    });

    it("code: 'DONE' (4 chars) still fails the gate (code threshold preserved)", () => {
        const r = passesQualityGate("DONE", false, undefined, "code");
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("empty_response");
    });

    it("route: a canonical Prism tool-call envelope is valid routing output", () => {
        const output = [
            "<|tool_call|>",
            '{"name":"session_load_context","arguments":{"project":"prism"}}',
            "<|tool_call_end|>",
        ].join("\n");
        expect(passesQualityGate(output, false, undefined, "route")).toEqual({
            pass: true,
        });
    });

    it("route: a malformed tool-call envelope fails the contract", () => {
        const r = passesQualityGate("<|tool_call|>x<|tool_call_end|>", false, undefined, "route");
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("route_tool_call_malformed");
    });

    it("no mode (default): 'Hi' fails — backward-compatible with code/chat callers", () => {
        expect(passesQualityGate("Hi", false).pass).toBe(false);
    });
});

// ── Signal 2, chat: short values are answers ────────────────────────────────
// A multi-turn follow-up is often answered with one short value ("16", "36").
// A length floor would fail these, and on a paid plan a correct local answer
// would be discarded and re-asked of the cloud.
describe("passesQualityGate: chat short answers", () => {
    it.each(["16", "42", "Yes", "No.", "P1", "東京", "é"])("chat: %j passes", (answer) => {
        expect(passesQualityGate(answer, false, undefined, "chat").pass).toBe(true);
    });

    it.each(["", "   ", "...", "`", "—", "**"])("chat: %j (no letter or digit) is still empty_response", (answer) => {
        const r = passesQualityGate(answer, false, undefined, "chat");
        expect(r.pass).toBe(false);
        expect(r.reason).toBe("empty_response");
    });

    it("code and the unset default keep the <5 floor", () => {
        expect(passesQualityGate("16", false, undefined, "code").reason).toBe("empty_response");
        expect(passesQualityGate("DONE", false, undefined, "code").reason).toBe("empty_response");
        expect(passesQualityGate("Hi", false).reason).toBe("empty_response");
    });

    it("chat: a short answer can still fail for another reason", () => {
        expect(passesQualityGate("16", false, "length", "chat").reason).toBe("hard_truncation");
        expect(passesQualityGate("", true, undefined, "chat").reason).toBe("think_only");
    });
});
