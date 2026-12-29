import { spawnSync } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

// Shared with the legacy gate. Compiling catches context errors that ast.parse alone accepts.
export const PYTHON_MODULE_CHECK = "tree=ast.parse(source); compile(tree, '<prism-coding-gate>', 'exec')";

const script = `import ast,sys
source = sys.stdin.buffer.read().decode("utf-8")
try:
    ${PYTHON_MODULE_CHECK}
except SyntaxError as exc:
    print("invalid", exc.lineno or 1, max(1, exc.offset or 1))
else:
    print("valid")`;

interface Limits { inputBytes: number; outputBytes: number; timeoutMs: number }
type Reason = "parser_unavailable" | "parser_error" | "limit" | "timeout";

const unchecked = (reason: Reason) => ({ parser: "python", status: "unchecked", reason } as const);

/** Offline only. The trusted interpreter is chosen by the host, never by the edit. */
export function checkPythonSyntax(source: string, interpreter: string, limits: Limits) {
    const { inputBytes, outputBytes, timeoutMs } = limits;
    if (![inputBytes, outputBytes, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff)
        || Buffer.byteLength(source) > inputBytes) return unchecked("limit");
    if (!isAbsolute(interpreter)) return unchecked("parser_unavailable");
    try {
        const result = spawnSync(interpreter, ["-I", "-S", "-c", script], {
            input: source, encoding: "utf8", env: {}, cwd: dirname(fileURLToPath(import.meta.url)),
            timeout: timeoutMs, maxBuffer: outputBytes, killSignal: "SIGKILL", windowsHide: true,
        });
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "EACCES") return unchecked("parser_unavailable");
        if (code === "ETIMEDOUT") return unchecked("timeout");
        if (code === "ENOBUFS") return unchecked("limit");
        if (result.error || result.status !== 0) return unchecked("parser_error");
        const reply = result.stdout.trim();
        if (reply === "valid") return { parser: "python", status: "valid", reason: "parsed" } as const;
        const match = /^invalid ([1-9][0-9]*) ([1-9][0-9]*)$/.exec(reply);
        if (match && Number.isSafeInteger(+match[1]) && Number.isSafeInteger(+match[2])) {
            return { parser: "python", status: "invalid", reason: "syntax_error", line: +match[1], column: +match[2] } as const;
        }
    } catch {
        return unchecked("parser_error");
    }
    return unchecked("parser_error");
}
