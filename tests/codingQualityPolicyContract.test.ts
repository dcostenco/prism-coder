import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { passesCodingQualityGate } from "../src/utils/codingQualityPolicy.js";

vi.mock("node:child_process", async (original) => {
    const actual = await original<typeof import("node:child_process")>();
    return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

describe("public coding-quality contract", () => {
    it("accepts a complete implementation with ordinary trailing explanation", () => {
        const output = [
            "def add(a, b):",
            "    return a + b",
            "",
            "This returns the sum.",
        ].join("\n");

        expect(passesCodingQualityGate("Implement function add.", output)).toEqual({
            pass: true,
        });
    });

    it("does not apply Python syntax rules to TypeScript", () => {
        const output =
            "export function add(a: number, b: number): number {\n" +
            "  return a + b;\n" +
            "}";

        expect(passesCodingQualityGate("Implement function add.", output)).toEqual({
            pass: true,
        });
    });
});

describe("Python new-file edit contract", () => {
    const prompt = "zzsyn238\nFiles that may change: lib/units.py\nThe new file lib/units.py does not exist yet.";
    const edit = (body: string) => ["<<<<<<< FILE lib/units.py", "=======", body, ">>>>>>>"].join("\n");
    const code = "def minutes(hours):\n    return hours * 60";

    it("uses isolated Python for both source and new-file checks", () => {
        const launch = vi.mocked(spawnSync);
        const short = prompt.slice(prompt.indexOf("Files that may change:"));
        for (const [request, answer] of [["zzsyn238", code], [short, edit(code)]]) {
            launch.mockClear();
            expect(passesCodingQualityGate(request, answer)).toEqual({ pass: true });
            const calls = launch.mock.calls.filter(([cmd]) => cmd === "python3" || cmd === "python");
            expect(calls.length).toBeGreaterThan(0);
            for (const [, args] of calls) {
                expect(args).toEqual(["-I", "-c", expect.any(String)]);
            }
        }
    });

    it("compiles the new module without its edit markers", () => {
        expect(passesCodingQualityGate(prompt, edit(code))).toEqual({ pass: true });
        expect(passesCodingQualityGate(prompt, edit(code).replaceAll("\n", "\r\n"))).toEqual({ pass: true });
        expect(passesCodingQualityGate(prompt, edit("value = 42"))).toEqual({ pass: true });
    });

    it("checks explicit new-file edits even without an implementation keyword", () => {
        const short = prompt.slice(prompt.indexOf("Files that may change:"));
        expect(passesCodingQualityGate(short, edit(code))).toEqual({ pass: true });
        expect(passesCodingQualityGate(short, edit("value = )"))).toEqual({
            pass: false, reason: "python_syntax_error",
        });
        expect(passesCodingQualityGate("Explain this example", edit("value = )"))).toEqual({ pass: true });
    });

    it("keeps bare Python and marker text inside a string intact", () => {
        expect(passesCodingQualityGate(prompt, code)).toEqual({ pass: true });
        expect(passesCodingQualityGate(prompt, 'label = "<<<<<<< FILE lib/units.py"')).toEqual({ pass: true });
    });

    it.each([
        edit(code).slice(0, -7),
        edit(code) + "\n" + edit(code),
        edit(code).replace("lib/units.py", "other.py"),
        edit(code).replace("=======", "old\n======="),
        edit(""),
        edit("x = )"),
        edit("return 1"),
        edit("def minutes(:\n    pass"),
        edit(code + "\n\nnot valid python!"),
    ])("rejects a malformed edit or invalid module (case %#)", (answer) => {
        expect(passesCodingQualityGate(prompt, answer)).toEqual({ pass: false, reason: "python_syntax_error" });
    });
});

describe("advisory Python observations do not add parser runs", () => {
    const answer = "<<<<<<< FILE a.py\n=======\nx = 42\n>>>>>>>";
    const prompt = "zzsyn238\nFiles that may change: a.py";
    it.each([["ENOENT","parser_unavailable"],["ETIMEDOUT","timeout"]])("keeps %s separate from a syntax result", (code,reason) => {
        const launch = vi.mocked(spawnSync);
        const fake = {error:Object.assign(new Error(),{code}),status:null,stdout:"",stderr:""} as unknown as ReturnType<typeof spawnSync>;
        launch.mockReturnValueOnce(fake).mockReturnValueOnce(fake);
        const observed = new Map();
        passesCodingQualityGate(prompt,answer,observed);
        expect(observed.get("a.py")).toEqual({status:"unchecked",reason});
    });
    it("reports only the result of the original parse", () => {
        const launch = vi.mocked(spawnSync);
        launch.mockClear();
        const observed = new Map();
        expect(passesCodingQualityGate(prompt,answer,observed)).toEqual({pass:true});
        expect(observed.get("a.py")).toEqual({status:"valid",reason:"parsed"});
        expect(launch.mock.calls.filter(([cmd]) => cmd === "python3" || cmd === "python")).toHaveLength(1);
    });
});
