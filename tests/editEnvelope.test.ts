import { describe, expect, it } from "vitest";
import { readEditEnvelope } from "../src/utils/editEnvelope.js";
import { passesCodingQualityGate } from "../src/utils/codingQualityPolicy.js";

const create = "<<<<<<< FILE lib/units.py\n=======\nvalue = 1\n>>>>>>>";
const change = "<<<<<<< FILE lib/units.py\nvalue = 1\n=======\nvalue = 2\n>>>>>>>";
const prompt = "Files that may change: lib/units.py\nThe new file lib/units.py does not exist yet.";

describe("edit envelopes", () => {
    it("preserves exact slices and offsets for a creation and a deletion", () => {
        const prefix = "🍎 example\r\n";
        const first = "<<<<<<< FILE a b.ts  \r\n======= \r\n  const x = 1;  \r\n\r\n>>>>>>>\r\n";
        const last = "<<<<<<< FILE b.swift\n    let b = 1\n=======\n>>>>>>>";
        const raw = prefix + first + last;
        expect(readEditEnvelope(raw)).toEqual({ kind: "edits", raw, blocks: [
            { path: "a b.ts", kind: "create", before: "", after: "  const x = 1;  \r\n\r\n",
                start: prefix.length, end: prefix.length + first.length },
            { path: "b.swift", kind: "replace", before: "    let b = 1\n", after: "",
                start: prefix.length + first.length, end: raw.length },
        ] });
    });
    it("keeps dependent edits in order without applying them", () => {
        const parsed = readEditEnvelope([create, change, "trailing prose"].join("\n"));
        if (parsed.kind !== "edits") throw new Error(parsed.kind);
        expect(parsed.blocks.map(b => b.kind)).toEqual(["create", "replace"]);
        expect(parsed.blocks[0].after).toBe(parsed.blocks[1].before);
    });
    it.each(["=======", ">>>>>>>", create.slice(0,-7), create.replace("=======", ""),
        create + "\n" + create, change + "\n" + create, create.replace("value = 1", " "),
        create.replace("value = 1", "<<<<<<< FILE other"), create + "\n======= ",
        create.replace("value = 1", "=======")])("rejects malformed block %#", raw => {
        expect(readEditEnvelope(raw).kind).toBe("invalid");
    });
    it("distinguishes prose, fenced examples and marker-like strings", () => {
        expect(readEditEnvelope('x = "<<<<<<< FILE lib/units.py"').kind).toBe("prose");
        expect(readEditEnvelope("```python\nprint(1)\n```").kind).toBe("fenced");
        expect(readEditEnvelope(create.replace("value = 1", 's = "======="')).kind).toBe("edits");
    });
    it.each([change, create.replace("units.py", "other.py"), "intro\n" + create,
        create + "\nexplanation", create.replace("=======\n", "======= \n")])(
        "retains stricter single Python creation checks %#", raw => {
            expect(passesCodingQualityGate(prompt, raw)).toEqual({ pass: false, reason: "python_syntax_error" });
        });
});

it("does not accept a truncated nested header as ordinary text", () => {
    expect(readEditEnvelope(create.replace("value = 1", "<<<<<<< FILE ")).kind).toBe("invalid");
});
it("keeps the exact body of a fenced string inside an edit", () => {
    const after = 'note = """\n```sh\necho ok\n```\n"""';
    const parsed = readEditEnvelope(create.replace("value = 1", after));
    if (parsed.kind !== "edits") throw new Error(parsed.kind);
    expect(parsed.blocks[0].after).toBe(after + "\n");
});
