/**
 * No model ID drives behaviour in the local-model code: roles, fallbacks, the safety model and the keep-loaded list are
 * chosen from the models the server has registered, or from settings. The installer's download list is the one place a
 * model ID is data. Comments may mention a model; code may not.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(process.cwd(), "src");
// Model families and quantisation tags as they appear in IDs.
const MODEL_ID_LITERAL = /prism-coder[-:]\d|Qwen\d|Bonsai|Ternary-|oQ\d|[-_]mlx[-_]\d|-\d+bit\b/i;
const walk = (directory: string): string[] => readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? (entry.name === "__tests__" ? [] : walk(join(directory, entry.name))) : /\.ts$/.test(entry.name) ? [join(directory, entry.name)] : []);
/** Every non-test file under src: the oMLX and the Ollama paths alike. */
const FILES = walk(".");
// Installer data: the one place a model ID is data (the download lists).
const DATA = [join("utils", "ollamaCatalogue.ts")];
/** The source with comments removed, so only code is read (strings stay: a literal in a string is a literal). */
function code(path: string): string {
    let text = readFileSync(join(ROOT, path), "utf8");
    // The installer download list: its entries are data, and the one allowed home of a model ID.
    if (path === join("utils", "omlxSetup.ts")) text = text.replace(/export const OMLX_SETUP_MODELS = Object\.freeze\(\[[\s\S]*?\]\);/, "");
    return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

describe("model IDs in the local-model code", () => {
    it("scans every source file, the Ollama modules included", () => {
        for (const name of ["modelPicker.ts", "modelConverge.ts", "localLlm.ts", "layer1.ts"]) expect(FILES).toContain(join("utils", name));
        expect(FILES).toContain("config.ts");
        expect(FILES).toContain(join("tools", "prismInferHandler.ts"));
        expect(FILES).toContain(join("tools", "queryMemoryNaturalHandler.ts"));
        expect(FILES).toContain(join("utils", "omlxSetup.ts"));
        expect(FILES).toContain(join("utils", "omlxClassifierSetting.ts"));
        expect(FILES).toContain(join("utils", "localCodingFallbacks.ts"));
        expect(FILES).toContain(join("dashboard", "localCodingRouter.ts"));
        expect(FILES.length).toBeGreaterThan(100);
        expect(DATA.every(path => FILES.includes(path))).toBe(true);
    });
    it.each(FILES.filter(path => !DATA.includes(path)))("%s has no model ID in code", path => {
        const hits = code(path).split("\n").map((line, index) => ({ line, number: index + 1 })).filter(entry => MODEL_ID_LITERAL.test(entry.line));
        expect(hits.map(hit => `${path}:${hit.number}: ${hit.line.trim()}`)).toEqual([]);
    });
    it("the check itself sees a literal in code and ignores one in a comment and in the installer's list", () => {
        expect(MODEL_ID_LITERAL.test('const choice = "prism-coder-9b-mlx-8bit";')).toBe(true);
        expect(MODEL_ID_LITERAL.test('const choice = "Qwen3-example";')).toBe(true);
        expect(MODEL_ID_LITERAL.test("const choice = settings.model;")).toBe(false);
        const setup = readFileSync(join(ROOT, "utils", "omlxSetup.ts"), "utf8");
        expect(MODEL_ID_LITERAL.test(setup)).toBe(true);
        expect(MODEL_ID_LITERAL.test(code(join("utils", "omlxSetup.ts")))).toBe(false);
    });
});
