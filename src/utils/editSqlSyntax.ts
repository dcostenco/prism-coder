import { spawnSync } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

// Host-provided parser only. No connection, statement execution, or project imports.
const script = `import sys,json
sys.path.insert(0, sys.argv[1])
try:
    from pglast import parser
except ImportError:
    print("parser_unavailable")
    sys.exit()
raw = sys.stdin.buffer.read()
# Only outer SQL offsets refer to the complete source. Never emit the parser message.
def diagnostic(exc, source):
    message = str(exc).lower()
    if not message.startswith(("syntax error", "unterminated", "mismatched parentheses", "missing expression")):
        return "parser_error"
    if source is not None:
        index = exc.args[1] if len(exc.args) > 1 else None
        if index is None and message == "syntax error at end of input":
            index = len(source)
        if type(index) is int and 0 <= index <= len(source):
            line = source.count("\\n", 0, index) + 1
            column = index - source.rfind("\\n", 0, index)
            return f"syntax_error {line} {column}"
    return "syntax_error"
def validate():
    source = raw.decode("utf-8")
    try:
        stmts = json.loads(parser.parse_sql_json(source))["stmts"]
    except parser.ParseError as exc:
        return diagnostic(exc, source)
    unsupported = False
    for entry in stmts:
        stmt = entry["stmt"]
        if "DoStmt" in stmt:
            options = stmt["DoStmt"]["args"]
            language = "plpgsql"
        elif "CreateFunctionStmt" in stmt:
            options = stmt["CreateFunctionStmt"].get("options", [])
            language = None
        else:
            continue
        langs = [o["DefElem"]["arg"]["String"]["sval"] for o in options if o["DefElem"]["defname"] == "language"]
        if len(langs) == 1:
            language = langs[0]
        if len(langs) > 1 or language != "plpgsql":
            unsupported = True
            continue
        # PostgreSQL statement boundaries are UTF-8 byte offsets, including after comments.
        start = entry.get("stmt_location", 0)
        end = start + entry["stmt_len"] if entry.get("stmt_len") else len(raw)
        bodies = json.loads(parser.parse_plpgsql_json(raw[start:end].decode("utf-8")))
        if len(bodies) != 1 or "action" not in bodies[0]["PLpgSQL_function"]:
            unsupported = True
    return "unsupported" if unsupported else "parsed"
try:
    print(validate())
except parser.ParseError as exc:
    print(diagnostic(exc, None))`;

interface Tools { python: string; library: string }
interface Limits { inputBytes: number; outputBytes: number; timeoutMs: number }
type Failure = "parser_unavailable" | "parser_error" | "limit" | "timeout" | "unsupported";
const unchecked = (reason: Failure) => ({ parser: "pglast", status: "unchecked", reason } as const);
const invalid = { parser: "pglast", status: "invalid", reason: "syntax_error" } as const;

/** Offline syntax only. Both paths must come from trusted host configuration. */
export function checkSqlSyntax(source: string, tools: Tools, limits: Limits) {
    const { inputBytes, outputBytes, timeoutMs } = limits;
    if (![inputBytes, outputBytes, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff)
        || Buffer.byteLength(source) > inputBytes) return unchecked("limit");
    if (source.includes("\0")) return invalid;
    if (!isAbsolute(tools.python) || !isAbsolute(tools.library)) return unchecked("parser_unavailable");
    try {
        const result = spawnSync(tools.python, ["-I", "-B", "-S", "-c", script, tools.library], {
            input: source, encoding: "utf8", env: {}, cwd: dirname(fileURLToPath(import.meta.url)),
            timeout: timeoutMs, maxBuffer: outputBytes, killSignal: "SIGKILL", windowsHide: true,
        });
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "EACCES") return unchecked("parser_unavailable");
        if (code === "ETIMEDOUT") return unchecked("timeout");
        if (code === "ENOBUFS") return unchecked("limit");
        if (result.error || result.status !== 0) return unchecked("parser_error");
        const reply = result.stdout.trim();
        const position = /^syntax_error ([1-9]\d*) ([1-9]\d*)$/.exec(reply);
        if (position && +position[1] <= source.length + 1 && +position[2] <= source.length + 1) {
            return { ...invalid, line: +position[1], column: +position[2] };
        }
        switch (reply) {
            case "parsed": return { parser: "pglast", status: "valid", reason: "parsed" } as const;
            case "syntax_error": return invalid;
            case "parser_unavailable": return unchecked("parser_unavailable");
            case "unsupported": return unchecked("unsupported");
            default: return unchecked("parser_error");
        }
    } catch {
        return unchecked("parser_error");
    }
}
