/**
 * Real type checking for generated TypeScript, plus one AST rule a type checker
 * cannot express.
 *
 * A regex gate catches only a fixed set of defect classes (for example TS2314,
 * a generic with no type argument) and is easily defeated by the next shape,
 * such as a doubly-linked-list splice written as `node.next?.prev = this.head`,
 * which is TS2779 and does not compile. Extending the regex per error code is
 * an arms race the compiler already wins.
 *
 * WHY THIS IS NOT JUST `tsc`. A generated snippet has no tsconfig, no resolved
 * imports, and no way to declare whether it targets the DOM or Node. Checking a
 * fragment therefore produces errors about the HARNESS rather than the code
 * (for example a snippet's own `Node` class colliding with the DOM's `Node`).
 * A gate that fails correct code gets switched off, so the design is an
 * ALLOWLIST: a diagnostic is reported only if its code appears in
 * ALLOWED_CODES. That, and nothing else, is what prevents a context failure
 * from being reported as a defect.
 *
 * Two things that look load-bearing and are not, recorded so nobody trusts
 * them for safety:
 *
 *   IGNORED_CODES does NOT filter anything. It marks codes already triaged as
 *   context failures, so the debug log can flag genuinely unclassified ones.
 *   Emptying it changes no reported finding.
 *
 *   The narrow default library (`lib.es2022.d.ts`, no DOM) is defence in depth,
 *   not protection: diagnostics produced by a wider library would fall outside
 *   the allowlist and not be reported anyway. It is kept because less noise and
 *   less work are both worth having.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { debugLog } from "./logger.js";

/** Semantic diagnostics that indict the SNIPPET. */
/** TS2314: a generic type used without its type arguments (`Map<string, Array>`). */
const BARE_GENERIC_CODE = 2314;
const ALLOWED_CODES = new Map<number, string>([
    [BARE_GENERIC_CODE, "bare_generic"], // Map<string, Array>
    [2779, "optional_chain_assignment"],  // node.next?.prev = x
    [2322, "type_not_assignable"],        // Promise<PromiseSettledResult[]> as Promise<void>
    [7006, "implicit_any_param"],         // (listener) => ... under strict — CONDITIONAL, see below
]);

/**
 * An implicit `any` only indicts the snippet once everything else resolved.
 *
 * `app.get("/", (req, res) => ...)` is correct Express, and `req` is implicitly
 * any ONLY because a fragment cannot resolve `express`. Reporting that blames
 * the harness. So TS7006 is suppressed whenever a module or name failed to
 * resolve — found by attacking the allowlist rather than by review.
 */
const CONDITIONAL_ON_RESOLUTION = 7006;
const RESOLUTION_FAILURE_CODES = new Set([2304, 2307, 2792, 2583]);

/**
 * Codes already triaged as context failures rather than defects.
 *
 * NOT a filter — the allowlist above is what decides what is reported. This
 * exists so the debug log can distinguish "known to be noise" from "never seen
 * before", which is how the allowlist gets extended from evidence.
 *
 * 2304/2583/2584 unresolved name, 2307 unresolved module, 2300 duplicate
 * identifier, 2315/2554 a snippet type shadowed by a lib type (the `Node`
 * collision), 6053 a lib file we did not serve, 2686/2695 UMD and expression
 * complaints that only make sense inside a real project.
 */
const IGNORED_CODES = new Set([2300, 2304, 2307, 2315, 2554, 2583, 2584, 2686, 2695, 2792, 6053]);

let tsModule: typeof import("typescript") | null | undefined;

/** Loaded once, synchronously, so the quality gate stays synchronous. */
function loadTypeScript(): typeof import("typescript") | null {
    if (tsModule !== undefined) return tsModule;
    try {
        tsModule = createRequire(import.meta.url)("typescript") as typeof import("typescript");
    } catch (e) {
        // A declared dependency, so this means a broken install. The regex floor
        // in codingQualityPolicy still runs; this enhancement simply does not.
        debugLog(`[ts-diagnostics] typescript unavailable: ${e instanceof Error ? e.message : e}`);
        tsModule = null;
    }
    return tsModule;
}

type ScriptCheck = {
    parser: "typescript";
} & (
    | { status: "valid"; reason: "parsed" }
    | { status: "invalid"; reason: "syntax_error"; line: number; column: number }
    | { status: "unchecked"; reason: "unsupported" | "parser_unavailable" | "parser_error" | "limit" }
);

/** Preserve ambient declaration context without passing the caller's path to the parser. */
export function scriptModeForPath(path: string, extension: string): string {
    return /[.]d[.][cm]?ts$/i.test(path) ? "d." + extension : extension;
}

export function isScriptMode(mode: string): boolean {
    return ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "d.ts", "d.mts", "d.cts"].includes(mode);
}

// Grammar errors TypeScript emits during binding/checking. Exclude resolution,
// inferred types and compiler-target restrictions such as top-level await.
const SCRIPT_GRAMMAR_ERRORS = new Set([
    1009, 1156,                         // trailing comma, misplaced lexical declaration
    1103, 1308,                         // for-await and await outside an async context
    1104, 1105, 1107, 1115, 1116,       // illegal jumps and labels
    1091, 1188, 1190,                   // malformed for-in/of declarations
    1232, 1473, 1474,                   // misplaced static imports and exports
]);

/** Syntax only. The caller supplies a resolved dialect and a complete buffer. */
export function checkScriptSyntax(mode: string, code: string, maxBytes: number): ScriptCheck {
    const parser = "typescript";
    if (!isScriptMode(mode)) {
        return { parser, status: "unchecked", reason: "unsupported" };
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || Buffer.byteLength(code, "utf8") > maxBytes) {
        return { parser, status: "unchecked", reason: "limit" };
    }
    const ts = loadTypeScript();
    if (!ts) return { parser, status: "unchecked", reason: "parser_unavailable" };
    try {
        const name = "input." + mode;
        const source = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
        const program = ts.createProgram([name], {
            allowJs: true, checkJs: true, noLib: true, noResolve: true, noEmit: true, types: [],
            jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest,
        }, {
            getSourceFile: file => file === name ? source : undefined,
            getDefaultLibFileName: () => "",
            writeFile: () => { /* noEmit */ },
            getCurrentDirectory: () => "/",
            getCanonicalFileName: file => file,
            useCaseSensitiveFileNames: () => true,
            getNewLine: () => "\n",
            fileExists: file => file === name,
            readFile: file => file === name ? code : undefined,
        });
        const error = program.getSyntacticDiagnostics(source).find(d => d.category === ts.DiagnosticCategory.Error);
        let offset = error?.start;
        if (error && offset === undefined) return { parser, status: "unchecked", reason: "parser_error" };
        // TypeScript puts some grammar errors in the semantic pass. Never reject
        // unresolved imports or types, or assume a CommonJS file lacks a wrapper.
        if (!error) {
            const plainJs = mode === "js" || mode === "mjs" || mode === "cjs";
            const visit = (node: import("typescript").Node): import("typescript").Node | undefined => {
                if (plainJs && (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node))) return node;
                if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)) return;
                // A compiler suppression comment cannot make an initializer optional.
                if (!source.isDeclarationFile && ts.isVariableDeclarationList(node)
                    && !ts.isForInStatement(node.parent) && !ts.isForOfStatement(node.parent)) {
                    const required = node.flags & (ts.NodeFlags.Const | ts.NodeFlags.Using);
                    const missing = node.declarations.find(d => !d.initializer && (required || !ts.isIdentifier(d.name)));
                    if (missing) return missing;
                }
                return ts.forEachChild(node, visit);
            };
            offset = visit(source)?.getStart(source);
            if (offset === undefined) {
                const grammar = program.getSemanticDiagnostics(source).find(d =>
                    SCRIPT_GRAMMAR_ERRORS.has(d.code) ||
                    (d.code === 1108 && (mode === "mjs" || mode === "mts")));
                offset = grammar?.start;
            }
        }
        if (offset === undefined) return { parser, status: "valid", reason: "parsed" };
        const pos = source.getLineAndCharacterOfPosition(offset);
        return { parser, status: "invalid", reason: "syntax_error", line: pos.line + 1, column: pos.character + 1 };
    } catch {
        return { parser, status: "unchecked", reason: "parser_error" };
    }
}

const libCache = new Map<string, string | undefined>();

function readLib(libDir: string, file: string): string | undefined {
    if (!libCache.has(file)) {
        try {
            libCache.set(file, readFileSync(join(libDir, file), "utf8"));
        } catch {
            libCache.set(file, undefined);
        }
    }
    return libCache.get(file);
}

/**
 * Allowed findings only, de-duplicated, stable order. Empty when unavailable.
 *
 * `fenced` says the text was inside a ``` block, i.e. the model MEANT it as
 * code. Only then is a parse failure attributable to the snippet. Unfenced
 * output is ambiguous: "the function takes a value: string and returns a
 * formatted result" is a sentence, and reporting it as a syntax error rejects a
 * correct answer. Ambiguity favours the caller.
 */
export function typecheckSnippet(code: string, fenced = true, lang?: "ts" | "tsx"): string[] {
    const ts = loadTypeScript();
    if (!ts) return [];
    // A block fenced as tsx/jsx is TSX: there `<div>x` is an element, where TS would read it as a type assertion and accept it.
    if (lang === "tsx") return checkSnippetAs(ts, code, fenced, "snippet.tsx");
    const asTs = checkSnippetAs(ts, code, fenced, "snippet.ts");
    if (lang === "ts") return asTs;
    // Unlabelled: JSX does not parse in a .ts file, so a draft that fails to parse as TS is checked as TSX; TSX accepts all of TS but
    // the angle-bracket cast (<T>x), so TS goes first. A draft that parses as neither keeps the TS result.
    if (!asTs.includes("syntax_error")) return asTs;
    const asTsx = checkSnippetAs(ts, code, fenced, "snippet.tsx");
    return asTsx.includes("syntax_error") ? asTs : asTsx;
}

/** Where each bare generic type reference ends (compiler diagnostic 2314, a generic type used without its type arguments), in a
 *  snippet that parses: the deterministic repair inserts `<any>` exactly there. The compiler decides what is a type reference, so
 *  markup, element names, attributes, strings and comments are never touched. Empty when the compiler is unavailable. */
export function bareGenericEnds(code: string, lang?: "ts" | "tsx"): number[] {
    const ts = loadTypeScript();
    if (!ts) return [];
    const kind = lang ?? (checkSnippetAs(ts, code, true, "snippet.ts").includes("syntax_error") ? "tsx" : "ts");
    const run = runSnippet(ts, code, kind === "tsx" ? "snippet.tsx" : "snippet.ts");
    if (!run || run.syntactic.length > 0) return [];
    return run.semantic.filter(d => d.code === BARE_GENERIC_CODE && d.start !== undefined && d.length !== undefined)
        .map(d => d.start! + d.length!).sort((x, y) => y - x);
}

/** Unlabelled text that starts with markup is markup (an HTML answer, a template), not TypeScript: neither language signal applies. */
export const startsWithMarkup = (code: string): boolean => code.trimStart().startsWith("<");

/** Compiles one snippet against the bundled libraries; null when the compiler fails. */
function runSnippet(ts: typeof import("typescript"), code: string, name: "snippet.ts" | "snippet.tsx"):
    { syntactic: readonly import("typescript").Diagnostic[]; semantic: readonly import("typescript").Diagnostic[] } | null {
    const libDir = dirname(createRequire(import.meta.url).resolve("typescript"));

    const sourceOf = (file: string): string | undefined =>
        file === name ? code : readLib(libDir, file);

    const host: import("typescript").CompilerHost = {
        getSourceFile: (file) => {
            const text = sourceOf(file);
            return text === undefined
                ? undefined
                : ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
        },
        getDefaultLibFileName: () => "lib.es2022.d.ts",
        writeFile: () => { /* noEmit */ },
        getCurrentDirectory: () => "/",
        getCanonicalFileName: (file) => file,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        fileExists: (file) => sourceOf(file) !== undefined,
        readFile: sourceOf,
    };

    let syntactic: readonly import("typescript").Diagnostic[];
    let semantic: readonly import("typescript").Diagnostic[];
    try {
        const program = ts.createProgram([name], {
            strict: true,
            target: ts.ScriptTarget.ES2022,
            noEmit: true,
            types: [],
            skipLibCheck: true,
            ...(name === "snippet.tsx" ? { jsx: ts.JsxEmit.Preserve } : {}),
        }, host);
        syntactic = program.getSyntacticDiagnostics();
        semantic = program.getSemanticDiagnostics();
    } catch (e) {
        debugLog(`[ts-diagnostics] check failed: ${e instanceof Error ? e.message : e}`);
        return null;
    }
    return { syntactic, semantic };
}

function checkSnippetAs(ts: typeof import("typescript"), code: string, fenced: boolean, name: "snippet.ts" | "snippet.tsx"): string[] {
    const run = runSnippet(ts, code, name);
    if (!run) return [];
    const { syntactic, semantic } = run;

    // A parse failure needs no allowlist. Nothing about a missing library or an
    // unresolved import can make a brace go missing, so a syntactic diagnostic
    // always indicts the snippet. And once the file does not parse, the semantic
    // results describe a tree that was never valid, so they are not consulted.
    if (syntactic.length > 0) return fenced ? ["syntax_error"] : [];

    const unresolved = semantic.some(d => RESOLUTION_FAILURE_CODES.has(d.code));

    const found = new Set<string>();
    for (const d of semantic) {
        if (d.code === CONDITIONAL_ON_RESOLUTION && unresolved) continue;
        const name_ = ALLOWED_CODES.get(d.code);
        if (name_) found.add(name_);
        else if (!IGNORED_CODES.has(d.code)) {
            // Neither indicted nor excused. Logged so the lists can be extended
            // from evidence rather than guessed at; never reported as a finding,
            // because an unclassified code is exactly the kind that turns out to
            // be about the harness.
            debugLog(`[ts-diagnostics] unclassified TS${d.code}`);
        }
    }
    return [...found].sort();
}

const DEFERRED_METHOD = /^(then|catch|finally)$/;
const DEFERRED_FN = /^(setTimeout|setInterval|setImmediate|queueMicrotask)$/;

/**
 * A value mutated inside a promise or timer callback and then returned
 * synchronously by the enclosing function.
 *
 * Valid TypeScript, and wrong: the callback runs in a later microtask, so the
 * returned value never includes it (for example `emit()` incrementing a counter
 * inside `result.then(() => count++)` and returning before it runs). No type
 * checker expresses this, but the AST is already loaded, so the rule is nearly
 * free.
 */
export function findDeferredMutationReturnedSync(code: string): string[] {
    const ts = loadTypeScript();
    if (!ts) return [];
    const sf = ts.createSourceFile("snippet.ts", code, ts.ScriptTarget.ES2022, true);
    const hits = new Set<string>();

    const insideDeferredCallback = (node: import("typescript").Node): boolean => {
        for (let p = node.parent; p; p = p.parent) {
            if (ts.isCallExpression(p)) {
                const callee = p.expression;
                if (ts.isPropertyAccessExpression(callee) && DEFERRED_METHOD.test(callee.name.text)) return true;
                if (ts.isIdentifier(callee) && DEFERRED_FN.test(callee.text)) return true;
            }
            // Stop at the enclosing function: a mutation in a sibling function
            // says nothing about this one's return value.
            if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) return false;
        }
        return false;
    };

    const inspect = (fn: import("typescript").Node): void => {
        const mutatedLate = new Set<string>();
        const returned = new Set<string>();
        const visit = (n: import("typescript").Node): void => {
            const target =
                (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) && ts.isIdentifier(n.operand)
                    ? n.operand.text
                    : ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && [
                        ts.SyntaxKind.EqualsToken,
                        ts.SyntaxKind.PlusEqualsToken,
                        ts.SyntaxKind.MinusEqualsToken,
                    ].includes(n.operatorToken.kind)
                        ? n.left.text
                        : null;
            if (target && insideDeferredCallback(n)) mutatedLate.add(target);
            if (ts.isReturnStatement(n) && n.expression && ts.isIdentifier(n.expression)) {
                returned.add(n.expression.text);
            }
            // Do not descend into a NESTED named function or method: it has its
            // own scope and its own `count`, and `scan` visits it separately.
            // Without this, `inner`'s deferred mutation was credited to `outer`,
            // flagging correct code. Arrow functions and anonymous function
            // expressions ARE entered, because that is what a callback is.
            if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) return;
            ts.forEachChild(n, visit);
        };
        ts.forEachChild(fn, visit);
        for (const v of mutatedLate) if (returned.has(v)) hits.add(v);
        return;
    };

    const scan = (n: import("typescript").Node): void => {
        if (ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) inspect(n);
        ts.forEachChild(n, scan);
    };
    ts.forEachChild(sf, scan);
    return hits.size ? ["deferred_mutation_returned_sync"] : [];
}

/** Every TypeScript finding for a snippet, type errors and the AST rule. */
export function analyzeTypeScript(code: string, fenced = true, lang?: "ts" | "tsx"): string[] {
    return [...typecheckSnippet(code, fenced, lang), ...findDeferredMutationReturnedSync(code)].sort();
}
