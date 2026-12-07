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
const FAMILY = /prism-coder[-:]\d|Qwen\d|Bonsai|Ternary-|oQ\d|[-_]mlx[-_]\d|-\d+bit\b/i;
// Any model ID, whatever its family: an Ollama tag (`name:7b`, `name:1.5b-q4`) or a repository ID (`owner/name-7b`, `owner/name-mlx`).
const OLLAMA_TAG = /(?<![\w.])([A-Za-z][\w.-]*)(?:\/[\w.-]+)?:\d+(?:\.\d+)?[bBmM](?![\w])/g;
// A duration is not a model: `timeout:30m`, `ttl:5m`, `keep_alive:10m`. The word before the colon says so.
const DURATION_WORD = /^(?:timeout|ttl|keep_?alive|interval|delay|wait|expires?|expiry|duration|deadline|after|every|window|age|retry|backoff|period|sleep|budget|limit|max|min|poll|cache|lifetime|grace|idle|since|until|within)/i;
const hasOllamaTag = (text: string): boolean => [...text.matchAll(OLLAMA_TAG)].some(match => !DURATION_WORD.test(match[1]));
const REPOSITORY_ID = /(?<![\w.:/-])[A-Za-z][\w-]*\/[A-Za-z][\w.-]*?(?:-\d+(?:\.\d+)?[bB]|-mlx|-gguf)(?![A-Za-z0-9])/;
const MODEL_ID_LITERAL = { test: (text: string) => FAMILY.test(text) || hasOllamaTag(text) || REPOSITORY_ID.test(text) };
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
    return withoutComments(text);
}
/** Whether a `/` after this code starts a regular expression (an operator or bracket before it) rather than a division. */
const startsRegex = (before: string): boolean => {
    const tail = before.trimEnd();
    return tail === "" || /[(,=:[!&|?{};+\-*%<>~^]$/.test(tail) || /(?:^|[^\w$])(?:return|typeof|case|in|of|void|delete|throw|await|yield)$/.test(tail);
};
/** Comments removed by reading the source, not by pattern: a `/*` or `//` inside a string or template does not start a comment. */
export function withoutComments(text: string): string {
    let out = "", i = 0;
    while (i < text.length) {
        const c = text[i], next = text[i + 1];
        if (c === "'" || c === '"' || c === "`") {
            let j = i + 1;
            while (j < text.length && text[j] !== c) { j += text[j] === "\\" ? 2 : 1; if (c !== "`" && text[j] === "\n") break; }
            out += text.slice(i, j + 1); i = j + 1;
        } else if (c === "/" && next !== "/" && next !== "*" && startsRegex(out)) {
            // A regular expression literal: it can hold quotes, backticks and slashes that are not strings or comments.
            let j = i + 1, inClass = false;
            while (j < text.length && text[j] !== "\n" && (inClass || text[j] !== "/")) { if (text[j] === "\\") j++; else if (text[j] === "[") inClass = true; else if (text[j] === "]") inClass = false; j++; }
            out += text.slice(i, j + 1); i = j + 1;
        } else if (c === "/" && next === "/") { while (i < text.length && text[i] !== "\n") i++; }
        else if (c === "/" && next === "*") { const end = text.indexOf("*/", i + 2); const stop = end < 0 ? text.length : end + 2; out += text.slice(i, stop).replace(/[^\n]/g, ""); i = stop; }
        else { out += c; i++; }
    }
    return out;
}

describe("model IDs in the local-model code", () => {
    it("scans every source file, the Ollama modules included", () => {
        for (const name of ["modelPicker.ts", "modelConverge.ts", "localLlm.ts", "layer1.ts"]) expect(FILES).toContain(join("utils", name));
        expect(FILES).toContain("config.ts");
        expect(FILES).toContain("localBridge.ts");
        expect(FILES).toContain(join("utils", "hostTasks.ts"));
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
    it("a comment marker inside a string does not hide the code after it", () => {
        const hidden = 'const a = "see /* here"; const model = "synthetic-owner:7b"; /* a real comment */ const b = 1;';
        expect(MODEL_ID_LITERAL.test(withoutComments(hidden))).toBe(true);
        expect(MODEL_ID_LITERAL.test(withoutComments('const url = "http://x"; const model = "synthetic-owner:7b";'))).toBe(true);
        expect(MODEL_ID_LITERAL.test(withoutComments("// synthetic-owner:7b\n/* org/name-7b */ const a = 1;"))).toBe(false);
        expect(MODEL_ID_LITERAL.test(withoutComments("const t = `x ${'/* '} qwen:7b`;"))).toBe(true);
    });
    it("a generic ID pattern catches a model outside the families named above, and not ordinary code", () => {
        for (const literal of ['"smollm:135m"', '"mistral:7b"', '"llama3:70b"', '"library/phi:3.8b-q4"', '"someorg/some-model-7b"', '"someorg/some-model-mlx-4bit"']) expect(MODEL_ID_LITERAL.test(literal)).toBe(true);
        for (const ordinary of ["timeout:30m", "const t = { ttl:5m };", 'keepAlive:10m', "retryAfter:15m", "idle_timeout:2m", "const ratio = a ? 4 : 2;", 'const url = "https://example.org/x";', "key: 5b", '"owner/repo"', "x.y:1", 'const ceiling: "27b" = value;', "const m = n / 2b;"]) expect(MODEL_ID_LITERAL.test(ordinary)).toBe(false);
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
