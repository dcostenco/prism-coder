import { PYTHON_MODULE_CHECK } from "./editPythonSyntax.js";
import { pythonCreationBody, readEditEnvelope } from "./editEnvelope.js";
import { spawnSync } from "node:child_process";

/**
 * Coding quality policy for prism_infer.
 *
 * This is intentionally a high-precision rejection gate, not a style linter.
 * It catches objective signs that an implementation response is incomplete or
 * structurally broken. Task-specific compilation and tests remain the final
 * authority for correctness.
 */

export interface CodingQualityResult {
    pass: boolean;
    reason?: string;
}

export interface DeterministicCodingRepairResult {
    output: string;
    changes: string[];
}

interface RejectionPattern {
    reason: string;
    pattern: RegExp;
}

const IMPLEMENTATION_REQUEST_RE = (): RegExp => served<RegExp>("routing-feature", "coding_quality.implementation_request");

const STRICT_SOURCE_REQUEST_RE = (): RegExp => served<RegExp>("routing-feature", "coding_quality.strict_source_request");

const CODE_SHAPE_RE =
    /(?:^|\n)\s*(?:(?:export|public|private|protected|internal|open|pub|static|final|abstract|async)\s+)*(?:class|interface|struct|enum|function|def|func|fun|fn|type)\s+[A-Za-z_$][\w$]*|(?:^|\n)\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=|(?:^|\n)\s*(?:[A-Za-z_$][\w$:<>,.?*[\]&]*\s+)+[A-Za-z_$][\w$]*\s*\([^;\n]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:\{|=>)|=>\s*[{(]/m;

import type { TargetCheck } from "./editValidation.js";
import { scriptModeForPath, isScriptMode, analyzeTypeScript, bareGenericEnds, checkScriptSyntax, startsWithMarkup } from "./typescriptDiagnostics.js";
import { served } from "./thinPolicy.js";

export const INCOMPLETE_IMPLEMENTATION_PATTERNS = (): readonly RejectionPattern[] => served<readonly RejectionPattern[]>("routing-feature", "coding_quality.incomplete_implementation_patterns");

const REQUIRED_SYMBOL_PATTERNS = (): readonly RegExp[] => served<readonly RegExp[]>("routing-feature", "coding_quality.required_symbol_patterns");

const PYTHON_CLASS_RE = /^(\s*)class\s+([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*:/;
const PYTHON_FUNCTION_RE = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/;
const PYTHON_DIRECT_PRIVATE_CALL_RE = /\bself\.(_[A-Za-z_]\w*)\s*\(/g;
const PYTHON_METHOD_DECORATOR_RE = /^(\s*)@(staticmethod|classmethod)\b/;
// Named, namespace, default and side-effect imports. Python also allows
// comma-separated names, so a comma alone does not identify JavaScript.
const SCRIPT_IMPORT_RE = /^\s*import\b\s*(?:[{"'*]|type\s*[{*]|(?:type\s+)?[\w$]+(?:\s+from\b|\s*,\s*[{*]))/;
const PYTHON_SIGNAL_RE =
    /```(?:python|py)\b|(?:^|\n)\s*(?:from\s+\S+\s+import|import\s+\S+|(?:async\s+)?def\s+|class\s+\w+.*:)/im;
const UNFENCED_PYTHON_START_RE =
    /^\s*(?:from\s+\S+\s+import|import\s+\S+|(?:async\s+)?def\s+|class\s+\w+)/i;
function hasScriptImport(code: string): boolean {
    // A later example in a Python string must not override an earlier
    // Python declaration or import. Use the first language signal.
    const first = code.search(/^\s*(?:import\b|from\s+\S+\s+import\b|(?:async\s+)?def\s+|class\s+\w+.*:)/m);
    return first >= 0 && SCRIPT_IMPORT_RE.test(code.slice(first));
}
const TRAILING_PROSE_LINE_RE =
    /^(?!(?:async\s+def|def|class|from|import|return|raise|yield|assert|del|global|nonlocal|if|elif|else|for|while|try|except|finally|with|match|case)\b)(?![A-Za-z_]\w*\s*=)[A-Za-z][A-Za-z'’-]*:?(?:\s+(?:[A-Za-z][A-Za-z'’+/-]*|`[^`\r\n]+`|https?:\/\/\S+|\d[\w.,%()+\-]*|[+*=<>-])){2,}[.!?]$/;
const TRAILING_URL_LINE_RE = /^https?:\/\/\S+$/i;
const PYTHON_INVALID_DEF_RE =
    /(?:^|\n)\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*:/m;
const PYTHON_READY_SENTINEL = "PRISM_PYTHON_READY";
const PYTHON_AST_SCRIPT =
    `import ast,sys; print('${PYTHON_READY_SENTINEL}', flush=True); ` +
    "source=sys.stdin.read(); " + PYTHON_MODULE_CHECK;
const PYTHON_COMMANDS = ["python3", "python"] as const;
const PYTHON_CHILDREN_KEYS_UNPACK_RE =
    /\bfor\s+[A-Za-z_]\w*\s*,\s*child(?:_node)?\s+in\s+(?:sorted\(\s*)?[A-Za-z_][\w.]*\.children\.keys\(\)\s*\)?\s*:/;

interface PythonScope {
    kind: "class" | "function";
    indent: number;
    classScope?: PythonClassScope;
}

interface PythonClassScope {
    hasBase: boolean;
    definedMethods: Set<string>;
    directPrivateCalls: Set<string>;
    supportsDynamicLookup: boolean;
}

interface MissingReceiverAssignment {
    lineIndex: number;
    name: string;
}

interface ExtractedCode {
    all: string;
    python?: string;
    /** Only TypeScript blocks, each with the language its fence names. The analyzer must never be pointed at prose or at
     *  another language's code (a repair must never edit, say, a python block). A block fenced ts/typescript is checked as TS only,
     *  one fenced tsx/jsx as TSX (where `<div>x` is an element and not a type assertion), and an unlabelled one as TS with a TSX
     *  retry when it has JSX. Unlabelled code is TypeScript only with a TypeScript signal and when it does not start with markup
     *  (unlabelled JSX with no TypeScript signal is not checked). Every block is checked
     *  alone: a valid angle-bracket cast and valid JSX cannot share one file, and separate blocks must not complete or supply each
     *  other. */
    typescript: Array<{ code: string; lang?: "ts" | "tsx" }>;
    strictSyntax: boolean;
}

/** Enough of a type-annotation or declaration signal to call a block TypeScript. */
const TS_SIGNAL_RE =
    /:\s*(?:string|number|boolean|void|any|unknown|never|Promise<)\b|\binterface\s+[A-Z]|\bexport\s+(?:class|interface|type|abstract)\b|\b(?:private|public|protected|readonly)\s+\w+\s*[:=]|<[A-Z]\w*(?:\s*,\s*[A-Z]\w*)*>/;

function extractUnfencedPythonCode(output: string): string | undefined {
    const lines = output.trim().split(/\r?\n/);
    const start = lines.findIndex((line) => UNFENCED_PYTHON_START_RE.test(line));
    if (start < 0) return undefined;

    let end = lines.length;
    for (let index = start + 1; index < lines.length; index++) {
        const line = lines[index];
        const previousLine = lines[index - 1];
        if (
            previousLine.trim().length === 0 &&
            indentation(line) === 0 &&
            (
                TRAILING_PROSE_LINE_RE.test(line.trim()) ||
                TRAILING_URL_LINE_RE.test(line.trim())
            )
        ) {
            end = index;
            break;
        }
    }

    const code = lines.slice(start, end).join("\n").trim();
    return code || undefined;
}

/** The fenced blocks of an answer, with the offset where each one's content starts: extraction and the repair read the same blocks. */
function fencedBlocks(output: string): Array<{ language?: string; raw: string; start: number }> {
    return [...output.matchAll(/```([A-Za-z0-9_+#.-]+)?\s*\n([\s\S]*?)```/g)].map((match) => ({
        language: match[1]?.toLowerCase(),
        raw: match[2],
        start: (match.index ?? 0) + match[0].length - 3 - match[2].length,
    }));
}

/** How a block is checked as TypeScript: as "ts", as "tsx", "auto" for unlabelled code (TS, then TSX if it does not parse and has
 *  JSX), or not at all. Unlabelled code counts only with a TypeScript signal and when it does not start with markup. */
function typescriptKind(language: string | undefined, code: string): "ts" | "tsx" | "auto" | null {
    if (language === "ts" || language === "typescript") return "ts";
    if (language === "tsx" || language === "jsx") return "tsx";
    if (language) return null;
    return !startsWithMarkup(code) && (hasScriptImport(code) || TS_SIGNAL_RE.test(code) || TS_BARE_GENERIC_RE.test(code)) ? "auto" : null;
}

function extractCode(output: string): ExtractedCode {
    const blocks = fencedBlocks(output).map((block) => ({
        language: block.language,
        code: block.raw.trim(),
    })).filter((block) => block.code.length > 0);

    if (blocks.length === 0) {
        const bare = output.trim();
        const script = hasScriptImport(bare);
        const python = script ? undefined : extractUnfencedPythonCode(output);
        return {
            all: bare,
            ...(python ? { python } : {}),
            typescript: !python && typescriptKind(undefined, bare) ? [{ code: bare }] : [],
            strictSyntax: script,
        };
    }

    const pythonBlocks = blocks
        .filter((block) => (
            block.language === "python" ||
            block.language === "py" ||
            (!block.language && !hasScriptImport(block.code) && PYTHON_SIGNAL_RE.test(block.code))
        ))
        .map((block) => block.code);

    // Every block on its own, with its own language: two halves of a broken statement in separate blocks do not make one valid
    // snippet, and one block does not lend its symbols to another.
    const typescript: ExtractedCode["typescript"] = blocks.flatMap((block) => {
        const kind = typescriptKind(block.language, block.code);
        return kind === null ? [] : [{ code: block.code, ...(kind === "auto" ? {} : { lang: kind }) }];
    });

    return {
        all: blocks.map((block) => block.code).join("\n\n"),
        ...(pythonBlocks.length > 0
            ? { python: pythonBlocks.join("\n\n") }
            : {}),
        typescript,
        strictSyntax: true,
    };
}

function indentation(line: string): number {
    return line.match(/^\s*/)?.[0].replace(/\t/g, "    ").length ?? 0;
}

function pythonBlockEnd(lines: string[], start: number, blockIndent: number): number {
    let end = start + 1;
    while (end < lines.length) {
        const line = lines[end];
        if (line.trim() && indentation(line) <= blockIndent) break;
        end++;
    }
    return end;
}

function directBodyIndent(
    lines: string[],
    start: number,
    end: number,
): number | undefined {
    const indents = lines
        .slice(start + 1, end)
        .filter((line) => line.trim() && !line.trimStart().startsWith("#"))
        .map(indentation);
    return indents.length > 0 ? Math.min(...indents) : undefined;
}

function findConstructorMissingReceiverAssignments(
    lines: string[],
): MissingReceiverAssignment[] {
    const assignments: MissingReceiverAssignment[] = [];

    for (let classIndex = 0; classIndex < lines.length; classIndex++) {
        const classMatch = lines[classIndex].match(PYTHON_CLASS_RE);
        if (!classMatch) continue;

        const classIndent = indentation(lines[classIndex]);
        const classEnd = pythonBlockEnd(lines, classIndex, classIndent);
        const classBodyIndent = directBodyIndent(lines, classIndex, classEnd);
        if (classBodyIndent === undefined) continue;

        const selfAttributes = new Set<string>();
        const selfAttributeRe = /\bself\.([A-Za-z_]\w*)\b/g;
        for (const line of lines.slice(classIndex + 1, classEnd)) {
            for (const match of line.matchAll(selfAttributeRe)) {
                selfAttributes.add(match[1]);
            }
        }

        for (let functionIndex = classIndex + 1; functionIndex < classEnd; functionIndex++) {
            const functionMatch = lines[functionIndex].match(PYTHON_FUNCTION_RE);
            if (
                !functionMatch ||
                functionMatch[2] !== "__init__" ||
                indentation(lines[functionIndex]) !== classBodyIndent
            ) {
                continue;
            }

            const functionIndent = indentation(lines[functionIndex]);
            const functionEnd = pythonBlockEnd(lines, functionIndex, functionIndent);
            const functionBodyIndent = directBodyIndent(
                lines,
                functionIndex,
                functionEnd,
            );
            if (functionBodyIndent === undefined) continue;
            const functionBody = lines
                .slice(functionIndex + 1, functionEnd)
                .join("\n");

            for (
                let bodyIndex = functionIndex + 1;
                bodyIndex < functionEnd;
                bodyIndex++
            ) {
                if (indentation(lines[bodyIndex]) !== functionBodyIndent) continue;
                const bareAssignment = lines[bodyIndex].match(
                    /^\s*([A-Za-z_]\w*)\s*=(?!=)/,
                );
                if (!bareAssignment || !selfAttributes.has(bareAssignment[1])) continue;
                const bareUseRe = new RegExp(
                    `(?<!\\.)\\b${bareAssignment[1]}\\b`,
                    "g",
                );
                if ([...functionBody.matchAll(bareUseRe)].length !== 1) continue;
                assignments.push({
                    lineIndex: bodyIndex,
                    name: bareAssignment[1],
                });
            }
        }
        classIndex = classEnd - 1;
    }

    return assignments;
}

function requiredSymbols(prompt: string): string[] {
    const symbols = new Set<string>();
    for (const pattern of REQUIRED_SYMBOL_PATTERNS()) {
        pattern.lastIndex = 0;
        for (const match of prompt.matchAll(pattern)) {
            if (match[1]) symbols.add(match[1]);
        }
    }
    return [...symbols];
}

function pythonStructureFailure(code: string): string | undefined {
    if (
        !/(?:^|\n)\s*class\s+[A-Za-z_]\w*[\s(:]/m.test(code) ||
        !/(?:^|\n)\s*(?:async\s+)?def\s+/m.test(code)
    ) {
        return undefined;
    }

    const lines = code.split(/\r?\n/);
    const scopes: PythonScope[] = [];
    const classScopes: PythonClassScope[] = [];
    let pendingDecorator: { indent: number; kind: "staticmethod" | "classmethod" } | undefined;

    for (const line of lines) {
        if (!line.trim() || line.trimStart().startsWith("#")) continue;
        const indent = indentation(line);

        while (scopes.length > 0 && scopes[scopes.length - 1].indent >= indent) {
            scopes.pop();
        }

        const decorator = line.match(PYTHON_METHOD_DECORATOR_RE);
        if (decorator) {
            pendingDecorator = {
                indent,
                kind: decorator[2] as "staticmethod" | "classmethod",
            };
            continue;
        }

        const classMatch = line.match(PYTHON_CLASS_RE);
        if (classMatch) {
            const baseList = line.match(/\(([^)]*)\)/)?.[1].trim() ?? "";
            const classScope: PythonClassScope = {
                hasBase: baseList.length > 0,
                definedMethods: new Set<string>(),
                directPrivateCalls: new Set<string>(),
                supportsDynamicLookup: false,
            };
            classScopes.push(classScope);
            scopes.push({ kind: "class", indent, classScope });
            pendingDecorator = undefined;
            continue;
        }

        const functionMatch = line.match(PYTHON_FUNCTION_RE);
        if (functionMatch) {
            const parent = scopes[scopes.length - 1];
            const methodName = functionMatch[2];
            const parameters = functionMatch[3]
                .split(",")
                .map((parameter) => parameter.trim())
                .filter(Boolean);

            if (parent?.kind === "class") {
                parent.classScope?.definedMethods.add(methodName);
                if (methodName === "__getattr__" || methodName === "__getattribute__") {
                    if (parent.classScope) parent.classScope.supportsDynamicLookup = true;
                }
                const decoratedStatic =
                    pendingDecorator?.indent === indent &&
                    pendingDecorator.kind === "staticmethod";
                const expectedReceiver =
                    pendingDecorator?.indent === indent &&
                    pendingDecorator.kind === "classmethod"
                        ? "cls"
                        : "self";
                if (!decoratedStatic && parameters[0]?.split(/[:=]/, 1)[0].trim() !== expectedReceiver) {
                    return "python_method_missing_receiver";
                }
            }

            scopes.push({ kind: "function", indent });
            pendingDecorator = undefined;
        } else {
            pendingDecorator = undefined;
        }

        const containingClass = [...scopes]
            .reverse()
            .find((scope) => scope.kind === "class")
            ?.classScope;
        PYTHON_DIRECT_PRIVATE_CALL_RE.lastIndex = 0;
        for (const match of line.matchAll(PYTHON_DIRECT_PRIVATE_CALL_RE)) {
            containingClass?.directPrivateCalls.add(match[1]);
        }
    }

    for (const classScope of classScopes) {
        if (classScope.hasBase || classScope.supportsDynamicLookup) continue;
        for (const called of classScope.directPrivateCalls) {
            if (!classScope.definedMethods.has(called)) {
                return "python_undefined_private_helper";
            }
        }
    }
    return undefined;
}

type SyntaxObservation = Pick<TargetCheck, "status" | "reason">;

/** A replacement needs the consumer's base even if an earlier block created the file. */
export function describeEditTargets(output: string, observed?: ReadonlyMap<string, SyntaxObservation>): TargetCheck[] {
    const envelope = readEditEnvelope(output);
    if (envelope.kind !== "edits") return [];
    const paths = new Map<string, boolean>();
    for (const block of envelope.blocks) {
        paths.set(block.path, block.kind === "replace" || paths.get(block.path) === true);
    }
    return Array.from(paths, ([path, needsBase], id): TargetCheck => {
        if (needsBase) return { id, status: "unchecked", reason: "incomplete_context" };
        const check = observed?.get(path);
        if (check) return { id, status: check.status, reason: check.reason };
        const extension = /[.]([^.\/]+)$/.exec(path)?.[1].toLowerCase() ?? "";
        return { id, status: "unchecked", reason: extension === "py" || isScriptMode(extension) ? "not_checked" : "unsupported" };
    });
}

function pythonSyntaxFailure(code: string, completeFile = false, report?: (check: SyntaxObservation) => void): string | undefined {
    if (!completeFile && !PYTHON_SIGNAL_RE.test(code)) return undefined;
    if (PYTHON_INVALID_DEF_RE.test(code)) {
        report?.({ status: "invalid", reason: "syntax_error" });
        return "python_syntax_error";
    }
    let unavailable = "parser_unavailable";

    for (const command of PYTHON_COMMANDS) {
        const parsed = spawnSync(command, ["-I", "-c", PYTHON_AST_SCRIPT], {
            input: code,
            encoding: "utf8",
            timeout: 2_000,
            maxBuffer: 64 * 1024,
            windowsHide: true,
        });
        if (parsed.error && (parsed.error as NodeJS.ErrnoException).code === "ENOENT") {
            continue;
        }
        const parserStarted = parsed.stdout
            ?.split(/\r?\n/)
            .includes(PYTHON_READY_SENTINEL) === true;
        if (parsed.error || parsed.signal || !parserStarted) {
            unavailable = (parsed.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? "timeout" : "parser_error";
            if (!parserStarted) continue;
            report?.({ status: "unchecked", reason: unavailable });
            return completeFile ? "edit_parser_" + unavailable : "python_syntax_error";
        }
        report?.(parsed.status === 0 ? { status: "valid", reason: "parsed" } : { status: "invalid", reason: "syntax_error" });
        return parsed.status === 0 ? undefined : "python_syntax_error";
    }
    report?.({ status: "unchecked", reason: unavailable });
    return undefined;
}

function pythonStaticContractFailure(code: string): string | undefined {
    const issues = new Set<string>();
    const lines = code.split(/\r?\n/);
    if (findConstructorMissingReceiverAssignments(lines).length > 0) {
        issues.add("constructor_attribute_missing_receiver");
    }

    if (PYTHON_CHILDREN_KEYS_UNPACK_RE.test(code)) {
        issues.add("dict_keys_unpack");
    }

    return issues.size > 0
        ? `python_static_contract:${[...issues].sort().join(",")}`
        : undefined;
}

/**
 * A generic used with no type argument, e.g. `Map<string, Array>`.
 *
 * Models can emit this, and it is a hard compile error (TS2314), so
 * the file never builds. The compiler finds it (and the repair edits only what the compiler reports); this shape is only a
 * signal that unlabelled code is TypeScript worth compiling.
 */
const TS_GENERIC = "(?:Array|Map|Set|Promise|Record|Partial|Readonly|WeakMap|WeakSet)";
const TS_BARE_GENERIC_RE = new RegExp(
    `<[^<>]*\\b${TS_GENERIC}\\b(?!\\s*<)[^<>]*>` +
    `|:\\s*${TS_GENERIC}\\b(?!\\s*<)\\s*[={;,)\\]]`,
);

/** `Map<string, Array>` -> `Map<string, Array<any>>`: `<any>` goes after each bare generic type reference the compiler reports
 *  (TS2314), in each block checked as TypeScript and nowhere else. The compiler decides what is a type, so prose around the fences,
 *  markup, element names, attributes, strings and comments are never touched.
 *
 *  `any` rather than `unknown` on purpose: `unknown` makes the file compile and then breaks every use of the value, which trades
 *  one compile error for several. This makes the code build; it does not make it well typed. */
function repairBareGenerics(code: string): { code: string; changed: boolean } {
    const repairBlock = (text: string, kind: "ts" | "tsx" | "auto"): string => {
        let out = text;
        for (const end of bareGenericEnds(text, kind === "auto" ? undefined : kind)) out = out.slice(0, end) + "<any>" + out.slice(end);
        return out;
    };
    // A truncated answer can end inside a fence: it is read as if the fence closed there.
    const unclosed = (code.match(/```/g) ?? []).length % 2 === 1;
    const text = unclosed ? `${code}\n\`\`\`` : code;
    const blocks = fencedBlocks(text);
    if (blocks.length === 0) {
        // No fences: the whole output is the code, when it reads as TypeScript.
        const kind = typescriptKind(undefined, code);
        const out = kind === null ? code : repairBlock(code, kind);
        return { code: out, changed: out !== code };
    }
    let out = text;
    for (const block of [...blocks].reverse()) {
        const kind = typescriptKind(block.language, block.raw.trim());
        if (kind === null) continue;
        const fixed = repairBlock(block.raw, kind);
        if (fixed !== block.raw) out = out.slice(0, block.start) + fixed + out.slice(block.start + block.raw.length);
    }
    if (unclosed) out = out.slice(0, -4);
    return { code: out, changed: out !== code };
}

export function applyDeterministicCodingRepairs(
    output: string,
    reason: string,
): DeterministicCodingRepairResult {
    const envelope = readEditEnvelope(output);
    if (envelope.kind !== "edits") return repairSnippet(output, reason);
    let repaired = output;
    const changes = new Set<string>();
    for (const block of [...envelope.blocks].reverse()) {
        if (block.kind !== "create") continue;
        const python = /\.py$/i.test(block.path) && reason.startsWith("python_static_contract:");
        const typed = /\.(?:[cm]?ts|tsx)$/i.test(block.path) && reason.startsWith("ts_static_contract:");
        if (!python && !typed) continue;
        const fix = repairSnippet(block.after, reason);
        if (fix.output === block.after) continue;
        // Creation has exactly two marker lines before its body. Work backwards
        // so every offset still refers to the original, including CRLF.
        const start = output.indexOf("\n", output.indexOf("\n", block.start) + 1) + 1;
        repaired = repaired.slice(0, start) + fix.output + repaired.slice(start + block.after.length);
        for (const change of fix.changes) changes.add(change);
    }
    return { output: repaired, changes: [...changes] };
}

function repairSnippet(output: string, reason: string): DeterministicCodingRepairResult {
    if (reason.startsWith("ts_static_contract:")) {
        if (!reason.includes("bare_generic")) return { output, changes: [] };
        const repaired = repairBareGenerics(output);
        return repaired.changed
            ? { output: repaired.code, changes: ["bare_generic"] }
            : { output, changes: [] };
    }

    if (!reason.startsWith("python_static_contract:")) {
        return { output, changes: [] };
    }

    const lines = output.split(/\r?\n/);
    const changes = new Set<string>();

    if (reason.includes("constructor_attribute_missing_receiver")) {
        for (const { lineIndex, name } of findConstructorMissingReceiverAssignments(lines)) {
            const bareAssignment = lines[lineIndex].match(
                /^(\s*)([A-Za-z_]\w*)(\s*=(?!=).*)$/,
            );
            if (!bareAssignment || bareAssignment[2] !== name) continue;
            lines[lineIndex] =
                `${bareAssignment[1]}self.${name}${bareAssignment[3]}`;
            changes.add("constructor_attribute_missing_receiver");
        }
    }

    if (reason.includes("dict_keys_unpack")) {
        for (let index = 0; index < lines.length; index++) {
            if (!PYTHON_CHILDREN_KEYS_UNPACK_RE.test(lines[index])) continue;
            lines[index] = lines[index].replace(".keys()", ".items()");
            changes.add("dict_keys_unpack");
        }
    }

    return {
        output: lines.join(output.includes("\r\n") ? "\r\n" : "\n"),
        changes: [...changes].sort(),
    };
}

/**
 * Reject only objective implementation failures. Non-implementation analysis
 * in code mode remains valid prose and bypasses this specialized gate.
 */
export function passesCodingQualityGate(
    prompt: string,
    output: string,
    observed?: Map<string, SyntaxObservation>,
): CodingQualityResult {
    const implementationRequested =
        IMPLEMENTATION_REQUEST_RE().test(prompt) || STRICT_SOURCE_REQUEST_RE().test(prompt);
    // A single new-file edit supplies a complete module. Existing-file edits can be fragments.
    const target = /^Files that may change: ([^,\r\n]+\.py)\r?$/m.exec(prompt)?.[1];
    const newPythonFile = target && prompt.includes(`The new file ${target} does not exist yet.`) &&
        /^<<<<<<< FILE /m.test(output.trimStart());
    const envelope = readEditEnvelope(newPythonFile ? output.trim() : output);
    const edits = envelope.kind === "edits" ? envelope.blocks : undefined;
    if (!implementationRequested && !newPythonFile && !(edits && /^Files that may change: /m.test(prompt))) {
        return { pass: true };
    }

    for (const { reason, pattern } of INCOMPLETE_IMPLEMENTATION_PATTERNS()) {
        if (pattern.test(output)) return { pass: false, reason };
    }

    let moduleText: string | undefined;
    if (newPythonFile) {
        moduleText = pythonCreationBody(output, target);
        if (moduleText === undefined) {
            return { pass: false, reason: "python_syntax_error" };
        }
    }
    // Markers and deleted lines are never source. Replacement fragments
    // require the consumer's complete file, which is not available here.
    const extracted: ExtractedCode = edits
        ? { all: edits.map(block => block.after).join("\n"), typescript: [], strictSyntax: true }
        : extractCode(output);
    const modules: { code: string; path?: string }[] = [];
    for (const block of edits ?? []) {
        if (block.kind !== "create") continue;
        const mode = /\.(py|[cm]?[jt]s|[jt]sx)$/i.exec(block.path)?.[1].toLowerCase();
        if (!mode) continue;
        if (mode === "py") {
            modules.push({ code: moduleText ?? block.after, path: block.path });
            continue;
        }
        const syntax = checkScriptSyntax(scriptModeForPath(block.path, mode), block.after, Buffer.byteLength(block.after));
        observed?.set(block.path, { status: syntax.status, reason: syntax.reason });
        if (syntax.status === "unchecked") return { pass: false, reason: "edit_parser_" + syntax.reason };
        if (syntax.status !== "valid") return { pass: false, reason: `ts_static_contract:${syntax.reason}` };
        // The compiler already checked JS syntax in its own mode. TS-only
        // semantic rules such as implicit_any_param would reject ordinary JS.
        if (mode.includes("ts")) {
            extracted.typescript.push({ code: block.after, lang: mode === "tsx" ? "tsx" : "ts" });
        }
    }
    const code = extracted.all;
    if (STRICT_SOURCE_REQUEST_RE().test(prompt) && !CODE_SHAPE_RE.test(code)) {
        return { pass: false, reason: "code_shape_missing" };
    }

    for (const symbol of requiredSymbols(prompt)) {
        const symbolRe = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
        if (!symbolRe.test(code)) {
            return { pass: false, reason: "code_required_symbol_missing" };
        }
    }

    if (extracted.python) modules.push({ code: extracted.python });
    for (const { code: pythonCode, path } of modules) {
        const pythonSyntax = pythonSyntaxFailure(pythonCode, !!edits,
            path && observed ? check => observed.set(path, check) : undefined);
        if (pythonSyntax) return { pass: false, reason: pythonSyntax };

        const pythonStaticContract = pythonStaticContractFailure(pythonCode);
        if (pythonStaticContract) {
            return { pass: false, reason: pythonStaticContract };
        }

        const pythonFailure = pythonStructureFailure(pythonCode);
        if (pythonFailure) return { pass: false, reason: pythonFailure };
    }

    // The compiler, over TypeScript blocks only. It reports a bare generic (TS2314) too, the one finding with a deterministic repair.
    const findings = [...new Set(extracted.typescript.flatMap((block) => analyzeTypeScript(block.code, extracted.strictSyntax, block.lang)))].sort();
    if (findings.length > 0) {
        return { pass: false, reason: `ts_static_contract:${findings.join(",")}` };
    }

    return { pass: true };
}

const CODING_REPAIR_SYSTEM_INSTRUCTION = (): string => served<string>("routing-feature", "coding_quality.repair_system_instruction");

const CODING_REPAIR_GUIDANCE = (): Readonly<Record<string, string>> => served<Readonly<Record<string, string>>>("routing-feature", "coding_quality.repair_guidance");

function repairGuidance(reason: string): string[] {
    const guidance = new Set<string>();
    for (const [code, instruction] of Object.entries(CODING_REPAIR_GUIDANCE())) {
        if (reason.includes(code)) guidance.add(instruction);
    }
    return [...guidance];
}

export function buildCodingRepairPrompt(
    originalPrompt: string,
    draft: string,
    reason: string,
): { prompt: string; system: string } {
    const safeDraft = draft.replace(/<\|/g, "< |");
    const guidance = repairGuidance(reason);
    return {
        system: CODING_REPAIR_SYSTEM_INSTRUCTION(),
        prompt:
            `<original_task>\n${originalPrompt}\n</original_task>\n` +
            `<failed_gate>${reason}</failed_gate>\n` +
            (guidance.length > 0
                ? `<repair_guidance>\n- ${guidance.join("\n- ")}\n</repair_guidance>\n`
                : "") +
            `<draft>\n${safeDraft}\n</draft>`,
    };
}
