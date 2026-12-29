import child from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { summarizeEdits, type TargetCheck } from "./editValidation.js";

export interface ScriptTarget { id: number; mode: string; code: string }
interface Limits { inputBytes: number; outputBytes: number; timeoutMs: number; heapMiB: number }
interface Diagnostic extends TargetCheck { parser: "typescript"; line?: number; column?: number }

const worker = fileURLToPath(new URL("../../dist/utils/editScriptWorker.js", import.meta.url));

/** Synchronous only for the offline CLI. One child and one deadline for all script targets. */
export function checkScriptBatch(targets: readonly ScriptTarget[], limits: Limits) {
    const unchecked = (reason: string) => summarizeEdits(targets.map(({ id }) => ({
        id, status: "unchecked", reason,
    })));
    const failure = unchecked("parser_error"); // Also validates the IDs before starting a process.
    if (!targets.length) return failure;
    const { inputBytes, outputBytes, timeoutMs, heapMiB } = limits;
    if (![inputBytes, outputBytes, timeoutMs, heapMiB].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff)) {
        return unchecked("limit");
    }
    let bytes = 0;
    for (const { mode, code } of targets) {
        bytes += Buffer.byteLength(mode) + Buffer.byteLength(code);
        if (bytes > inputBytes) return unchecked("limit");
    }
    const input = JSON.stringify({ inputBytes, targets: targets.map(({ id, mode, code }) => ({ id, mode, code })) });
    if (Buffer.byteLength(input) > inputBytes) return unchecked("limit");
    try {
        const result = child.spawnSync(process.execPath, [`--max-old-space-size=${heapMiB}`, worker], {
            input, encoding: "utf8", env: {}, cwd: dirname(worker), windowsHide: true,
            timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: outputBytes,
        });
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ETIMEDOUT") return unchecked("timeout");
        if (code === "ENOBUFS") return unchecked("limit");
        if (result.error || result.status !== 0) return failure;
        const reply = JSON.parse(result.stdout);
        if (reply?.version !== 1 || !Array.isArray(reply.targets) || reply.targets.length !== targets.length) return failure;
        const checks: Diagnostic[] = [];
        for (const [index, item] of reply.targets.entries()) {
            const { id, parser, status, reason, line, column } = item;
            if (id !== targets[index].id || parser !== "typescript") return failure;
            const check: Diagnostic = { id, parser, status, reason };
            if (status === "invalid") {
                if (![line, column].every(n => Number.isSafeInteger(n) && n > 0)) return failure;
                Object.assign(check, { line, column });
            }
            checks.push(check);
        }
        return { ...summarizeEdits(checks), targets: checks };
    } catch {
        return failure;
    }
}
