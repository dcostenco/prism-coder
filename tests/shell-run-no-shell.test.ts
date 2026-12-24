/**
 * shell_run must not go through a shell.
 *
 * CodeQL js/command-line-injection (CRITICAL, open on the PUBLIC repo):
 * scripts/prism-agent.mjs called execSync(trimmed) — a shell invocation on a
 * model-supplied string. The allowlist, newline reject and metacharacter block
 * make exploitation hard, but they are filters in front of a shell; the class
 * only disappears when the shell does.
 *
 * Driven through a SUBPROCESS, not import(): importing these .mjs scripts
 * under vitest fails on Windows. tests/publish-clean-guard.test.ts records the
 * same lesson — this suite reintroduced the failure by importing directly.
 */
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const SCRIPT = resolve(ROOT, "scripts/prism-agent.mjs");
const SRC = readFileSync(SCRIPT, "utf8");

/** Call shellRunTool inside a child process (Windows-safe). */
function shellRun(command: string, cwd = ROOT): string {
  const r = spawnSync(
    process.execPath,
    ["-e",
     `import(${JSON.stringify(pathToFileURL(SCRIPT).href)})` +
     `.then(m => process.stdout.write(String(m.shellRunTool(process.argv[1]))))`,
     command],
    { encoding: "utf8", cwd },
  );
  return (r.stdout || "") + (r.stderr || "");
}

describe("shell_run", () => {
  it("does not invoke a shell", () => {
    expect(SRC).toMatch(/execFileSync\(/);
    expect(SRC).not.toMatch(/execSync\(trimmed/);
  });

  it("keeps the allowlist and metacharacter filters as defence in depth", () => {
    expect(SRC).toMatch(/SHELL_ALLOWLIST/);
    expect(SRC).toMatch(/newlines and null bytes not allowed/);
    expect(SRC).toMatch(/shell metacharacters not allowed/);
  });

  it("refuses commands outside the allowlist", () => {
    expect(shellRun("curl http://evil.example")).toMatch(/not in allowlist/);
  });

  it("refuses metacharacters and newlines", () => {
    expect(shellRun("git status; rm -rf /")).toMatch(/allowlist|metacharacters/);
    expect(shellRun("git status\nrm -rf /")).toMatch(/newlines/);
  });

  it("still runs an allowlisted command", () => {
    const out = shellRun("git status");
    expect(out).not.toMatch(/not in allowlist|metacharacters|newlines/);
    expect(out.length).toBeGreaterThan(0);
  });
});

describe("the executable is never model-derived", () => {
  it("names its program at every call that starts one", () => {
    const starts = SRC.split("\n").map((line) => line.trim())
      .filter((line) => /child_process|execFileSync|\bshell\s*:/.test(line) && !/^(?:\/\/|\/?\*)/.test(line));
    expect(starts).toEqual(['import { execFileSync } from "node:child_process";',
      ...["npm", "npx", "pytest", "cargo", "git"].map((name) => `${name}: (words, options) => execFileSync("${name}", words, options),`)]);
  });

  it("refuses an executable outside the table even if the allowlist regex passed", () => {
    expect(shellRun("curl --version")).toMatch(/not in allowlist|not permitted/);
  });
});

describe("arguments that reach further than a read-only check", () => {
  let base: string;
  let repo: string;
  let note: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "shell-run-arguments-"));
    repo = join(base, "repo");
    note = join(base, "note.txt");
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", "a.txt");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first");
    git("branch", "kept");
    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(note, "keep me");
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it.each([
    "git diff --output=NOTE", "git diff --output NOTE", "git diff --outpu=NOTE", "git log -p --output=NOTE",
    "git show --output=../note.txt", "git diff --no-index a.txt NOTE", "git diff a.txt NOTE", "git diff a.txt ../note.txt",
    "git branch -m kept renamed", "git branch made", "git branch --list made",
  ])("refuses %s and changes nothing", (command) => {
    const answer = shellRun(command.replace("NOTE", note), repo);
    expect({ note: readFileSync(note, "utf8"), branches: git("branch", "--format=%(refname:short)").trim().split("\n") })
      .toEqual({ note: "keep me", branches: ["kept", "main"] });
    expect(answer).toMatch(/argument not allowed/);
  });

  // Never run without the filter: these would start a package or a test program.
  it.each([
    "npx vitest run --config=other.ts", "npx vitest run --root ..", "npx vitest --outputFile=x.json",
    "npx jest --config other.js", "npx jest --globalSetup=./x.js", "npx jest ../elsewhere",
    "pytest -p plugin", "pytest -c other.ini", "pytest --junitxml=x.xml", "pytest --basetemp=src", "pytest /tmp",
    "pytest @args.txt",
  ])("refuses %s before anything starts", (command) => {
    expect(shellRun(command, repo)).toMatch(/argument not allowed/);
  });

  it.each([
    ["git status --short", "M a.txt"],
    ["git diff --stat HEAD -- a.txt", "1 file changed"],
    ["git log --oneline -n 3 main..HEAD", "(no output)"],
    ["git log --format=%s -1", "first"],
    ["git show HEAD:a.txt", "one"],
    ["git branch --show-current", "main"],
    ["git branch -a", "kept"],
  ])("still answers %s", (command, answer) => {
    expect(shellRun(command, repo)).toContain(answer);
  });
});
