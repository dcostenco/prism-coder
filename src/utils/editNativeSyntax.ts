import child from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

type Parser = "swift" | "bash";
type Failure = "parser_unavailable" | "parser_error" | "limit" | "timeout" | "unsupported";
interface Limits { inputBytes: number; outputBytes: number; timeoutMs: number }

/** Only for the offline CLI. The host selects a trusted swift-frontend or Bash executable. */
export function checkNativeSyntax(parser: Parser, source: string, executable: string, limits: Limits) {
    const unchecked = (reason: Failure) => ({ parser, status: "unchecked", reason } as const);
    const invalid = { parser, status: "invalid", reason: "syntax_error" } as const;
    const { inputBytes, outputBytes, timeoutMs } = limits;
    if (![inputBytes, outputBytes, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff)
        || Buffer.byteLength(source) > inputBytes) return unchecked("limit");
    if (!isAbsolute(executable)) return unchecked("parser_unavailable");
    if (source.includes("\0")) return unchecked("unsupported");
    const deadline = performance.now() + timeoutMs;
    const args = parser === "swift" ? ["-parse", "-"] : ["--noprofile", "--norc", "-n", "-s"];
    function run(input: string) {
        const timeout = Math.ceil(deadline - performance.now());
        if (timeout <= 0) return unchecked("timeout");
        const result = child.spawnSync(executable, args, {
            input, encoding: "utf8", env: { LC_ALL: "C" }, cwd: dirname(fileURLToPath(import.meta.url)),
            timeout, maxBuffer: outputBytes, killSignal: "SIGKILL", windowsHide: true,
        });
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "EACCES") return unchecked("parser_unavailable");
        if (code === "ETIMEDOUT") return unchecked("timeout");
        if (code === "ENOBUFS") return unchecked("limit");
        if (result.error || result.status === null) return unchecked("parser_error");
        return { exit: result.status, diagnostic: result.stderr };
    }
    try {
        const result = run(source);
        if ("reason" in result) return result;
        const { exit, diagnostic } = result;
        if (parser === "swift") {
            const error = /^<stdin>:(\d+):(\d+): error:/m.exec(diagnostic);
            if (exit === 1 && error) return { ...invalid, line: +error[1], column: +error[2] };
            if (exit !== 0 || error) return unchecked("parser_error");
        } else {
            const error = /: line (\d+): (?:syntax error|unexpected EOF)/.exec(diagnostic);
            if (exit === 2 && error) return { ...invalid, line: +error[1] };
            if (exit !== 0) return unchecked("parser_error");
            // Bash 3.2 silently accepts an unterminated heredoc. A real closing delimiter
            // must leave the next line visible to the parser, even with several heredocs.
            if (source.replaceAll("\\\n", "").includes("<<")) {
                const prefix = source.endsWith("\n") ? source : source + "\n";
                const probe = run(prefix + ")\n");
                if ("reason" in probe) return probe;
                if (probe.exit === 0) return invalid;
                const line = prefix.split("\n").length;
                if (probe.exit !== 2 || !probe.diagnostic.includes(`: line ${line}: syntax error`)) {
                    return unchecked("parser_error");
                }
            }
        }
        return { parser, status: "valid", reason: "parsed" } as const;
    } catch {
        return unchecked("parser_error");
    }
}
