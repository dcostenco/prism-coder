import { promises as fs, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { execFile, spawn } from "node:child_process";
import type { ActionPayload, PipelineSpec } from "./schema.js";
import { keepTail } from "./outputTail.js";

const MAX_OUTPUT = 16_000;
// What a RUN_TEST result carries. A failure has to fit whole into the pipeline's
// `error` field with the harness checks after it (CHECKS_LIMIT in runner.ts), so
// that neither stream's end is cut again later.
const PASSED_OUTPUT = 12_000;
const FAILED_OUTPUT = 3_200;
const PIPE_CLOSE_GRACE_MS = 1_000;
const MAX_FILE = 512_000;
const COMMAND_LIVENESS_POLL_MS = 100;
const COMMAND_STATUS_POLL_MS = 1_000;
const COMMAND_LIVENESS_TIMEOUT_MS = 5_000;
const COMMAND_STOPPED = "Pipeline stopped during command execution";
const COMMAND_LIVENESS_UNAVAILABLE = "Pipeline command liveness check timed out";
const COMMAND_TIMED_OUT = "Pipeline command timed out";
const WRITE_STAGE_PREFIX = '.prism-write-';
const WRITE_STAGE_FILE = 'content';

async function assertCommandLive(stillRunning: () => Promise<boolean>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const live = await Promise.race([
      stillRunning(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(COMMAND_LIVENESS_UNAVAILABLE)), COMMAND_LIVENESS_TIMEOUT_MS);
      }),
    ]);
    if (!live) throw new Error(COMMAND_STOPPED);
  } finally { if (timer) clearTimeout(timer); }
}

/** Execute only while the caller retains authority; reap inherited descendants too. */
async function runGuardedCommand(file: string, args: string[], cwd: string | undefined, timeout: number, stillRunning: () => Promise<boolean>, stillOwned = stillRunning): Promise<{ stdout: string; stderr: string }> {
  await assertCommandLive(stillRunning);
  return new Promise((resolveCommand, rejectCommand) => {
    let finished = false;
    let checking = false;
    let checkingStatus = false;
    let stopReason: Error | undefined;
    let cleanup: Promise<void> | undefined;
    let stdout = '';
    let stderr = '';
    const child = spawn(file, args, {
      cwd, shell: false, detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH },
    });
    child.once('error', error => { stopReason ??= error; });
    child.once('close', (code, signal) => {
      finished = true;
      clearInterval(monitor);
      clearInterval(statusMonitor);
      clearTimeout(deadline);
      void (async () => {
        await terminateTree();
        if (stopReason) throw Object.assign(stopReason, { stdout, stderr });
        if (code !== 0) throw Object.assign(new Error(`Command exited with ${signal || code}`), { stdout, stderr });
        await assertCommandLive(stillRunning);
        resolveCommand({ stdout, stderr });
      })().catch(rejectCommand);
    });
    function terminateTree(): Promise<void> {
      if (cleanup) return cleanup;
      const pid = child.pid;
      cleanup = !pid ? Promise.resolve() : new Promise<void>((resolveCleanup, rejectCleanup) => {
        if (process.platform === 'win32') {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, timeout: COMMAND_LIVENESS_TIMEOUT_MS }, error => {
            if (error && child.exitCode === null && child.signalCode === null) rejectCleanup(error);
            else resolveCleanup();
          });
        } else {
          try { process.kill(-pid, 'SIGKILL'); resolveCleanup(); }
          catch (error: any) { if (error.code === 'ESRCH') resolveCleanup(); else rejectCleanup(error); }
        }
      });
      return cleanup;
    }
    function stop(error: Error) {
      stopReason ??= error;
      void terminateTree().catch(cleanupError => { stopReason = new Error(`${error.message}; process cleanup failed: ${String(cleanupError)}`); });
      closePipesSoon();
    }
    // A process that left the group can hold the pipes open. Once the command
    // has failed, stop reading instead of waiting for that process.
    function closePipesSoon() {
      setTimeout(() => { child.stdout!.destroy(); child.stderr!.destroy(); }, PIPE_CLOSE_GRACE_MS).unref();
    }
    // Only the end of each stream is held, however much the command prints.
    const collect = (chunk: string, stream: 'stdout' | 'stderr') => {
      if (stream === 'stdout') stdout = keepTail(stdout + chunk, MAX_OUTPUT); else stderr = keepTail(stderr + chunk, MAX_OUTPUT);
    };
    child.stdout!.setEncoding('utf8').on('data', chunk => collect(chunk, 'stdout'));
    child.stderr!.setEncoding('utf8').on('data', chunk => collect(chunk, 'stderr'));
    // Reap inherited descendants on parent exit as well as on cancellation.
    // Their output pipes must close before this command can settle.
    child.once('exit', code => {
      void terminateTree().catch(error => { stopReason ??= error; });
      if (code !== 0) closePipesSoon();
    });
    const deadline = setTimeout(() => stop(new Error(COMMAND_TIMED_OUT)), timeout);
    const monitor = setInterval(() => {
      if (finished || checking) return;
      checking = true;
      void assertCommandLive(stillOwned).catch(error => {
        if (finished) return;
        stop(error instanceof Error ? error : new Error(String(error)));
      }).finally(() => { checking = false; });
    }, COMMAND_LIVENESS_POLL_MS);
    // Local leases can be checked frequently without turning a repository
    // command into hundreds of authenticated Portal reads per minute.
    const statusMonitor = setInterval(() => {
      if (finished || checkingStatus || stillOwned === stillRunning) return;
      checkingStatus = true;
      void assertCommandLive(stillRunning).catch(error => {
        if (!finished) stop(error instanceof Error ? error : new Error(String(error)));
      }).finally(() => { checkingStatus = false; });
    }, COMMAND_STATUS_POLL_MS);
    monitor.unref();
    statusMonitor.unref();
  });
}

/** The end of both streams within `budget`; a short one leaves its share to the other. */
function testOutput(stdout: string, stderr: string, budget: number): string {
  const errors = keepTail(stderr, Math.max(budget / 2, budget - stdout.length));
  const output = keepTail(stdout, budget - errors.length);
  return [errors && `--- stderr ---\n${errors}`, output && `--- stdout ---\n${output}`].filter(Boolean).join('\n');
}

function contained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + "/") && !rel.startsWith(".." + "\\") && !isAbsolute(rel));
}

async function safePath(spec: PipelineSpec, targetPath: string, write: boolean): Promise<string> {
  if (!spec.workingDirectory || !targetPath || isAbsolute(targetPath)) throw new Error("Action path must be relative to workingDirectory");
  const root = await fs.realpath(spec.workingDirectory);
  const candidate = resolve(root, targetPath);
  const parent = await fs.realpath(dirname(candidate));
  const target = resolve(parent, candidate.slice(candidate.lastIndexOf("/") + 1));
  if (!contained(root, target)) throw new Error("Action path escapes workingDirectory");
  try { const final = await fs.realpath(target); if (!contained(root, final)) throw new Error("Action path escapes workingDirectory"); } catch (error: any) { if (error.code !== "ENOENT") throw error; }
  if (write && (!spec.allowedWritePaths || !spec.allowedWritePaths.some(p => resolve(root, p) === target))) {
    throw new Error("Action path is outside allowedWritePaths");
  }
  return target;
}

async function commandArgs(command: string, spec: PipelineSpec): Promise<{ file: string; args: string[] }> {
  const parts = command.trim().split(/\s+/);
  if (parts.length < 2 || parts.some(part => /[;&|`$<>]/.test(part))) throw new Error("RUN_TEST command is not allowed");
  const checkPath = async (value: string) => {
    if (!value || value.startsWith('-') || isAbsolute(value) || value.split(/[\\/]/).includes('..')) throw new Error("RUN_TEST path must stay within workingDirectory");
    await safePath(spec, value, false);
  };
  if (parts[0] === "node" && parts[1] === "--test" && parts.length > 2) {
    for (const value of parts.slice(2)) await checkPath(value);
    return { file: "node", args: parts.slice(1) };
  }
  if (parts.length === 2 && parts[0] === "npm" && parts[1] === "test") return { file: "npm", args: parts.slice(1) };
  if (parts[0] === "pytest") {
    for (const value of parts.slice(1)) await checkPath(value.split('::')[0]);
    return { file: "pytest", args: parts.slice(1) };
  }
  if (parts[0] === "go" && parts[1] === "test" && parts.length > 2) {
    for (const value of parts.slice(2)) {
      if (!value.startsWith('./')) throw new Error("RUN_TEST Go packages must be workspace relative");
      await checkPath(value.endsWith('/...') ? value.slice(0, -4) || '.' : value);
    }
    return { file: "go", args: parts.slice(1) };
  }
  if (parts[0] === "cargo" && parts[1] === "test" && parts.slice(2).every(value => /^[A-Za-z0-9_]+$/.test(value))) return { file: "cargo", args: parts.slice(1) };
  throw new Error("RUN_TEST must use node --test, npm test, pytest, go test, or cargo test");
}

/** The text of `target` before and after the patch. git works on a copy that has a temporary folder to itself, so a patch
 *  can reach no other file whatever it says, and only the result goes back. */
async function patchedContent({ patch, targetPath }: ActionPayload, target: string, stillRunning: () => Promise<boolean>, stillOwned: () => Promise<boolean>): Promise<{ before: Buffer; after: Buffer }> {
  const singleFile = new Error("PATCH_FILE must be a single-file content patch");
  const paths = patch!.match(/^diff --git a\/([^\n]+) b\/([^\n]+)\n(?:index [^\n]+\n)?--- a\/([^\n]+)\n\+\+\+ b\/([^\n]+)\n@@ -/)?.slice(1);
  if (!paths || paths.some(path => path !== targetPath)) throw singleFile;
  const before = await fs.readFile(target);
  const stage = await fs.mkdtemp(resolve(tmpdir(), "prism-patch-"));
  try {
    const patchFile = resolve(stage, "change.diff");
    const folder = resolve(stage, "work");
    const copy = resolve(folder, targetPath);
    if (!contained(folder, copy)) throw singleFile;
    await fs.mkdir(dirname(copy), { recursive: true });
    await fs.writeFile(copy, before);
    // Models often leave out the final newline, which git requires.
    await fs.writeFile(patchFile, patch!.endsWith("\n") ? patch! : `${patch}\n`);
    // git sees only the system's settings here, not the project's, so the file itself decides its line endings.
    const text = before.toString("latin1");
    const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
    // In a repository git would read the patch's paths from the repository's top.
    const apply = (...args: string[]) => runGuardedCommand("git", ["-c", `core.autocrlf=${crlf}`, "--git-dir=/dev/null", "apply", "--whitespace=nowarn", ...args, patchFile], folder, 30_000, stillRunning, stillOwned).catch(error => {
      // The evaluator reads this and tells the next attempt what to correct.
      const reason = keepTail(String(error?.stderr ?? "").replaceAll(patchFile, "patch").trim(), 1_000);
      throw reason ? new Error(`PATCH_FILE failed: ${error.message}\n${reason}`) : error;
    });
    // One line for each file the patch names: a second section needs no "diff --git" line.
    if ((await apply("--numstat")).stdout.trim().split("\n").length !== 1) throw singleFile;
    await apply();
    const after = await fs.readFile(copy);
    if (after.equals(before)) throw new Error("PATCH_FILE changed nothing");
    return { before, after };
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

export async function executeActions(actions: ActionPayload[], spec: PipelineSpec, stillRunning: () => Promise<boolean>, stillOwned = stillRunning): Promise<string[]> {
  for (const action of actions) {
    if (!action || !["READ_FILE", "WRITE_FILE", "PATCH_FILE", "RUN_TEST"].includes(action.type) || !action.targetPath) throw new Error("Invalid action payload");
    if (action.type === "WRITE_FILE" && typeof action.content !== "string") throw new Error("WRITE_FILE content is required");
    if (action.type === "PATCH_FILE" && typeof action.patch !== "string") throw new Error("PATCH_FILE patch is required");
    if (action.type === "RUN_TEST" && typeof action.command !== "string") throw new Error("RUN_TEST command is required");
  }
  for (const action of actions) {
    await safePath(spec, action.targetPath, action.type === "WRITE_FILE" || action.type === "PATCH_FILE");
    if (action.type === "RUN_TEST") {
      if (!spec.testCommand || action.command !== spec.testCommand) throw new Error("RUN_TEST must exactly match spec.testCommand");
      await commandArgs(action.command!, spec);
    }
  }
  const results: string[] = [];
  for (const action of actions) {
    if (!(await stillRunning())) throw new Error("Pipeline stopped before action execution");
    const write = action.type === "WRITE_FILE" || action.type === "PATCH_FILE";
    const target = await safePath(spec, action.targetPath, write);
    if (action.type === "READ_FILE") {
      const content = await fs.readFile(target, "utf8");
      results.push(`READ_FILE ${action.targetPath}: ${content.slice(0, MAX_OUTPUT)}`);
    } else if (write) {
      const patched = action.type === "PATCH_FILE" ? await patchedContent(action, target, stillRunning, stillOwned) : undefined;
      const content = patched ? patched.after : action.content;
      if (content === undefined || (action.type === "WRITE_FILE" && content.length > MAX_FILE)) throw new Error("WRITE_FILE content is invalid or too large");
      if (!(await stillRunning())) throw new Error("Pipeline stopped before file mutation");
      const flags = (patched ? fsConstants.O_RDWR : fsConstants.O_WRONLY) | fsConstants.O_NOFOLLOW;
      let handle;
      try { handle = await fs.open(target, flags); }
      catch (error: any) {
        if (error.code !== 'ENOENT' || patched) throw error;
        if (!(await stillRunning())) throw new Error("Pipeline stopped before file mutation");
        // Stage on the same filesystem, then publish a complete inode without
        // replacing an existing pathname. Cancellation never unlinks target.
        const stageDir = await fs.mkdtemp(resolve(dirname(target), WRITE_STAGE_PREFIX));
        const staged = resolve(stageDir, WRITE_STAGE_FILE);
        try {
          const stagedHandle = await fs.open(staged, flags | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
          try {
            if (!(await stillRunning())) throw new Error("Pipeline stopped before file mutation");
            await stagedHandle.writeFile(content, "utf8");
            if (!(await stillRunning())) throw new Error("Pipeline stopped before file mutation");
            await fs.link(staged, target);
          } finally { await stagedHandle.close(); }
        } finally {
          await fs.unlink(staged).catch((cleanupError: any) => { if (cleanupError.code !== 'ENOENT') throw cleanupError; });
          await fs.rmdir(stageDir);
        }
        results.push(`${action.type} ${action.targetPath}: ok`);
        continue;
      }
      try {
        if (!(await stillRunning())) throw new Error("Pipeline stopped before file mutation");
        // The whole file is written, so an edit saved since the patch read it would be lost.
        if (patched) {
          // An editor may save by putting a new file under the name, so the name must still lead to the open file.
          const named = await fs.stat(target, { bigint: true }).catch((error: any) => { if (error.code !== 'ENOENT') throw error; });
          const opened = await handle.stat({ bigint: true });
          // Asked by name, Windows can answer another drive number than for the open file.
          const sameFile = named?.ino === opened.ino && (process.platform === 'win32' || named.dev === opened.dev);
          // The text comes last, right before the write: one byte more than expected shows an added line, and reading at
          // a position lets the write still start at 0.
          const now = Buffer.alloc(patched.before.length + 1);
          const { bytesRead } = await handle.read(now, 0, now.length, 0);
          if (!sameFile || !patched.before.equals(now.subarray(0, bytesRead))) throw new Error("PATCH_FILE target changed while the patch was prepared");
        }
        await handle.truncate(0);
        await handle.writeFile(content, "utf8");
      }
      finally { await handle.close(); }
      results.push(`${action.type} ${action.targetPath}: ok`);
    } else if (action.type === "RUN_TEST") {
      if (!spec.testCommand || action.command !== spec.testCommand) throw new Error("RUN_TEST must exactly match spec.testCommand");
      const parsed = await commandArgs(action.command, spec);
      try {
        const out = await runGuardedCommand(parsed.file, parsed.args, spec.workingDirectory, 120_000, stillRunning, stillOwned);
        if (!(await stillRunning())) throw new Error("Pipeline stopped during test execution");
        results.push(`RUN_TEST ${action.command}: passed\n${testOutput(out.stdout, out.stderr, PASSED_OUTPUT)}`);
      } catch (error: any) {
        throw new Error(`RUN_TEST failed: ${String(error?.message ?? error)}\n${testOutput(error?.stdout ?? '', error?.stderr ?? '', FAILED_OUTPUT)}`);
      }
    }
  }
  return results;
}

export async function readContextFiles(spec: PipelineSpec): Promise<string> {
  if (!spec.contextFiles?.length) return "";
  if (spec.contextFiles.length > 20) throw new Error("contextFiles exceeds limit");
  const chunks: string[] = [];
  for (const file of spec.contextFiles) {
    const target = await safePath(spec, file, false);
    const content = await fs.readFile(target, "utf8");
    chunks.push(`=== ${file} ===\n${content.slice(0, 20_000)}`);
  }
  return chunks.join("\n");
}
