import { describe, expect, it, vi } from "vitest";
import { checkScriptSyntax as parse } from "../src/utils/typescriptDiagnostics.js";

const checkScriptSyntax = (mode: string, code: string) => parse(mode, code, Buffer.byteLength(code));

describe("complete script syntax, independent of project types", () => {
    for (const mode of ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]) {
        it(mode + " checks the entire module without resolving imports", () => {
            for (const [source, broken] of [
                ['import { rate } from "./pricing"; export const tax = rate(42);', "export const tax = ;"],
                ['function paint(ctx) { ctx.fillRect(0, 0, 1, 1); }', "function paint(ctx) { if (ctx) {"],
            ]) {
                expect(checkScriptSyntax(mode, source)).toMatchObject({ status: "valid", reason: "parsed" });
                const result = checkScriptSyntax(mode, source + "\n" + broken);
                expect(result).toMatchObject({ status: "invalid", reason: "syntax_error", line: 2 });
                expect(JSON.stringify(result)).not.toContain("paint");
            }
        });

        it(mode + " keeps dialect boundaries", () => {
            const typed = ["ts", "tsx", "mts", "cts"].includes(mode);
            const jsx = mode === "tsx" || mode === "jsx";
            for (const source of ["interface Row { n: number }", "const x: MissingType = 1;"]) {
                expect(checkScriptSyntax(mode, source).status).toBe(typed ? "valid" : "invalid");
            }
            for (const source of ["<View/>;", "export default <View />;", "const icon = <><i/></>;"]) {
                expect(checkScriptSyntax(mode, source).status).toBe(jsx ? "valid" : "invalid");
            }
            expect(checkScriptSyntax(mode, 'const text = "<div/>";').status).toBe("valid");
        });
    }

    it("does not guess an unknown dialect or execute input", () => {
        expect(checkScriptSyntax("vue", "x")).toMatchObject({ status: "unchecked", reason: "unsupported" });
        expect(checkScriptSyntax("js", 'throw Error("never run");').status).toBe("valid");
    });
});

describe("script parser admission and failure reporting", () => {
    it("counts UTF-8 bytes and never parses a truncated prefix", () => {
        const source = 'const label = "東京";';
        const size = Buffer.byteLength(source);
        expect(parse("js", source, size).status).toBe("valid");
        for (const limit of [size - 1, source.length, NaN, Infinity, -1, 1.5]) {
            expect(parse("js", source, limit)).toMatchObject({ status: "unchecked", reason: "limit" });
        }
        expect(parse("js", source + "(", size)).toMatchObject({ status: "unchecked", reason: "limit" });
    });

    it.each(["parser_unavailable", "parser_error"])("reports %s without blaming source", async reason => {
        vi.resetModules();
        const load = vi.fn(() => {
            if (reason === "parser_unavailable") throw Error("compiler not installed");
            return { createSourceFile() { throw Error("compiler failed"); } };
        });
        vi.doMock("node:module", async importOriginal => ({
            ...await importOriginal<typeof import("node:module")>(), createRequire: () => load,
        }));
        try {
            const { checkScriptSyntax } = await import("../src/utils/typescriptDiagnostics.js");
            expect(checkScriptSyntax("ts", "x", 0).reason).toBe("limit");
            expect(load).not.toHaveBeenCalled();
            expect(checkScriptSyntax("ts", "x", 1)).toEqual({ parser: "typescript", status: "unchecked", reason });
            expect(load).toHaveBeenCalledWith("typescript");
        } finally {
            vi.doUnmock("node:module");
            vi.resetModules();
        }
    });
});

describe("complete declaration grammar", () => {
    it.each(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"])("checks initializers in %s without type checking", mode => {
        for (const bad of ["const a;", "export const a=1, b;", "let [x];", "for (const x;;) {}", "// @ts-nocheck\nconst x;", "// @ts-ignore\nconst x;", "break;", "continue;"]) {
            expect(checkScriptSyntax(mode, bad), bad).toMatchObject({ status: "invalid", reason: "syntax_error" });
        }
        for (const good of ["for (const x of xs) {}", "for (const k in obj) {}", "let a;", "const a = unknownName;"]) {
            expect(checkScriptSyntax(mode, good), good).toMatchObject({ status: "valid" });
        }
    });
    it("retains ambient declarations and distinguishes module return from a CommonJS wrapper", () => {
        expect(checkScriptSyntax("ts", "declare namespace N { const x: number; }").status).toBe("valid");
        expect(checkScriptSyntax("ts", "declare const n: External;").status).toBe("valid");
        expect(checkScriptSyntax("mjs", "return 1;").status).toBe("invalid");
        expect(checkScriptSyntax("cjs", "return 1;").status).toBe("valid");
    });
});

describe("module grammar reported by the compiler's semantic pass", () => {
    it.each([
        "export const rate = 1,;",
        "export function load(){ await work(); }",
        "export function f(v){ if (v) const x = 2; }",
        'function f(){ import x from "x"; }',
        "function f(){ for await (const x of xs) {} }",
    ])("rejects invalid placement in %s", code => {
        for (const mode of ["mjs", "ts", "js", "tsx"]) {
            expect(checkScriptSyntax(mode, code), mode).toMatchObject({ status: "invalid", reason: "syntax_error", line: 1 });
        }
    });
    it("retains valid modules without resolving project names or inferring a module target", () => {
        for (const code of [
            'import x from "x"; export const rate = compute(x,);',
            "export async function load(){ await work(); }",
            "export function f(v){ if (v) { const x = 2; } }",
            'async function f(){ await import("x"); }',
            "await work();",
        ]) expect(checkScriptSyntax("mjs", code), code).toMatchObject({ status: "valid" });
    });
});
