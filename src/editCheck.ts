import { extname } from "node:path";
import { checkScriptBatch, type ScriptTarget } from "./utils/editScriptBatch.js";
import { checkPythonSyntax } from "./utils/editPythonSyntax.js";
import { checkNativeSyntax } from "./utils/editNativeSyntax.js";
import { checkSqlSyntax } from "./utils/editSqlSyntax.js";
import { isScriptMode, scriptModeForPath } from "./utils/typescriptDiagnostics.js";
import { summarizeEdits } from "./utils/editValidation.js";

const INPUT_LIMIT = 65536;

async function readStdin(): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let oversized = false;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : new Uint8Array(chunk as ArrayBuffer);
    total += buf.byteLength;
    if (total > INPUT_LIMIT) {
      oversized = true;
    } else if (!oversized) {
      chunks.push(buf);
    }
  }
  if (oversized) {
    throw new Error("oversized");
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function fail(): void {
  process.stdout.write(JSON.stringify({ version: 1, status: "unchecked", targets: [] }));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

type Tools = Partial<Record<"python" | "swift" | "bash" | "library", string>>;
const toolOptions = new Map<string, keyof Tools>([
  ["--python", "python"], ["--swift-frontend", "swift"], ["--bash", "bash"], ["--pglast-library", "library"],
]);
function checkMixed(mapped: ScriptTarget[], tools: Tools) {
  const limits = { inputBytes: 65536, outputBytes: 16384, heapMiB: 128, timeoutMs: 10000 };
  const deadline = performance.now() + limits.timeoutMs;
  const scripts = mapped.filter((t) => isScriptMode(t.mode));
  const batch = scripts.length ? checkScriptBatch(scripts, limits).targets : [];
  const checks = mapped.map((t) => {
    if (t.mode === "sql") {
      if (tools.library === undefined) {
        return { id: t.id, status: "unchecked" as const, reason: "unsupported" };
      }
      const timeoutMs = Math.floor(deadline - performance.now());
      if (timeoutMs <= 0) {
        return { id: t.id, status: "unchecked" as const, reason: "timeout", parser: "pglast" };
      }
      return { id: t.id, ...checkSqlSyntax(t.code, { python: tools.python ?? "", library: tools.library }, { ...limits, timeoutMs }) };
    }
    if (t.mode === "py") {
      const timeoutMs = Math.floor(deadline - performance.now());
      if (timeoutMs <= 0) return { id: t.id, parser: "python", status: "unchecked" as const, reason: "timeout" };
      return { id: t.id, ...checkPythonSyntax(t.code, tools.python ?? "", { ...limits, timeoutMs }) };
    }
    if (t.mode === "swift" || t.mode === "bash") {
      const parser = tools[t.mode];
      if (parser === undefined) return { id: t.id, status: "unchecked" as const, reason: "unsupported" };
      const timeoutMs = Math.floor(deadline - performance.now());
      if (timeoutMs <= 0) return { id: t.id, parser: t.mode, status: "unchecked" as const, reason: "timeout" };
      return { id: t.id, ...checkNativeSyntax(t.mode, t.code, parser, { ...limits, timeoutMs }) };
    }
    if (!isScriptMode(t.mode)) return { id: t.id, status: "unchecked" as const, reason: "unsupported" };
    return batch[scripts.indexOf(t)];
  });
  return { ...summarizeEdits(checks), targets: checks };
}

async function main(): Promise<void> {
  try {
    const bytes = await readStdin();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error("bad");
    if (parsed.version !== 1) throw new Error("bad");
    const targets = parsed.targets;
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > 64) throw new Error("bad");
    const seen = new Set<number>();
    const mapped: ScriptTarget[] = [];
    for (const t of targets) {
      if (!isRecord(t)) throw new Error("bad");
      const id = t.id;
      const path = t.path;
      const code = t.text;
      const dialect = t.dialect;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) throw new Error("bad");
      if (seen.has(id)) throw new Error("bad");
      seen.add(id);
      if (typeof path !== "string" || path.length === 0) throw new Error("bad");
      if (typeof code !== "string") throw new Error("bad");
      if (dialect !== undefined && typeof dialect !== "string") throw new Error("bad");
      const extMode = extname(path).slice(1).toLowerCase();
      const mode = dialect !== undefined && dialect.toLowerCase() !== extMode ? "" : scriptModeForPath(path, extMode);
      mapped.push({ id, mode, code });
    }
    // Interpreter selection belongs to the caller, never to the source packet.
    const args = process.argv.slice(2);
    const tools: Tools = {};
    for (let i = 0; i < args.length; i += 2) {
      const flag = args[i];
      const key = toolOptions.get(flag);
      if (!key || !args[i + 1] || tools[key] !== undefined) return fail();
      tools[key] = args[i + 1];
    }
    const result = checkMixed(mapped, tools);
    process.stdout.write(JSON.stringify(result));
  } catch {
    fail();
  }
}

await main();
