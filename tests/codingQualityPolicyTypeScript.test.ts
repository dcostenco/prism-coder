/**
 * TypeScript static-contract check: a generic used with no type argument.
 *
 * Models can emit `Map<string, Array>`. It is TS2314, a hard compile error, so
 * nothing written that way builds. The coding gate carries static passes for
 * Python and must have one for TypeScript.
 *
 * Detection needs no TypeScript dependency, which matters: `typescript` is not
 * a declared dependency of this package and adding it is costly. The repair is
 * one substitution, after which the file compiles clean under `--strict`.
 */
import { describe, it, expect } from "vitest";
import {
    passesCodingQualityGate,
    applyDeterministicCodingRepairs,
} from "../src/utils/codingQualityPolicy.js";

const REQUEST = "Write a typed EventEmitter class in TypeScript with on, emit and off.";

/** Verbatim fixture-coder:lg output, captured live through the MCP server. */
const REAL_9B = `\`\`\`typescript
export class EventEmitter {
  private listeners: Map<string, Array> = new Map();

  on(event: string, listener: Function) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event)!.push(listener);
  }

  emit(event: string, ...args: any[]) {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
}
\`\`\``;

describe("it does not fire on correct code or on prose", () => {
    for (const [label, code] of [
        ["a parameterised Map and Array", "const m: Map<string, Array<Function>> = new Map();"],
        ["a parameterised Promise", "async function f(): Promise<void> {}"],
        ["a parameterised Record", "const r: Record<string, number> = {};"],
        ["generic type parameters of its own", "class E<T extends Record<string, any>> { }"],
        ["prose naming the types", "// Return the Array, then the Map."],
        ["a comment listing collections", "/* Set; Map; Array */ const x: number = 1;"],
        ["a string containing a type name", 'const s: string = "Array, Map";'],
    ] as const) {
        it(`stays quiet on ${label}`, () => {
            const r = passesCodingQualityGate(REQUEST, "```ts\n" + code + "\n```");
            expect(r.reason, code).not.toBe("ts_static_contract:bare_generic");
        });
    }
});

describe("the deterministic repair", () => {
    const REASON = "ts_static_contract:bare_generic";

    it("parameterises a bare generic", () => {
        const out = applyDeterministicCodingRepairs(REAL_9B, REASON);
        expect(out.changes).toContain("bare_generic");
        expect(out.output).toContain("Map<string, Array<any>>");
    });

    it("uses any rather than unknown, so existing uses keep compiling", () => {
        // `unknown` trades one compile error for several at every use site.
        const out = applyDeterministicCodingRepairs("const m: Map<string, Array> = new Map();", REASON);
        expect(out.output).toContain("Array<any>");
        expect(out.output).not.toContain("Array<unknown>");
    });

    it("leaves the repaired output clean on a second pass", () => {
        const once = applyDeterministicCodingRepairs(REAL_9B, REASON).output;
        const twice = applyDeterministicCodingRepairs(once, REASON);
        expect(twice.changes).toEqual([]);
        expect(twice.output).toBe(once);
        expect(once).not.toContain("Array<any><any>");
    });

    it("re-passes the gate after repair", () => {
        const repaired = applyDeterministicCodingRepairs(REAL_9B, REASON).output;
        expect(passesCodingQualityGate(REQUEST, repaired).reason).not.toBe(REASON);
    });

    it("changes nothing else in the file", () => {
        const repaired = applyDeterministicCodingRepairs(REAL_9B, REASON).output;
        for (const kept of ["export class EventEmitter", "on(event: string", "emit(event: string", "listener(...args)"]) {
            expect(repaired, kept).toContain(kept);
        }
    });

    it("does not touch code when the reason is a different contract", () => {
        const out = applyDeterministicCodingRepairs(REAL_9B, "python_static_contract:dict_keys_unpack");
        expect(out.changes).toEqual([]);
        expect(out.output).toBe(REAL_9B);
    });

    it("reports no change when there is nothing to repair", () => {
        const clean = "```ts\nconst m: Map<string, Array<number>> = new Map();\n```";
        expect(applyDeterministicCodingRepairs(clean, REASON).changes).toEqual([]);
    });
});

describe("the check is scoped to implementation requests", () => {
    it("does not judge prose answers that merely discuss types", () => {
        const r = passesCodingQualityGate(
            "Explain the difference between Array and Set in TypeScript.",
            "An Array, unlike a Set, keeps duplicates and preserves order.",
        );
        expect(r.pass).toBe(true);
    });
});

describe("the repair is scoped to code, and never to values", () => {
    const REASON = "ts_static_contract:bare_generic";

    it("does not rewrite a string literal — that is a value, not a type", () => {
        // A repair must not rewrite `"use Map<string, Array> carefully"`, which
        // would silently change what the program prints. A repair that alters
        // runtime behaviour is not a repair.
        const src = [
            "```ts",
            'const doc: string = "use Map<string, Array> carefully";',
            "const m: Map<string, Array> = new Map();",
            "```",
        ].join("\n");
        const out = applyDeterministicCodingRepairs(src, REASON);
        expect(out.output).toContain('"use Map<string, Array> carefully"');
        expect(out.output).toContain("const m: Map<string, Array<any>> = new Map();");
        expect(out.changes).toContain("bare_generic");
    });

    it("leaves prose outside the fences alone, including sentences about the defect", () => {
        // "Do not write Map<string, Array>" must not become
        // "Do not write Map<string, Array<any>>", which inverts the sentence.
        const src = [
            "Do not write Map<string, Array> — it fails to compile.",
            "",
            "```ts",
            "const m: Map<string, Array> = new Map();",
            "```",
        ].join("\n");
        const out = applyDeterministicCodingRepairs(src, REASON);
        expect(out.output).toContain("Do not write Map<string, Array> — it fails to compile.");
        expect(out.output).toContain("const m: Map<string, Array<any>> = new Map();");
    });

    it("repairs unfenced output, where the whole answer is the code", () => {
        const out = applyDeterministicCodingRepairs("const m: Map<string, Array> = new Map();", REASON);
        expect(out.output).toContain("Array<any>");
    });

    it("parameterises a nested bare generic at the right depth", () => {
        const out = applyDeterministicCodingRepairs(
            "```ts\nconst m: Map<string, Array<Map<string, Set>>> = new Map();\n```",
            REASON,
        );
        expect(out.output).toContain("Map<string, Array<Map<string, Set<any>>>>");
    });

    it("does not touch a template literal containing a type name", () => {
        const src = "```ts\nconst msg = `avoid Map<string, Array> here`;\nconst m: Map<string, Array> = new Map();\n```";
        const out = applyDeterministicCodingRepairs(src, REASON);
        expect(out.output).toContain("`avoid Map<string, Array> here`");
        expect(out.output).toContain("const m: Map<string, Array<any>> = new Map();");
    });
});

describe("the repair stays inside TypeScript, and out of comments", () => {
    const REASON = "ts_static_contract:bare_generic";

    it("does not rewrite a comment warning against the defect", () => {
        // An apostrophe in "don't" broke the string scan, so comments slipped
        // through and `// don't use a bare Map<string, Array>` was rewritten
        // into advice to write exactly that.
        const src = [
            "```ts",
            "// don't use a bare Map<string, Array> here",
            "const m: Map<string, Array> = new Map();",
            "```",
        ].join("\n");
        const out = applyDeterministicCodingRepairs(src, REASON);
        expect(out.output).toContain("// don't use a bare Map<string, Array> here");
        expect(out.output).toContain("const m: Map<string, Array<any>> = new Map();");
    });

    it("leaves a non-TypeScript fence alone in a multi-language answer", () => {
        const src = [
            "```python",
            "d = {}  # Map<string, Array> in a docstring",
            "```",
            "```ts",
            "const m: Map<string, Array> = new Map();",
            "```",
        ].join("\n");
        const out = applyDeterministicCodingRepairs(src, REASON);
        expect(out.output).toContain("# Map<string, Array> in a docstring");
        expect(out.output).toContain("const m: Map<string, Array<any>> = new Map();");
    });

    it("repairs an indented fence inside a list item", () => {
        const src = "1. Example:\n\n   ```ts\n   const m: Map<string, Array> = new Map();\n   ```";
        expect(applyDeterministicCodingRepairs(src, REASON).output).toContain("Array<any>");
    });

    it("repairs an unclosed fence rather than giving up", () => {
        const src = "```ts\nconst m: Map<string, Array> = new Map();";
        expect(applyDeterministicCodingRepairs(src, REASON).output).toContain("Array<any>");
    });

    it("repairs a fence with no language tag", () => {
        const src = "```\nconst m: Map<string, Array> = new Map();\n```";
        expect(applyDeterministicCodingRepairs(src, REASON).output).toContain("Array<any>");
    });
});

describe("the gate reads a tsx/jsx fence as TSX", () => {
    const gate = (lang: string, code: string) => passesCodingQualityGate("zzsyn238 the component F (the synthetic implementation request).", "```" + lang + "\n" + code + "\n```");
    it("refuses an unclosed element in a tsx block (as TS it would be a type assertion)", () => {
        expect(gate("tsx", "export const F = () => <div>oops;")).toMatchObject({ pass: false, reason: "ts_static_contract:syntax_error" });
    });
    it("accepts a fragment, a custom element and a component in a tsx or jsx block", () => {
        expect(gate("tsx", "export const F = () => <>hi</>;")).toEqual({ pass: true });
        expect(gate("tsx", "export const F = () => <my-widget/>;")).toEqual({ pass: true });
        expect(gate("jsx", "export const F = () => <span className=\"x\">ok</span>;")).toEqual({ pass: true });
    });
    it("still accepts an angle-bracket cast in a ts block", () => {
        expect(gate("ts", "export const F = (x: unknown) => (<number>x) + 1;")).toEqual({ pass: true });
    });
    it("refuses JSX in a block fenced ts or typescript: that fence is TS only", () => {
        expect(gate("ts", "export const F = () => <div />;")).toMatchObject({ pass: false, reason: "ts_static_contract:syntax_error" });
        expect(gate("typescript", "export const F = () => <div />;")).toMatchObject({ pass: false, reason: "ts_static_contract:syntax_error" });
    });
    it("refuses mismatched JSX tags in an unlabelled block that has a TypeScript signal", () => {
        expect(gate("", "export const F = (p: { t: string }) => <div></span>;")).toMatchObject({ pass: false, reason: "ts_static_contract:syntax_error" });
    });
    it("checks each unlabelled block on its own: a valid cast and valid typed JSX in separate blocks both pass", () => {
        const two = "```\nexport const n = (x: unknown): number => (<number>x) + 1;\n```\n\n```\nexport const F = (p: { t: string }) => <span>{p.t}</span>;\n```";
        expect(passesCodingQualityGate("zzsyn238 the component F (the synthetic implementation request).", two)).toEqual({ pass: true });
    });
    it("does not check unlabelled plain HTML as TypeScript, attributes and words like return included", () => {
        expect(gate("", "<div>hello<br>")).toEqual({ pass: true });
        expect(gate("", "<div class=\"note\">hello<br></div>")).toEqual({ pass: true });
        expect(gate("", "<input class=\"email\" type=\"email\">")).toEqual({ pass: true });
        expect(gate("", "<p>Please return home<br></p>")).toEqual({ pass: true });
        expect(gate("", "<p>class schedule<br>Monday</p>")).toEqual({ pass: true });
        expect(gate("", "<p>import data<br>from CSV</p>")).toEqual({ pass: true });
        expect(gate("", "<DIV>hello<BR></DIV>")).toEqual({ pass: true });
        expect(gate("", "<p>Type: number<br></p>")).toEqual({ pass: true });
    });
    it("unlabelled JSX with no TypeScript signal is not checked; fenced tsx is", () => {
        expect(gate("", "return <div></span>;")).toEqual({ pass: true });
        expect(gate("tsx", "export const F = () => <div></span>;")).toMatchObject({ pass: false, reason: "ts_static_contract:syntax_error" });
    });
    it("markup and JSX elements are not bare generics: the gate passes them and the repair leaves them byte for byte", () => {
        const P = "zzsyn238 the component F (the synthetic implementation request).";
        for (const [lang, code] of [["", "<img alt=\"Map\" src=\"map.png\">"], ["", "return <button title=\"Set\" />;"], ["", "return <Map />;"],
            ["html", "<img alt=\"Map\" src=\"map.png\">"], ["tsx", "export const F = () => <Map />;"]] as const) {
            const out = "```" + lang + "\n" + code + "\n```";
            expect(passesCodingQualityGate(P, out), `${lang}: ${code}`).toEqual({ pass: true });
            expect(applyDeterministicCodingRepairs(out, "ts_static_contract:bare_generic").output, `${lang}: ${code}`).toBe(out);
        }
    });
    it("JSX components and quoted attributes are never bare generics: preserved byte for byte", () => {
        const P = "zzsyn238 the component F (the synthetic implementation request).";
        for (const [lang, code] of [["", "const F = (id: number) => <Map>{id}</Map>;"], ["", "return <button title=\"Items: Set;\" />;"],
            ["", "return <div title=\"Map<string, Array>\" />;"], ["tsx", "export const F = (id: number) => <Map>{id}</Map>;"],
            ["tsx", "export const F = () => <div title=\"Map<string, Array>\" />;"]] as const) {
            const out = "```" + lang + "\n" + code + "\n```";
            expect(passesCodingQualityGate(P, out), `${lang}: ${code}`).toEqual({ pass: true });
            expect(applyDeterministicCodingRepairs(out, "ts_static_contract:bare_generic").output, `${lang}: ${code}`).toBe(out);
        }
    });
    it("the repair reads the fences extraction reads: prose between a c++ block and a ts block is kept, the ts block is repaired", () => {
        const out = "```c++\nint a;\n```\nDo not write Map<string, Array>.\n```ts\nexport const m: Map<string, Array> = new Map();\n```";
        const fixed = applyDeterministicCodingRepairs(out, "ts_static_contract:bare_generic").output;
        expect(fixed).toContain("Do not write Map<string, Array>.");
        expect(fixed).toContain("export const m: Map<string, Array<any>> = new Map();");
        expect(fixed.replace("Array<any>>", "Array>")).toBe(out);   // nothing else changed
        for (const lang of ["c#", "vue.js", "objective-c"]) {
            const other = "```" + lang + "\nMap<string, Array> x;\n```\n```ts\nexport const m: Map<string, Array> = new Map();\n```";
            const r = applyDeterministicCodingRepairs(other, "ts_static_contract:bare_generic").output;
            expect(r, lang).toContain("```" + lang + "\nMap<string, Array> x;");
            expect(r, lang).toContain("Map<string, Array<any>> = new Map();");
        }
    });
    it("literal and object type arguments are kept; only the bare reference gains <any>", () => {
        const P = "zzsyn238 the component F (the synthetic implementation request).";
        for (const [code, want] of [["export type X = Record<\"field\", Array>;", "Record<\"field\", Array<any>>"],
            ["export type X = Map<{ id: number }, Array>;", "Map<{ id: number }, Array<any>>"]] as const) {
            const out = "```ts\n" + code + "\n```";
            expect(passesCodingQualityGate(P, out)).toMatchObject({ pass: false, reason: "ts_static_contract:bare_generic" });
            const fixed = applyDeterministicCodingRepairs(out, "ts_static_contract:bare_generic").output;
            expect(fixed).toContain(want);
            expect(passesCodingQualityGate(P, fixed)).toEqual({ pass: true });
        }
    });
    it("a real bare generic in a TypeScript block is still found and repaired", () => {
        const out = "```ts\nexport const m: Map<string, Array> = new Map();\n```";
        expect(passesCodingQualityGate("zzsyn238 the component F (the synthetic implementation request).", out)).toMatchObject({ pass: false, reason: "ts_static_contract:bare_generic" });
        expect(applyDeterministicCodingRepairs(out, "ts_static_contract:bare_generic").output).toContain("Map<string, Array<any>>");
    });
    const blocks = (lang: string, ...codes: string[]) => passesCodingQualityGate("zzsyn238 the component F (the synthetic implementation request).",
        codes.map(code => "```" + lang + "\n" + code + "\n```").join("\n\n"));
    it("checks every explicit block alone: two broken halves in separate blocks do not pass together", () => {
        expect(blocks("ts", "export const n = (", "123);")).toMatchObject({ pass: false, reason: "ts_static_contract:syntax_error" });
        expect(blocks("tsx", "export const F = () => <div>", "</div>;")).toMatchObject({ pass: false, reason: "ts_static_contract:syntax_error" });
    });
    it("checks every explicit block alone: one block does not supply another's symbol", () => {
        // alone, the second block's `total` is an unresolved name (not a finding); joined, it would be a number assigned to a string
        expect(blocks("ts", "export const total: number = 1;", "export const label: string = total;")).toEqual({ pass: true });
    });
});
