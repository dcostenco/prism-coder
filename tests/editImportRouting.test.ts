import { expect, it } from "vitest";
import { applyDeterministicCodingRepairs, passesCodingQualityGate as gate } from "../src/utils/codingQualityPolicy.js";

const prompt = "zzsyn238 Implement the TypeScript function.\nFiles that may change: src/a.ts\n";
const block = (path: string, body: string, old = "") =>
    [`<<<<<<< FILE ${path}`, ...(old ? [old] : []), "=======", body, ">>>>>>>"].join("\n");
const ts = "import { x } from './x';\nexport function a(n: number): number { return x + n; }";
const js = "import { x } from './x.mjs';\nexport const a = (n) => x + n;";
const py = "import os\ndef name():\n    return os.name";
const brokenTS = "import { x } from './x';\nexport const value: number = ;";
const badTS = { pass: false, reason: "ts_static_contract:syntax_error" };
const badPy = { pass: false, reason: "python_syntax_error" };

for (const [path, code] of [["src/a.ts", ts], ["lib/math.mjs", js], ["view.tsx", "import React from 'react';\nexport const View = () => <div/>;"]]) {
    it("routes imports by filename in " + path, () => {
        expect(gate(prompt, block(path, code))).toEqual({ pass: true });
        expect(gate(prompt, block(path, code, code.replace("import", "import type")))).toEqual({ pass: true });
    });
}

it("checks both creations independently in either order", () => {
    const pair = (a: string, b: string) => [block("a.py", a), block("b.ts", b)];
    for (const reverse of [false, true]) {
        const answer = (a: string, b: string) => (reverse ? pair(a,b).reverse() : pair(a,b)).join("\n");
        expect(gate(prompt, answer(py, ts))).toEqual({ pass: true });
        expect(gate(prompt, answer("value = (", ts))).toEqual(badPy);
        expect(gate(prompt, answer(py, brokenTS))).toEqual(badTS);
    }
});

it("checks creations even without coding keywords and uses JS syntax for JS files", () => {
    expect(gate("Files that may change: a.ts", block("a.ts", brokenTS))).toEqual(badTS);
    expect(gate("Files that may change: a.py", block("a.py", "bad = ("))).toEqual(badPy);
    expect(gate(prompt, block("a.mjs", ts))).toEqual(badTS);
    expect(gate(prompt, block("a.ts", "export const n = ;"))).toEqual(badTS);
});

for (const line of ["import { x } from './x';", "import x from './x';", "import * as x from './x';", "import './x';", "import type { X } from './x';"]) {
    it("recognizes bare and unlabelled script imports: " + line, () => {
        const code = line + "\nexport const value = 1;";
        expect(gate(prompt, code)).toEqual({ pass: true });
        expect(gate(prompt, "```\n" + code + "\n```")).toEqual({ pass: true });
        expect(gate(prompt, line + "\nexport const value = ;")).toEqual(badTS);
    });
}

it("keeps Python imports checked with and without fences", () => {
    for (const line of ["import os", "from a import b"]) {
        const broken = line + "\nvalue = (";
        expect(gate(prompt, broken)).toEqual(badPy);
        expect(gate(prompt, "```python\n" + broken + "\n```")).toEqual(badPy);
    }
});

it("does not impose TypeScript parameter declarations on JavaScript", () => {
    expect(gate(prompt, block("double.js", "export const double = (x) => x * 2;"))).toEqual({ pass: true });
});

it("repairs only TypeScript creations and keeps neighbouring edit bytes", () => {
    const other = block("file.py", "import os\nlabel = 'Map<string, Array>'");
    const source = other + "\n" + block("file.ts", "const x: Map<string, Array> = new Map();");
    const failure = gate(prompt, source);
    expect(failure.reason).toContain("bare_generic");
    const fixed = applyDeterministicCodingRepairs(source, failure.reason!);
    expect(fixed.output).toBe(other + "\n" + block("file.ts", "const x: Map<string, Array<any>> = new Map();"));
    expect(gate(prompt, fixed.output)).toEqual({ pass: true });
});

it("does not change the strict Python creation contract after leading whitespace", () => {
    const request = "Files that may change: a.py\nThe new file a.py does not exist yet.";
    expect(gate(request, "  " + block("a.py", "return 1"))).toEqual(badPy);
});

it("keeps an example import inside a Python string in the Python module", () => {
    const literal = "import os\ntext = \"\"\"\nimport { example } from './x';\n\"\"\"";
    expect(gate(prompt, literal)).toEqual({ pass: true });
    expect(gate(prompt, "```\n" + literal + "\n```")).toEqual({ pass: true });
    expect(gate(prompt, "import os, sys\nvalue = (")).toEqual(badPy);
});

it("checks initializers in creations without rejecting declaration files", () => {
    expect(gate(prompt, block("a.mjs", "const a;"))).toEqual(badTS);
    expect(gate(prompt, block("a.ts", "export const n: number;"))).toEqual(badTS);
    expect(gate(prompt, block("a.d.ts", "export const n: number;"))).toEqual({ pass: true });
});

it("preserves module grammar errors in creation blocks", () => {
    expect(gate(prompt, block("a.mjs", 'function f(){ import x from "x"; }'))).toEqual(badTS);
    expect(gate(prompt, block("a.mjs", 'async function f(){ await import("x"); }'))).toEqual({ pass: true });
});
