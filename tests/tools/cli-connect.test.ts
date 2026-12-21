/**
 * prism connect — host registration contract
 *
 * These tests use an isolated home directory because this command edits
 * user-owned MCP configuration. A regression must never overwrite an existing
 * registration or leak a dry run into a real config file.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configureClaudeAgentPolicy,
  configureClaudeNativeStartup,
  configureCodexAgentPolicy,
  configureCodexNativeStartup,
  configureGeminiAgentPolicy,
  configureGeminiNativeStartup,
  connectHosts,
  connectResultLine,
  migrateLegacyClaudeProjectMcp,
  migrateLegacyClaudeHooks,
  migrateLegacyClaudeInstructions,
  migrateLegacyClaudeManagedStartup,
  normalizeHostName,
  resolveInstalledServerPath,
  writeInstallationReceipt,
  type ConnectHostName,
} from "../../src/connect.js";
import {
  computeSkillManifestGeneration,
  type SkillManifest,
} from "../../src/skillManifestSync.js";
import { CONTEXT_RECOVERY_POLICY_TEXT } from "../../src/contextRecoveryPolicy.js";
import { PROMPT_ROUTE_HOOK_VERSION } from "../../src/promptRouteHostHook.js";
import { FREE_NATIVE_SKILL_NAMES } from "../../src/tools/skillRouting.js";

const tempHomes: string[] = [];

function expectVerbatimStartupContract(instructions: string): void {
  const normalized = instructions.replace(/\s+/g, " ");
  expect(normalized).toContain(
    "Print the complete tool result verbatim as the entire first-turn startup display, before any optional answer.",
  );
  expect(normalized).toContain(
    "Do not summarize, paraphrase, rename headings, reformat, or omit any returned section.",
  );
  expect(normalized).toContain(
    "For a greeting-only prompt, stop after the verbatim startup display.",
  );
  // Every host template must (a) pass the first message so turn-one keyword
  // routing fires, and (b) disclose that matching is local. Asserted here
  // rather than per-host so a new template cannot ship without both.
  expect(normalized).toMatch(/prompt-keyword skill routing fires? on turn one/);
  expect(normalized).toContain("on-device");
  expect(normalized).toContain("never transmitted");
  // The zero-argument contract is what made routing dead on turn one.
  expect(normalized).not.toMatch(/exactly once with an empty object/);
}

// The save gate answers a refused write with a remedy: call session_load_context
// for that project with the same conversation_id, then retry. A host block that
// forbids that call leaves an agent with no way to follow the refusal — a
// long-running Codex thread obeyed "Do not call `session_load_context`" and
// stopped saving. The startup call stays exactly-once; recovery is a separate,
// named section. Asserted for every host template for the same reason as above:
// a new template cannot ship without it.
function expectContextRecoveryContract(instructions: string): void {
  const normalized = instructions.replace(/\s+/g, " ");
  // No unconditional ban on the recovery tool, in any host's spelling.
  expect(normalized).not.toMatch(/Do not call `?(?:mcp__prism-mcp__)?session_load_context`?(?!`? in place)/i);
  // The surviving rule is scoped to what it was written for: not replacing the startup call.
  expect(normalized).toContain("do not use `session_load_context` in place of it");
  // One recovery section, spliced verbatim from the shared policy, between startup and local-first.
  expect(normalized).toContain(CONTEXT_RECOVERY_POLICY_TEXT);
  expect(normalized.match(/## Prism context recovery/g)).toHaveLength(1);
  const startup = normalized.indexOf("## Prism session startup");
  const recovery = normalized.indexOf("## Prism context recovery");
  const localFirst = normalized.indexOf("## Prism local-first orchestration");
  expect(startup).toBeGreaterThanOrEqual(0);
  expect(recovery).toBeGreaterThan(startup);
  expect(localFirst).toBeGreaterThan(recovery);
  // ...and the semantics, so rewording the policy cannot quietly drop them.
  const section = normalized.slice(recovery, localFirst);
  expect(section).toContain("with `context_not_loaded`");
  expect(section).toContain("Call `session_load_context` with the same `project` and the same `conversation_id` as the refused save");
  expect(section).toContain("then retry the save once");
  expect(section).toContain("not a second startup");
  expect(section).toContain("Do not repeat `session_bootstrap`");
}

function expectLocalFirstPolicy(instructions: string): void {
  expect(instructions).toContain("## Prism local-first orchestration");
  expect(instructions).toContain("use Prism's local worker before any host-native or background subagent");
  expect(instructions).toContain("Never create host-native or background subagents for routine work");
  expect(instructions).toContain("A host-native subagent is a last resort: at most one, no nesting");
}

function expectEvidenceWorkflowPolicy(instructions: string): void {
  expect(instructions).toContain("## Prism evidence workflow");
  expect(instructions).toContain("one trustworthy correlated reproduction is enough");
  expect(instructions).toContain("Inspect every artifact used to support the claim");
  expect(instructions).toContain("active agent must open it and compare its visible state");
  expect(instructions).toContain("do not ask the user to verify it");
  expect(instructions).toContain("screenshot is an observation, not absolute truth");
}

function expectPosixMode(path: string, mode: number): void {
  // Windows exposes synthesized mode bits; the content and atomic-write
  // assertions still run there, while Unix retains the exact mode contract.
  if (process.platform !== "win32") {
    expect(statSync(path).mode & 0o777).toBe(mode);
  }
}

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "prism-connect-"));
  tempHomes.push(home);
  return home;
}

function configPath(home: string, host: ConnectHostName): string {
  switch (host) {
    case "claude-code":
      return join(home, ".claude.json");
    case "claude-desktop":
      return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    case "cursor":
      return join(home, ".cursor", "mcp.json");
    case "gemini":
      return join(home, ".gemini", "settings.json");
    case "codex":
      return join(home, ".codex", "config.toml");
  }
}

function readConfig(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readTomlConfig(path: string): Record<string, any> {
  return parseToml(readFileSync(path, "utf8")) as Record<string, any>;
}

function freeManifest(): SkillManifest {
  const skills = FREE_NATIVE_SKILL_NAMES.map((name, priority) => {
    const content = `---\nname: ${name}\n---\n# ${name}\n`;
    const digest = createHash("sha256").update(content).digest("hex");
    return {
      name,
      content,
      digest,
      version: 1,
      source: "filesystem" as const,
      metadata: { protected: true, priority, categories: ["universal" as const] },
      files: { "SKILL.md": { content, digest, encoding: "utf8" as const } },
    };
  });
  const manifest: SkillManifest = {
    schema_version: 1,
    generation_algorithm: "sha256-json-v1",
    complete: true,
    generation: "",
    tier: "free",
    routing_version: 42,
    skills,
  };
  manifest.generation = computeSkillManifestGeneration(manifest);
  return manifest;
}

function legacyClaudeInstructions(tail = "KEEP USER INSTRUCTIONS\n"): string {
  return [
    "# CLAUDE.md - Core Operational Protocols",
    "",
    "## STEP 1: Auto-Load Prism Memory (MUST BE YOUR FIRST ACTION — NO EXCEPTIONS)",
    "",
    'mcp__prism-mcp__session_load_context(project="prism-mcp")',
    "",
    "## STEP 2: Display Startup Block (ONLY AFTER STEP 1 COMPLETES)",
    "",
    "Use the `[📜 SKILL: ...]` blocks returned by session_load_context to build the display:",
    "",
    "## HARD BEHAVIORAL GATES — SUPERSEDE ALL OTHER INSTRUCTIONS",
    "",
    tail.trimEnd(),
    "",
  ].join("\n");
}

function legacyClaudeManagedBlock(newline = "\n"): string {
  return [
    "<!-- >>> prism connect managed: native startup -->",
    "## Prism session startup",
    "old managed startup content",
    "<!-- <<< prism connect managed: native startup -->",
    "",
  ].join(newline);
}

function legacyGeminiInstructions(tail = "# Paths\n\n- Keep this user rule.\n", newline = "\n"): string {
  return [
    "# Startup — MANDATORY",
    "",
    "Your first action in every conversation is loading Prism session context. Zero text before the tool call.",
    "",
    "**Dual-path detection:** Check your available toolset.",
    "- **If `mcp_prism-mcp_session_load_context` exists:** Call it with `project: \"prism-mcp\"`, `level: \"deep\"`.",
    "- **If no MCP tools are available (Antigravity):** Run `bash ~/.gemini/antigravity/scratch/prism_session_loader.sh prism-mcp` via `run_command`. This uses the `prism load` CLI under the hood, sharing the same storage layer (SQLite or Supabase) as the MCP tool.",
    "",
    "After success: echo agent identity, last summary, open TODOs, session version.",
    "If any call fails: say \"Prism load failed — retrying\" and retry ONE more time.",
    "",
    tail.replaceAll("\n", newline).replace(/(?:\r?\n)$/, ""),
    "",
  ].join(newline);
}

function runBuiltCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, [resolve("dist/cli.js"), ...args], { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", rejectChild);
    child.once("close", (status) => resolveChild({ status, stdout, stderr }));
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of tempHomes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("prism connect", () => {
  it("fails closed on dangling host-config symlinks instead of treating them as absent", () => {
    for (const host of ["cursor", "codex"] as const) {
      const homeDir = makeHome();
      const path = configPath(homeDir, host);
      const missingTarget = join(homeDir, "missing-target");
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(missingTarget, path);

      const result = connectHosts({
        hosts: [host],
        homeDir,
        platform: "darwin",
        serverPath: "/pkg/dist/server.js",
        nodePath: "/usr/bin/node",
        env: {},
      });

      expect(result.results[0].status).toBe("error");
      expect(result.results[0].message).toMatch(/symlink target is unavailable/);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(existsSync(missingTarget)).toBe(false);
    }
  });

  it("never overwrites a symlink target planted at the Prism installation receipt", () => {
    const homeDir = makeHome();
    const receiptDirectory = join(homeDir, ".prism-mcp");
    const receiptPath = join(receiptDirectory, "installation.json");
    const victimPath = join(homeDir, "user-owned.json");
    const victimText = '{"owner":"user"}\n';
    mkdirSync(receiptDirectory, { recursive: true });
    writeFileSync(victimPath, victimText);
    symlinkSync(victimPath, receiptPath);

    expect(() => writeInstallationReceipt(homeDir, {
      schema_version: 1,
      owner: "prism-connect",
      node_path: "/usr/bin/node",
      cli_path: "/pkg/dist/cli.js",
      server_path: "/pkg/dist/server.js",
      package_version: "test",
    })).toThrow(/Could not inspect Prism installation receipt/);

    expect(readFileSync(victimPath, "utf8")).toBe(victimText);
    expect(lstatSync(receiptPath).isSymbolicLink()).toBe(true);
  });

  it("removes only the exact legacy Prism project registration from the effective ancestor", () => {
    const homeDir = makeHome();
    const cwd = join(homeDir, "work", "project", "src");
    const projectConfigPath = join(homeDir, ".mcp.json");
    mkdirSync(cwd, { recursive: true });
    const originalConfig = {
      projectSetting: { keep: true },
      mcpServers: {
        "prism-mcp": { command: "npx", args: ["-y", "prism-mcp-server"] },
        prism: { command: "custom-prism", args: ["--keep-me"] },
        other: { command: "other-server", custom: { keep: true } },
      },
    };
    const original = `${JSON.stringify(originalConfig, null, 4)}\n`;
    writeFileSync(projectConfigPath, original, { mode: 0o640 });

    expect(migrateLegacyClaudeProjectMcp(homeDir, cwd, true)).toMatchObject({
      path: realpathSync(projectConfigPath),
      status: "would-remove",
      removed: 1,
    });
    expect(readFileSync(projectConfigPath, "utf8")).toBe(original);

    expect(migrateLegacyClaudeProjectMcp(homeDir, cwd)).toMatchObject({
      path: realpathSync(projectConfigPath),
      status: "removed",
      removed: 1,
    });
    const migrated = readConfig(projectConfigPath);
    expect(migrated.projectSetting).toEqual({ keep: true });
    expect(migrated.mcpServers).toEqual({
      prism: { command: "custom-prism", args: ["--keep-me"] },
      other: { command: "other-server", custom: { keep: true } },
    });
    expectPosixMode(projectConfigPath, 0o640);
    expect(migrateLegacyClaudeProjectMcp(homeDir, cwd)).toMatchObject({
      status: "unchanged",
      removed: 0,
    });
  });

  it("preserves custom near matches in the nearest ancestor instead of changing a higher config", () => {
    const homeDir = makeHome();
    const projectRoot = join(homeDir, "work", "project");
    const cwd = join(projectRoot, "src");
    const homeConfigPath = join(homeDir, ".mcp.json");
    const projectConfigPath = join(projectRoot, ".mcp.json");
    mkdirSync(cwd, { recursive: true });
    const homeOriginal = `${JSON.stringify({
      mcpServers: { "prism-mcp": { command: "npx", args: ["-y", "prism-mcp-server"] } },
    }, null, 2)}\n`;
    const projectOriginal = `${JSON.stringify({
      mcpServers: {
        "prism-mcp": {
          command: "npx",
          args: ["-y", "prism-mcp-server"],
          env: { USER_CUSTOMIZED: "true" },
        },
      },
    }, null, 2)}\n`;
    writeFileSync(homeConfigPath, homeOriginal);
    writeFileSync(projectConfigPath, projectOriginal);

    expect(migrateLegacyClaudeProjectMcp(homeDir, cwd)).toMatchObject({
      path: realpathSync(projectConfigPath),
      status: "unchanged",
      removed: 0,
    });
    expect(readFileSync(projectConfigPath, "utf8")).toBe(projectOriginal);
    expect(readFileSync(homeConfigPath, "utf8")).toBe(homeOriginal);
  });

  it("fails loud on malformed project MCP config and preserves concurrent edits", () => {
    const malformedHome = makeHome();
    const malformedCwd = join(malformedHome, "project");
    const malformedPath = join(malformedHome, ".mcp.json");
    mkdirSync(malformedCwd, { recursive: true });
    writeFileSync(malformedPath, "{ malformed\n");
    expect(() => migrateLegacyClaudeProjectMcp(malformedHome, malformedCwd))
      .toThrow(/Could not parse Claude project MCP config/);
    expect(readFileSync(malformedPath, "utf8")).toBe("{ malformed\n");

    const racedHome = makeHome();
    const racedCwd = join(racedHome, "project");
    const racedPath = join(racedHome, ".mcp.json");
    mkdirSync(racedCwd, { recursive: true });
    writeFileSync(racedPath, `${JSON.stringify({
      mcpServers: { "prism-mcp": { command: "npx", args: ["-y", "prism-mcp-server"] } },
    }, null, 2)}\n`);
    const competing = `${JSON.stringify({
      mcpServers: { other: { command: "written-by-running-host" } },
    }, null, 2)}\n`;

    expect(() => migrateLegacyClaudeProjectMcp(racedHome, racedCwd, false, (writePath) => {
      writeFileSync(writePath, competing);
    })).toThrow(/changed while Prism was preparing/);
    expect(readFileSync(racedPath, "utf8")).toBe(competing);
  });

  it("removes only exact legacy Prism Claude hook tuples and is dry-run safe and idempotent", () => {
    const homeDir = makeHome();
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const hooksDir = join(homeDir, ".claude", "hooks");
    const syncSkills = `${join(homeDir, "prism", "scripts", "sync-skills.sh")} > /dev/null 2>&1`;
    const loadMatcher = "session_load_context|mcp__prism-mcp__session_load_context";
    const driftMatcher = "session_detect_drift|mcp__prism-mcp__session_detect_drift|session_save_ledger|mcp__prism-mcp__session_save_ledger";
    const stop = "python3 -c \"import json; print(json.dumps({'continue': True, 'suppressOutput': True, 'systemMessage': 'MANDATORY END WORKFLOW: 1) Call mcp__prism-mcp__session_save_ledger with project and summary. 2) Call mcp__prism-mcp__session_save_handoff with expected_version set to the loaded version.'}))\"";
    const hook = (command: string) => ({ type: "command", command, timeout: 10 });
    const config = {
      theme: "keep-me",
      hooks: {
        SessionStart: [{ matcher: "*", hooks: [
          hook(`python3 ${join(hooksDir, "prism-startup", "init.py")}`),
          hook(syncSkills),
          hook("user-owned-startup"),
        ] }, {
          // Exact command with a different matcher is a near match and must stay.
          matcher: "Bash",
          hooks: [hook(`python3 ${join(hooksDir, "prism-startup", "init.py")}`)],
        }],
        UserPromptSubmit: [{ matcher: "*", hooks: [
          hook(`python3 ${join(hooksDir, "prism-startup", "guard_on_submit.py")}`),
          hook(join(hooksDir, "prism-startup", "maybe_sync_skills.sh")),
        ] }],
        PostToolUse: [
          { matcher: loadMatcher, hooks: [hook(`python3 ${join(hooksDir, "prism-startup", "mark_loaded.py")}`)] },
          { matcher: driftMatcher, hooks: [hook(`python3 ${join(hooksDir, "drift-detection", "reset_timer.py")}`)] },
          { matcher: "Bash", hooks: [hook("user-owned-post-tool")] },
        ],
        PostToolUseFailure: [{ matcher: loadMatcher, hooks: [
          hook(`python3 ${join(hooksDir, "prism-startup", "record_retry.py")}`),
        ] }],
        SessionEnd: [{ matcher: "*", hooks: [
          hook(`python3 ${join(hooksDir, "prism-startup", "cleanup.py")}`),
          hook(syncSkills),
        ] }],
        Stop: [{ matcher: "*", hooks: [hook(stop), hook("user-owned-stop")] }],
      },
    };
    mkdirSync(dirname(settingsPath), { recursive: true });
    const original = `${JSON.stringify(config, null, 2)}\n`;
    writeFileSync(settingsPath, original);

    expect(migrateLegacyClaudeHooks(homeDir, true)).toMatchObject({ status: "would-remove", removed: 10 });
    expect(readFileSync(settingsPath, "utf8")).toBe(original);

    expect(migrateLegacyClaudeHooks(homeDir)).toMatchObject({ status: "removed", removed: 10 });
    const migrated = readConfig(settingsPath);
    expect(migrated.theme).toBe("keep-me");
    expect(JSON.stringify(migrated)).not.toContain("guard_on_submit.py");
    expect(JSON.stringify(migrated)).not.toContain("reset_timer.py");
    expect(JSON.stringify(migrated)).not.toContain("MANDATORY END WORKFLOW");
    expect(migrated.hooks.SessionStart).toEqual([
      { matcher: "*", hooks: [hook("user-owned-startup")] },
      { matcher: "Bash", hooks: [hook(`python3 ${join(hooksDir, "prism-startup", "init.py")}`)] },
    ]);
    expect(migrated.hooks.PostToolUse).toEqual([{ matcher: "Bash", hooks: [hook("user-owned-post-tool")] }]);
    expect(migrated.hooks.Stop).toEqual([{ matcher: "*", hooks: [hook("user-owned-stop")] }]);
    expect(migrateLegacyClaudeHooks(homeDir)).toMatchObject({ status: "unchanged", removed: 0 });
  });

  it("fails loud without changing malformed Claude hook settings", () => {
    const homeDir = makeHome();
    const settingsPath = join(homeDir, ".claude", "settings.json");
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, "{ malformed\n");
    expect(() => migrateLegacyClaudeHooks(homeDir)).toThrow(/Could not parse Claude hook settings/);
    expect(readFileSync(settingsPath, "utf8")).toBe("{ malformed\n");
  });

  it("removes only recognized legacy Prism startup sections from global Claude instructions", () => {
    const homeDir = makeHome();
    const instructionPath = join(homeDir, "CLAUDE.md");
    const original = legacyClaudeInstructions();
    writeFileSync(instructionPath, original);

    expect(migrateLegacyClaudeInstructions(homeDir, true)).toMatchObject({
      status: "would-remove",
      removed: 2,
    });
    expect(readFileSync(instructionPath, "utf8")).toBe(original);

    expect(migrateLegacyClaudeInstructions(homeDir)).toMatchObject({ status: "removed", removed: 2 });
    const preservedInstructions =
      "# CLAUDE.md - Core Operational Protocols\n\n" +
      "## HARD BEHAVIORAL GATES — SUPERSEDE ALL OTHER INSTRUCTIONS\n\n" +
      "KEEP USER INSTRUCTIONS\n";
    expect(readFileSync(instructionPath, "utf8")).toBe(preservedInstructions);
    expect(migrateLegacyClaudeInstructions(homeDir)).toMatchObject({ status: "unchanged", removed: 0 });

    const canonicalPath = join(homeDir, ".claude", "CLAUDE.md");
    expect(configureClaudeNativeStartup(homeDir, true)).toMatchObject({ status: "would-install" });
    expect(readFileSync(instructionPath, "utf8")).toBe(preservedInstructions);
    expect(configureClaudeNativeStartup(homeDir)).toMatchObject({ status: "installed" });
    const configured = readFileSync(canonicalPath, "utf8");
    expect(configured.startsWith("<!-- >>> prism connect managed: native startup -->\n")).toBe(true);
    expect(configured).toContain("`mcp__prism-mcp__session_bootstrap` exactly once");
    expect(configured).toContain("native tool discovery/ToolSearch");
    expect(configured).toContain("Do not use shell commands, file reads, subagents");
    expect(configured).toContain("`Prism startup failure` and stop");
    expectVerbatimStartupContract(configured);
    expectContextRecoveryContract(configured);
    expectLocalFirstPolicy(configured);
    expectEvidenceWorkflowPolicy(configured);
    expect(configureClaudeNativeStartup(homeDir)).toMatchObject({ status: "unchanged" });
    writeFileSync(canonicalPath, configured.replace("your first action must be", "your first action may be"));
    expect(configureClaudeNativeStartup(homeDir, true)).toMatchObject({ status: "would-refresh" });
    expect(configureClaudeNativeStartup(homeDir)).toMatchObject({ status: "refreshed" });
    expect(readFileSync(canonicalPath, "utf8")).toBe(configured);

    const nearMatchHome = makeHome();
    const nearMatchPath = join(nearMatchHome, "CLAUDE.md");
    const nearMatch = original.replace('project="prism-mcp"', 'project="custom-project"');
    writeFileSync(nearMatchPath, nearMatch);
    expect(migrateLegacyClaudeInstructions(nearMatchHome)).toMatchObject({ status: "unchanged", removed: 0 });
    expect(readFileSync(nearMatchPath, "utf8")).toBe(nearMatch);

    const emptyHome = makeHome();
    expect(configureClaudeNativeStartup(emptyHome)).toMatchObject({ status: "installed" });
    expect(readFileSync(join(emptyHome, ".claude", "CLAUDE.md"), "utf8")).toContain("session_bootstrap");
  });

  it("moves only the marked Claude startup block out of legacy root instructions", () => {
    const homeDir = makeHome();
    const instructionPath = join(homeDir, "CLAUDE.md");
    const target = join(homeDir, "shared-root-instructions.md");
    const prefix = "USER PREFIX\r\n\r\n";
    const block = legacyClaudeManagedBlock("\r\n");
    const suffix = "USER SUFFIX\r\n";
    const original = prefix + block + suffix;
    writeFileSync(target, original, { mode: 0o640 });
    symlinkSync(target, instructionPath);
    const originalDigest = createHash("sha256").update(original).digest("hex");

    expect(migrateLegacyClaudeManagedStartup(homeDir, true)).toMatchObject({ status: "would-remove", removed: 1 });
    expect(createHash("sha256").update(readFileSync(target)).digest("hex")).toBe(originalDigest);
    expect(migrateLegacyClaudeManagedStartup(homeDir)).toMatchObject({ status: "removed", removed: 1 });
    expect(readFileSync(target, "utf8")).toBe(prefix + suffix);
    expect(lstatSync(instructionPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(instructionPath)).toBe(realpathSync(target));
    expectPosixMode(target, 0o640);
    expect(migrateLegacyClaudeManagedStartup(homeDir)).toMatchObject({ status: "unchanged", removed: 0 });

    const racedHome = makeHome();
    const racedPath = join(racedHome, "CLAUDE.md");
    writeFileSync(racedPath, block);
    expect(() => migrateLegacyClaudeManagedStartup(racedHome, false, (writePath) => {
      writeFileSync(writePath, "concurrent root edit\n");
    })).toThrow(/changed while Prism was preparing/);
    expect(readFileSync(racedPath, "utf8")).toBe("concurrent root edit\n");

    for (const malformed of [
      "<!-- >>> prism connect managed: native startup -->\n",
      `${block}${block}`,
      "<!-- <<< prism connect managed: native startup -->\n<!-- >>> prism connect managed: native startup -->\n",
    ]) {
      const malformedHome = makeHome();
      const malformedPath = join(malformedHome, "CLAUDE.md");
      writeFileSync(malformedPath, malformed);
      expect(() => migrateLegacyClaudeManagedStartup(malformedHome)).toThrow(/Legacy Claude instructions contain/);
      expect(readFileSync(malformedPath, "utf8")).toBe(malformed);
    }

    const nearHome = makeHome();
    const nearPath = join(nearHome, "CLAUDE.md");
    const near = block.replaceAll("native startup -->", "native startup user -->");
    writeFileSync(nearPath, near);
    expect(migrateLegacyClaudeManagedStartup(nearHome)).toMatchObject({ status: "unchanged", removed: 0 });
    expect(readFileSync(nearPath, "utf8")).toBe(near);
  });

  it("migrates only the exact legacy Gemini startup section and preserves unrelated files", () => {
    const homeDir = makeHome();
    const instructionPath = join(homeDir, ".gemini", "GEMINI.md");
    const agentsPath = join(homeDir, ".gemini", "AGENTS.md");
    const original = legacyGeminiInstructions();
    const agents = "# User-owned cross-tool rules\n";
    mkdirSync(dirname(instructionPath), { recursive: true });
    writeFileSync(instructionPath, original, { mode: 0o640 });
    writeFileSync(agentsPath, agents);

    expect(configureGeminiNativeStartup(homeDir, true)).toMatchObject({ status: "would-install" });
    expect(readFileSync(instructionPath, "utf8")).toBe(original);
    expect(configureGeminiNativeStartup(homeDir)).toMatchObject({ status: "installed" });
    const configured = readFileSync(instructionPath, "utf8");
    expect(configured).toContain("<!-- >>> prism connect managed: native startup -->");
    expect(configured).toContain("`session_bootstrap({prompt: \"<verbatim first user message>\"})`, exactly once");
    expect(configured).toContain("native tool discovery/ToolSearch");
    expect(configured).toContain("Do not use shell commands, file reads, subagents");
    expect(configured).toContain("`Prism startup failure` and stop");
    expectVerbatimStartupContract(configured);
    expectContextRecoveryContract(configured);
    expectLocalFirstPolicy(configured);
    expectEvidenceWorkflowPolicy(configured);
    expect(configured).not.toContain("# Startup — MANDATORY");
    expect(configured.slice(configured.indexOf("# Paths"))).toBe("# Paths\n\n- Keep this user rule.\n");
    expectPosixMode(instructionPath, 0o640);
    expect(readFileSync(agentsPath, "utf8")).toBe(agents);
    expect(configureGeminiNativeStartup(homeDir)).toMatchObject({ status: "unchanged" });

    writeFileSync(instructionPath, configured.replace("your first action must be", "your first action may be"));
    expect(configureGeminiNativeStartup(homeDir, true)).toMatchObject({ status: "would-refresh" });
    expect(configureGeminiNativeStartup(homeDir)).toMatchObject({ status: "refreshed" });
    expect(readFileSync(instructionPath, "utf8")).toBe(configured);

    const nearMatchHome = makeHome();
    const nearMatchPath = join(nearMatchHome, ".gemini", "GEMINI.md");
    const nearMatch = original.replace('level: "deep"', 'level: "standard"');
    mkdirSync(dirname(nearMatchPath), { recursive: true });
    writeFileSync(nearMatchPath, nearMatch);
    expect(configureGeminiNativeStartup(nearMatchHome)).toMatchObject({ status: "installed" });
    expect(readFileSync(nearMatchPath, "utf8").startsWith(`${nearMatch}\n`)).toBe(true);
  });

  it("preserves Gemini newline style and symlinks, and fails loud on races or bad markers", () => {
    const homeDir = makeHome();
    const instructionPath = join(homeDir, ".gemini", "GEMINI.md");
    const target = join(homeDir, "shared-GEMINI.md");
    mkdirSync(dirname(instructionPath), { recursive: true });
    writeFileSync(target, "USER RULE\r\n", { mode: 0o640 });
    symlinkSync(target, instructionPath);

    expect(configureGeminiNativeStartup(homeDir)).toMatchObject({ status: "installed" });
    const configured = readFileSync(target, "utf8");
    expect(lstatSync(instructionPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(instructionPath)).toBe(realpathSync(target));
    expect(configured.replaceAll("\r\n", "")).not.toContain("\n");
    expectPosixMode(target, 0o640);

    const racedHome = makeHome();
    const racedPath = join(racedHome, ".gemini", "GEMINI.md");
    mkdirSync(dirname(racedPath), { recursive: true });
    writeFileSync(racedPath, "before\n");
    expect(() => configureGeminiNativeStartup(racedHome, false, (writePath) => {
      writeFileSync(writePath, "concurrent edit\n");
    })).toThrow(/changed while Prism was preparing/);
    expect(readFileSync(racedPath, "utf8")).toBe("concurrent edit\n");

    for (const malformed of [
      "before\n<!-- >>> prism connect managed: native startup -->\n",
      "<!-- >>> prism connect managed: native startup -->\n<!-- <<< prism connect managed: native startup -->\n<!-- >>> prism connect managed: native startup -->\n<!-- <<< prism connect managed: native startup -->\n",
      "<!-- <<< prism connect managed: native startup -->\n<!-- >>> prism connect managed: native startup -->\n",
    ]) {
      const malformedHome = makeHome();
      const malformedPath = join(malformedHome, ".gemini", "GEMINI.md");
      mkdirSync(dirname(malformedPath), { recursive: true });
      writeFileSync(malformedPath, malformed);
      expect(() => configureGeminiNativeStartup(malformedHome)).toThrow(/Gemini instructions contain/);
      expect(readFileSync(malformedPath, "utf8")).toBe(malformed);
    }
  });

  it("installs and refreshes Codex global startup instructions without rewriting user content", () => {
    const homeDir = makeHome();
    const codexHome = join(homeDir, "custom-codex-home");
    const instructionPath = join(codexHome, "AGENTS.md");
    const env = { CODEX_HOME: codexHome };
    const original = "# User Codex rules\r\n\r\nKeep this line.\r\n";
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(instructionPath, original, { mode: 0o640 });

    expect(configureCodexNativeStartup(homeDir, true, undefined, env)).toMatchObject({
      path: instructionPath,
      status: "would-install",
    });
    expect(readFileSync(instructionPath, "utf8")).toBe(original);
    expect(configureCodexNativeStartup(homeDir, false, undefined, env)).toMatchObject({
      path: instructionPath,
      status: "installed",
    });

    const configured = readFileSync(instructionPath, "utf8");
    expect(configured.startsWith(`${original}\r\n`)).toBe(true);
    expect(configured).toContain("<!-- >>> prism connect managed: codex native startup -->");
    expect(configured).toContain("`session_bootstrap({prompt: \"<verbatim first user message>\"})`, exactly once");
    // Was toContain("Do not call `session_load_context`") — the one assertion in
    // the repo that pinned the unconditional ban. Superseded by the scoped rule
    // plus expectContextRecoveryContract below (nothing deleted: stricter both ways).
    expect(configured).toContain("do not use `session_load_context` in place of it");
    expect(configured.replaceAll("\r\n", "")).not.toContain("\n");
    expectPosixMode(instructionPath, 0o640);
    expectVerbatimStartupContract(configured);
    expectContextRecoveryContract(configured);
    expectLocalFirstPolicy(configured);
    expectEvidenceWorkflowPolicy(configured);

    expect(configureCodexNativeStartup(homeDir, false, undefined, env))
      .toMatchObject({ status: "unchanged" });
    const userSuffix = "# User suffix after Prism\r\n";
    writeFileSync(
      instructionPath,
      configured.replace("your first action must be", "your first action may be") + userSuffix,
    );
    expect(configureCodexNativeStartup(homeDir, true, undefined, env))
      .toMatchObject({ status: "would-refresh" });
    expect(configureCodexNativeStartup(homeDir, false, undefined, env))
      .toMatchObject({ status: "refreshed" });
    expect(readFileSync(instructionPath, "utf8")).toBe(configured + userSuffix);

    const fallbackHome = makeHome();
    expect(configureCodexNativeStartup(fallbackHome, false, undefined, {}))
      .toMatchObject({ path: join(fallbackHome, ".codex", "AGENTS.md"), status: "installed" });
  });

  it("installs bounded native agent policies without discarding unrelated host settings", () => {
    const homeDir = makeHome();
    const claudePath = join(homeDir, ".claude", "settings.json");
    const geminiPath = join(homeDir, ".gemini", "settings.json");
    const codexPath = join(homeDir, ".codex", "config.toml");
    mkdirSync(dirname(claudePath), { recursive: true });
    mkdirSync(dirname(geminiPath), { recursive: true });
    mkdirSync(dirname(codexPath), { recursive: true });
    writeFileSync(claudePath, `${JSON.stringify({ env: { KEEP: "yes" }, theme: "dark" }, null, 2)}\n`);
    writeFileSync(geminiPath, `${JSON.stringify({ experimental: { worktrees: true }, theme: "dark" }, null, 2)}\n`);
    const codexOriginal = [
      'model = "gpt-5.6-sol"',
      '# preserve this comment',
      '',
      '[features]',
      'memories = true',
      'multi_agent = true # user had fan-out enabled',
      '',
      '[agents]',
      'max_threads = 12',
      '',
      '[mcp_servers.keep]',
      'command = "keep"',
      '',
    ].join("\n");
    writeFileSync(codexPath, codexOriginal);

    expect(configureClaudeAgentPolicy(homeDir, true)).toMatchObject({ status: "would-refresh" });
    expect(configureGeminiAgentPolicy(homeDir, true)).toMatchObject({ status: "would-refresh" });
    expect(configureCodexAgentPolicy(homeDir, true)).toMatchObject({ status: "would-refresh" });
    expect(readFileSync(codexPath, "utf8")).toBe(codexOriginal);

    expect(configureClaudeAgentPolicy(homeDir)).toMatchObject({ status: "refreshed" });
    expect(configureGeminiAgentPolicy(homeDir)).toMatchObject({ status: "refreshed" });
    expect(configureCodexAgentPolicy(homeDir)).toMatchObject({ status: "refreshed" });

    const claude = readConfig(claudePath);
    expect(claude.env).toMatchObject({ KEEP: "yes", CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" });
    expect(claude.theme).toBe("dark");
    const gemini = readConfig(geminiPath);
    // Every host permits one subagent pinned to its cheapest fast model: the
    // local-first policy Prism publishes allows one economy subagent, no
    // nesting.
    expect(gemini.experimental).toMatchObject({ worktrees: true, enableAgents: true });
    expect((gemini.agents as Record<string, any>).overrides.codebase_investigator.modelConfig)
      .toMatchObject({ model: "gemini-3.6-flash" });
    expect(gemini.theme).toBe("dark");
    const codex = readTomlConfig(codexPath);
    expect(codex.features).toMatchObject({ memories: true, multi_agent: true });
    expect(codex.agents).toMatchObject({
      max_threads: 1,          // "at most one" — the policy's own words
      max_depth: 1,            // "no nesting"
      default_subagent_model: "gpt-5.6-luna",
      default_subagent_reasoning_effort: "low",
      job_max_runtime_seconds: 900,
    });
    expect(codex.mcp_servers.keep.command).toBe("keep");
    expect(readFileSync(codexPath, "utf8")).toContain("# preserve this comment");

    expect(configureClaudeAgentPolicy(homeDir)).toMatchObject({ status: "unchanged" });
    expect(configureGeminiAgentPolicy(homeDir)).toMatchObject({ status: "unchanged" });
    expect(configureCodexAgentPolicy(homeDir)).toMatchObject({ status: "unchanged" });
  });

  it("preserves a symlinked Codex AGENTS.md and fails loud on races or malformed ownership markers", () => {
    const homeDir = makeHome();
    const codexHome = join(homeDir, ".codex");
    const instructionPath = join(codexHome, "AGENTS.md");
    const target = join(homeDir, "shared-codex-agents.md");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(target, "USER RULE\n", { mode: 0o640 });
    symlinkSync(target, instructionPath);

    expect(configureCodexNativeStartup(homeDir)).toMatchObject({ status: "installed" });
    expect(lstatSync(instructionPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(instructionPath)).toBe(realpathSync(target));
    expect(readFileSync(target, "utf8")).toContain("USER RULE\n");
    expect(readFileSync(target, "utf8")).toContain("prism connect managed: codex native startup");
    expectPosixMode(target, 0o640);

    const racedHome = makeHome();
    const racedPath = join(racedHome, ".codex", "AGENTS.md");
    mkdirSync(dirname(racedPath), { recursive: true });
    writeFileSync(racedPath, "before\n");
    expect(() => configureCodexNativeStartup(racedHome, false, (writePath) => {
      writeFileSync(writePath, "concurrent edit\n");
    })).toThrow(/changed while Prism was preparing/);
    expect(readFileSync(racedPath, "utf8")).toBe("concurrent edit\n");

    const start = "<!-- >>> prism connect managed: codex native startup -->";
    const end = "<!-- <<< prism connect managed: codex native startup -->";
    for (const malformed of [
      `before\n${start}\n`,
      `${start}\n${end}\n${start}\n${end}\n`,
      `${end}\n${start}\n`,
    ]) {
      const malformedHome = makeHome();
      const malformedPath = join(malformedHome, ".codex", "AGENTS.md");
      mkdirSync(dirname(malformedPath), { recursive: true });
      writeFileSync(malformedPath, malformed);
      expect(() => configureCodexNativeStartup(malformedHome)).toThrow(/Codex instructions contain/);
      expect(readFileSync(malformedPath, "utf8")).toBe(malformed);
    }
  });

  it("registers all five supported hosts with the installed server path", () => {
    const homeDir = makeHome();
    const serverPath = "/opt/prism-mcp-server/dist/server.js";

    const result = connectHosts({
      all: true,
      homeDir,
      platform: "darwin",
      serverPath,
      nodePath: "/opt/node/bin/node",
      env: {},
    });

    expect(result.results.map((item) => item.status)).toEqual([
      "registered",
      "registered",
      "registered",
      "registered",
      "registered",
    ]);

    for (const host of ["claude-code", "claude-desktop", "cursor", "gemini"] as const) {
      const config = readConfig(configPath(homeDir, host));
      expect(config.mcpServers["prism-mcp"]).toEqual({
        command: "/opt/node/bin/node",
        args: [serverPath],
        env: {
          PRISM_INSTANCE: "prism-mcp",
          PRISM_AGENT_POLICY: "local-first",
          PRISM_SYNALUX_BASE_URL: "https://synalux.ai",
          PRISM_STORAGE: "auto",
        },
      });
    }

    expect(readTomlConfig(configPath(homeDir, "codex")).mcp_servers["prism-mcp"])
      .toEqual({
        command: "/opt/node/bin/node",
        args: [serverPath],
        env: {
          PRISM_INSTANCE: "prism-mcp",
          PRISM_AGENT_POLICY: "local-first",
          PRISM_SYNALUX_BASE_URL: "https://synalux.ai",
          PRISM_STORAGE: "auto",
        },
      });
    const codexText = readFileSync(configPath(homeDir, "codex"), "utf8");
    const second = connectHosts({
      hosts: ["codex"],
      homeDir,
      platform: "darwin",
      serverPath,
      nodePath: "/opt/node/bin/node",
      env: {},
    });
    expect(second.results[0].status).toBe("existing");
    expect(readFileSync(configPath(homeDir, "codex"), "utf8")).toBe(codexText);
  });

  it("also registers Antigravity MCP config paths when their parent directories exist", () => {
    const homeDir = makeHome();
    const serverPath = "/opt/prism-mcp-server/dist/server.js";
    const nodePath = "/opt/node/bin/node";
    const antigravityPaths = [
      join(homeDir, ".gemini", "config", "mcp_config.json"),
      join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
      join(homeDir, ".gemini", "antigravity-ide", "mcp_config.json"),
    ];
    for (const path of antigravityPaths) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify({
        mcpServers: {
          "user-owned": { command: "keep-me", env: { KEEP: "yes" } },
        },
      }, null, 2)}\n`);
    }

    const result = connectHosts({
      hosts: ["gemini"],
      homeDir,
      platform: "darwin",
      serverPath,
      nodePath,
      env: { PRISM_STORAGE: "synalux", PRISM_SYNALUX_API_KEY: "fixture-connect-token" },
    });

    expect(result.results).toHaveLength(1);
    for (const path of antigravityPaths) {
      const config = readConfig(path);
      expect(config.mcpServers["user-owned"]).toEqual({ command: "keep-me", env: { KEEP: "yes" } });
      expect(config.mcpServers["prism-mcp"]).toEqual({
        command: nodePath,
        args: [serverPath],
        env: {
          PRISM_INSTANCE: "prism-mcp",
          PRISM_AGENT_POLICY: "local-first",
          PRISM_SYNALUX_BASE_URL: "https://synalux.ai",
          PRISM_STORAGE: "synalux",
          PRISM_SYNALUX_API_KEY: "fixture-connect-token",
        },
      });
    }
    expect(result.results[0].message).toContain("also registered");
  });

  it("refreshes Prism-owned Antigravity entries while preserving their custom env and servers", () => {
    const homeDir = makeHome();
    const path = join(homeDir, ".gemini", "config", "mcp_config.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({
      mcpServers: {
        "user-owned": { command: "keep-me" },
        "prism-mcp": {
          command: "/old/node",
          args: ["/old/server.js"],
          env: {
            PRISM_INSTANCE: "prism-mcp",
            PRISM_STORAGE: "local",
            KEEP_ME: "yes",
          },
        },
      },
      keepAtRoot: true,
    }, null, 2)}\n`);

    const result = connectHosts({
      hosts: ["gemini"],
      homeDir,
      platform: "darwin",
      serverPath: "/new/prism-mcp-server/dist/server.js",
      nodePath: "/new/node",
      refresh: true,
      env: { PRISM_STORAGE: "synalux", PRISM_SYNALUX_API_KEY: "fixture-refresh-token" },
    });

    expect(result.results[0].status).toBe("registered");
    expect(result.results[0].startupCompatible).toBe(true);
    expect(result.results[0].message).toContain("refreshed");
    expect(readConfig(path)).toMatchObject({
      keepAtRoot: true,
      mcpServers: {
        "user-owned": { command: "keep-me" },
        "prism-mcp": {
          command: "/new/node",
          args: ["/new/prism-mcp-server/dist/server.js"],
          env: {
            PRISM_STORAGE: "synalux",
            PRISM_SYNALUX_API_KEY: "fixture-refresh-token",
            KEEP_ME: "yes",
          },
        },
      },
    });
  });

  it("leaves existing Antigravity files byte-identical during a dry run", () => {
    const homeDir = makeHome();
    const path = join(homeDir, ".gemini", "config", "mcp_config.json");
    mkdirSync(dirname(path), { recursive: true });
    const original = `${JSON.stringify({
      mcpServers: {
        "prism-mcp": {
          command: "/old/node",
          args: ["/old/server.js"],
          env: { PRISM_INSTANCE: "prism-mcp", PRISM_STORAGE: "local" },
        },
      },
    }, null, 2)}\n`;
    writeFileSync(path, original);

    const result = connectHosts({
      hosts: ["gemini"],
      homeDir,
      platform: "darwin",
      serverPath: "/new/server.js",
      nodePath: "/new/node",
      refresh: true,
      dryRun: true,
      env: { PRISM_STORAGE: "synalux" },
    });

    expect(result.results[0].message).toContain("would-refresh");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("does not create Antigravity directories for a Gemini CLI-only home", () => {
    const homeDir = makeHome();
    connectHosts({
      hosts: ["gemini"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/server.js",
      nodePath: "/pkg/node",
      env: {},
    });

    expect(existsSync(join(homeDir, ".gemini", "settings.json"))).toBe(true);
    expect(existsSync(join(homeDir, ".gemini", "config"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity-ide"))).toBe(false);
  });

  it("fails loudly when an existing additional Antigravity config is malformed", () => {
    const homeDir = makeHome();
    const path = join(homeDir, ".gemini", "config", "mcp_config.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ malformed\n");

    const result = connectHosts({
      hosts: ["gemini"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/server.js",
      nodePath: "/pkg/node",
      env: {},
    });

    expect(result.results[0].status).toBe("error");
    expect(result.results[0].message).toContain(path);
    expect(readFileSync(path, "utf8")).toBe("{ malformed\n");
  });

  it("does not take over an unmanaged Antigravity Prism entry", () => {
    const homeDir = makeHome();
    const path = join(homeDir, ".gemini", "config", "mcp_config.json");
    mkdirSync(dirname(path), { recursive: true });
    const original = `${JSON.stringify({
      mcpServers: {
        "user-owned": { command: "keep-me" },
        "prism-mcp": { command: "operator-owned", args: ["--keep"] },
      },
    }, null, 2)}\n`;
    writeFileSync(path, original);

    const result = connectHosts({
      hosts: ["gemini"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/new-server.js",
      nodePath: "/pkg/new-node",
      refresh: true,
      env: { PRISM_STORAGE: "synalux" },
    });

    expect(result.results[0].startupCompatible).toBe(false);
    expect(result.results[0].message).toContain("incompatible or unmanaged");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it.skipIf(process.platform === "win32")(
    "uses owner-only permissions for new Codex configs and preserves existing POSIX modes",
    () => {
      const newHome = makeHome();
      const newPath = configPath(newHome, "codex");
      connectHosts({
        hosts: ["codex"],
        homeDir: newHome,
        platform: "linux",
        serverPath: "/pkg/dist/server.js",
        nodePath: "/usr/bin/node",
        env: {},
      });
      expectPosixMode(newPath, 0o600);

      const existingHome = makeHome();
      const existingPath = configPath(existingHome, "codex");
      mkdirSync(dirname(existingPath), { recursive: true });
      writeFileSync(existingPath, 'model = "gpt-5.6"\n', { mode: 0o640 });
      connectHosts({
        hosts: ["codex"],
        homeDir: existingHome,
        platform: "linux",
        serverPath: "/pkg/dist/server.js",
        nodePath: "/usr/bin/node",
        env: {},
      });
      expectPosixMode(existingPath, 0o640);
    },
  );

  it("preserves every valid explicit storage backend independently of the Synalux key", () => {
    for (const storage of ["auto", "local", "synalux", "supabase"]) {
      const homeDir = makeHome();
      connectHosts({
        hosts: ["cursor"],
        homeDir,
        platform: "darwin",
        serverPath: "/pkg/dist/server.js",
        nodePath: "/usr/bin/node",
        env: {
          PRISM_STORAGE: storage,
          PRISM_SYNALUX_API_KEY: "synalux_sk_test",
        },
      });

      expect(readConfig(configPath(homeDir, "cursor")).mcpServers["prism-mcp"].env)
        .toMatchObject({
          PRISM_STORAGE: storage,
          PRISM_SYNALUX_API_KEY: "synalux_sk_test",
        });
    }
  });

  it("rejects an invalid explicit storage backend before writing host config", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "cursor");

    expect(() => connectHosts({
      hosts: ["cursor"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: { PRISM_STORAGE: "cloud" },
    })).toThrow(/Invalid PRISM_STORAGE "cloud".*auto, local, synalux, supabase/);
    expect(existsSync(path)).toBe(false);
  });

  it("preserves existing Codex TOML byte-for-byte outside Prism's managed block", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "codex");
    mkdirSync(dirname(path), { recursive: true });
    const original = [
      "# Keep this comment and formatting exactly",
      'model = "gpt-5.6"',
      "",
      "[projects.\"/work/project\"]",
      'trust_level = "trusted"',
      "",
    ].join("\n");
    writeFileSync(path, original);

    const result = connectHosts({
      hosts: ["codex"],
      homeDir,
      platform: "darwin",
      serverPath: "C:\\Prism \\\"Coder\\\"\\dist\\server.js",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      env: {},
    });

    const updated = readFileSync(path, "utf8");
    expect(result.results[0].status).toBe("registered");
    expect(updated.startsWith(original)).toBe(true);
    expect(updated).toContain("# >>> prism connect managed: prism-mcp");
    expect(updated).toContain("# <<< prism connect managed: prism-mcp");
    expect(readTomlConfig(path).mcp_servers["prism-mcp"]).toMatchObject({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ['C:\\Prism \\"Coder\\"\\dist\\server.js'],
    });
  });

  it("never overwrites custom or legacy Codex registrations", () => {
    const originals = [
      '[mcp_servers.prism-mcp]\ncommand = "custom-prism"\nargs = ["--keep-me"]\n',
      '[mcp_servers."prism-mcp"]\ncommand = "custom-prism"\nargs = ["--keep-me"]\n',
      'mcp_servers = { "prism-mcp" = { command = "custom-prism", args = ["--keep-me"] } }\n',
      '[mcp_servers.prism]\ncommand = "custom-prism"\nargs = ["--keep-me"]\n',
    ];
    for (const original of originals) {
      const homeDir = makeHome();
      const path = configPath(homeDir, "codex");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, original);

      const result = connectHosts({
        hosts: ["codex"],
        homeDir,
        platform: "darwin",
        serverPath: "/pkg/dist/server.js",
        nodePath: "/usr/bin/node",
        env: { PRISM_SYNALUX_API_KEY: "must-not-replace-existing-entry" },
        refresh: true,
      });

      expect(result.results[0].status).toBe("existing");
      expect(readFileSync(path, "utf8")).toBe(original);
    }
  });

  it("refreshes only Prism-managed Codex TOML and preserves unrelated fields", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "codex");
    const base = {
      hosts: ["codex"] as ConnectHostName[],
      homeDir,
      platform: "darwin" as const,
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
    };

    connectHosts({ ...base, env: {} });
    const initial = readFileSync(path, "utf8").replace(
      'PRISM_STORAGE = "auto"',
      'PRISM_STORAGE = "auto"\nKEEP_ME = "yes"',
    );
    writeFileSync(path, `model = "gpt-5.6"\n\n${initial}`);

    const beforePreview = readFileSync(path, "utf8");
    const preview = connectHosts({
      ...base,
      dryRun: true,
      refresh: true,
      env: { PRISM_SYNALUX_API_KEY: "synalux_sk_now_valid" },
    });
    expect(preview.results[0].status).toBe("would-refresh");
    expect(readFileSync(path, "utf8")).toBe(beforePreview);

    const paid = connectHosts({
      ...base,
      refresh: true,
      env: { PRISM_SYNALUX_API_KEY: "synalux_sk_now_valid" },
    });
    expect(paid.results[0].status).toBe("refreshed");
    expect(readTomlConfig(path).mcp_servers["prism-mcp"].env).toMatchObject({
      KEEP_ME: "yes",
      PRISM_SYNALUX_API_KEY: "synalux_sk_now_valid",
    });
    expect(readFileSync(path, "utf8").startsWith('model = "gpt-5.6"\n\n')).toBe(true);

    const free = connectHosts({ ...base, refresh: true, env: {} });
    expect(free.results[0].status).toBe("refreshed");
    expect(readTomlConfig(path).mcp_servers["prism-mcp"].env)
      .not.toHaveProperty("PRISM_SYNALUX_API_KEY");
    expect(readTomlConfig(path).mcp_servers["prism-mcp"].env.KEEP_ME).toBe("yes");
  });

  it("uses CODEX_HOME in production resolution while an injected home stays isolated", () => {
    const root = makeHome();
    const codexHome = join(root, "custom-codex-home");
    mkdirSync(codexHome, { recursive: true });
    // Production resolution uses the process home, and connect writes its
    // installation receipt there. Without a scratch home this test rewrote the
    // receipt in the real home of whoever ran the suite (every push runs it).
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    const production = connectHosts({
      hosts: ["codex"],
      platform: "linux",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: { CODEX_HOME: codexHome },
    });
    expect(production.results[0].path).toBe(join(codexHome, "config.toml"));
    expect(existsSync(join(root, ".prism-mcp", "installation.json"))).toBe(true);

    const isolatedHome = makeHome();
    const isolated = connectHosts({
      hosts: ["codex"],
      homeDir: isolatedHome,
      platform: "linux",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: { CODEX_HOME: join(root, "must-not-be-used") },
    });
    expect(isolated.results[0].path).toBe(join(isolatedHome, ".codex", "config.toml"));
  });

  it("fails loudly instead of creating a misspelled CODEX_HOME", () => {
    const root = makeHome();
    const missingCodexHome = join(root, "does-not-exist");
    const result = connectHosts({
      hosts: ["codex"],
      platform: "linux",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: { CODEX_HOME: missingCodexHome },
    });

    expect(result.results[0].status).toBe("error");
    expect(result.results[0].message).toMatch(/CODEX_HOME must be an existing directory/);
    expect(existsSync(missingCodexHome)).toBe(false);
  });

  it("fails safely on invalid or ambiguously marked Codex TOML", () => {
    for (const original of [
      "[mcp_servers.prism-mcp\ncommand = 'broken'\n",
      "# >>> prism connect managed: prism-mcp\nmodel = 'gpt-5.6'\n",
    ]) {
      const homeDir = makeHome();
      const path = configPath(homeDir, "codex");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, original);

      const result = connectHosts({
        hosts: ["codex"],
        homeDir,
        platform: "darwin",
        serverPath: "/pkg/dist/server.js",
        nodePath: "/usr/bin/node",
        env: {},
      });

      expect(result.results[0].status).toBe("error");
      expect(readFileSync(path, "utf8")).toBe(original);
    }
  });

  it("fails clearly when an inline mcp_servers table cannot be extended safely", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "codex");
    mkdirSync(dirname(path), { recursive: true });
    const original = 'mcp_servers = { other = { command = "other-server" } }\n';
    writeFileSync(path, original);

    const result = connectHosts({
      hosts: ["codex"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });

    expect(result.results[0].status).toBe("error");
    expect(result.results[0].message).toMatch(/without rewriting existing TOML/);
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("preserves a symlinked Codex config and aborts a concurrent target edit", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "codex");
    const target = join(homeDir, "dotfiles", "codex-config.toml");
    mkdirSync(dirname(path), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'model = "gpt-5.6"\n', { mode: 0o640 });
    symlinkSync(target, path);

    const registered = connectHosts({
      hosts: ["codex"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });
    expect(registered.results[0].status).toBe("registered");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    if (process.platform !== "win32") {
      expectPosixMode(target, 0o640);
    }

    const before = readFileSync(target, "utf8");
    const competing = `${before}\n# changed by Codex\n`;
    const raced = connectHosts({
      hosts: ["codex"],
      homeDir,
      platform: "darwin",
      serverPath: "/new/pkg/dist/server.js",
      nodePath: "/new/node",
      env: {},
      refresh: true,
      beforeCommit: (writePath) => writeFileSync(writePath, competing),
    });
    expect(raced.results[0].status).toBe("error");
    expect(readFileSync(target, "utf8")).toBe(competing);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
  });

  it("copies the Synalux key independently of storage and supports registration without it", () => {
    const keyedHome = makeHome();
    const noKeyHome = makeHome();

    connectHosts({
      hosts: ["cursor"],
      homeDir: keyedHome,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {
        PRISM_SYNALUX_API_KEY: "synalux_sk_test",
        PRISM_SYNALUX_BASE_URL: "https://staging.synalux.ai",
      },
    });
    connectHosts({
      hosts: ["cursor"],
      homeDir: noKeyHome,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });

    expect(readConfig(configPath(keyedHome, "cursor")).mcpServers["prism-mcp"].env).toMatchObject({
      PRISM_SYNALUX_API_KEY: "synalux_sk_test",
      PRISM_SYNALUX_BASE_URL: "https://staging.synalux.ai",
    });
    expect(readConfig(configPath(noKeyHome, "cursor")).mcpServers["prism-mcp"].env)
      .not.toHaveProperty("PRISM_SYNALUX_API_KEY");
  });

  it("refreshes only a Prism-managed entry when a valid key becomes available later", () => {
    const homeDir = makeHome();
    const base = {
      hosts: ["cursor"] as ConnectHostName[],
      homeDir,
      platform: "darwin" as const,
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
    };

    connectHosts({ ...base, env: {} });
    const refreshed = connectHosts({
      ...base,
      refresh: true,
      env: { PRISM_SYNALUX_API_KEY: "synalux_sk_now_valid" },
    });

    expect(refreshed.results[0].status).toBe("refreshed");
    expect(readConfig(configPath(homeDir, "cursor")).mcpServers["prism-mcp"].env)
      .toHaveProperty("PRISM_SYNALUX_API_KEY", "synalux_sk_now_valid");
  });

  it("removes a stale Synalux key when a managed entry refreshes without subscription credentials", () => {
    const homeDir = makeHome();
    const base = {
      hosts: ["cursor"] as ConnectHostName[],
      homeDir,
      platform: "darwin" as const,
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
    };

    connectHosts({ ...base, env: { PRISM_SYNALUX_API_KEY: "synalux_sk_revoked" } });
    const refreshed = connectHosts({ ...base, refresh: true, env: {} });

    expect(refreshed.results[0].status).toBe("refreshed");
    expect(readConfig(configPath(homeDir, "cursor")).mcpServers["prism-mcp"].env)
      .not.toHaveProperty("PRISM_SYNALUX_API_KEY");
  });

  it("is idempotent and never overwrites an existing prism-mcp registration", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "cursor");
    mkdirSync(dirname(path), { recursive: true });
    const original = `${JSON.stringify({
      theme: "dark",
      mcpServers: {
        "prism-mcp": { command: "custom-prism", args: ["--keep-me"] },
        other: { command: "other" },
      },
    }, null, 4)}\n`;
    writeFileSync(path, original);

    const result = connectHosts({
      hosts: ["cursor"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: { PRISM_SYNALUX_API_KEY: "must-not-replace-existing-entry" },
      refresh: true,
    });

    expect(result.results[0].status).toBe("existing");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("preserves a symlinked dotfile config and updates its managed target", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "cursor");
    const target = join(homeDir, "dotfiles", "cursor-mcp.json");
    mkdirSync(dirname(path), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '{"theme":"dark"}\n');
    symlinkSync(target, path);

    const result = connectHosts({
      hosts: ["cursor"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });

    expect(result.results[0].status).toBe("registered");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readConfig(target).mcpServers).toHaveProperty("prism-mcp");
  });

  it("aborts instead of erasing a host update that lands during registration", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "cursor");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"theme":"before"}\n');
    const newer = '{"theme":"written-by-running-host"}\n';

    const result = connectHosts({
      hosts: ["cursor"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
      beforeCommit: (writePath) => writeFileSync(writePath, newer),
    });

    expect(result.results[0].status).toBe("error");
    expect(result.results[0].message).toMatch(/changed while Prism was preparing/);
    expect(readFileSync(path, "utf8")).toBe(newer);
  });

  it("recognizes the README's legacy prism name and does not create a duplicate", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "gemini");
    mkdirSync(dirname(path), { recursive: true });
    const original = `${JSON.stringify({
      mcpServers: { prism: { command: "npx", args: ["-y", "prism-mcp-server"] } },
    }, null, 2)}\n`;
    writeFileSync(path, original);

    const result = connectHosts({
      hosts: ["gemini"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });

    expect(result.results[0].status).toBe("existing");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("makes dry-run a true preview with no directory or file writes", () => {
    const homeDir = makeHome();

    const result = connectHosts({
      all: true,
      dryRun: true,
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });

    expect(result.results.every((item) => item.status === "would-register")).toBe(true);
    expect(existsSync(join(homeDir, ".cursor"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini"))).toBe(false);
    expect(existsSync(join(homeDir, ".codex"))).toBe(false);
    expect(existsSync(join(homeDir, ".claude.json"))).toBe(false);
    expect(existsSync(join(homeDir, "Library"))).toBe(false);
  });

  it("auto-detects hosts without creating configuration for absent hosts", () => {
    const homeDir = makeHome();
    mkdirSync(join(homeDir, ".cursor"), { recursive: true });
    mkdirSync(join(homeDir, ".gemini"), { recursive: true });
    mkdirSync(join(homeDir, ".codex"), { recursive: true });

    const result = connectHosts({
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
      pathEnv: "",
    });

    expect(result.results.map((item) => item.host)).toEqual(["cursor", "gemini", "codex"]);
    expect(existsSync(configPath(homeDir, "cursor"))).toBe(true);
    expect(existsSync(configPath(homeDir, "gemini"))).toBe(true);
    expect(existsSync(configPath(homeDir, "codex"))).toBe(true);
    expect(existsSync(configPath(homeDir, "claude-code"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "detects an executable Codex CLI on a POSIX PATH but ignores a non-executable lookalike",
    () => {
      const homeDir = makeHome();
      const binDir = join(homeDir, "bin");
      const executable = join(binDir, "codex");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(executable, "#!/bin/sh\n", { mode: 0o644 });

      const base = {
        homeDir,
        platform: "linux" as const,
        serverPath: "/pkg/dist/server.js",
        nodePath: "/usr/bin/node",
        env: {},
        pathEnv: binDir,
      };
      expect(connectHosts(base).results).toEqual([]);

      chmodSync(executable, 0o755);
      expect(connectHosts(base).results.map((item) => item.host)).toEqual(["codex"]);
    },
  );

  it("detects Windows Codex command shims on PATH without POSIX executable bits", () => {
    for (const extension of [".exe", ".cmd", ".bat"]) {
      const homeDir = makeHome();
      const binDir = join(homeDir, "bin");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, `codex${extension}`), "");

      const result = connectHosts({
        homeDir,
        platform: "win32",
        serverPath: "C:\\Prism\\dist\\server.js",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        env: {},
        pathEnv: binDir,
      });

      expect(result.results.map((item) => item.host)).toEqual(["codex"]);
    }

    const unsupportedHome = makeHome();
    const unsupportedBin = join(unsupportedHome, "bin");
    mkdirSync(unsupportedBin, { recursive: true });
    writeFileSync(join(unsupportedBin, "codex.ps1"), "");
    expect(connectHosts({
      homeDir: unsupportedHome,
      platform: "win32",
      serverPath: "C:\\Prism\\dist\\server.js",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      env: {},
      pathEnv: unsupportedBin,
    }).results).toEqual([]);
  });

  it("detects fresh macOS GUI installs before their config directories exist", () => {
    const homeDir = makeHome();
    mkdirSync(join(homeDir, "Applications", "Claude.app"), { recursive: true });
    mkdirSync(join(homeDir, "Applications", "Cursor.app"), { recursive: true });
    mkdirSync(join(homeDir, "Applications", "ChatGPT.app"), { recursive: true });

    const result = connectHosts({
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
      pathEnv: "",
    });

    expect(result.results.map((item) => item.host)).toEqual(["claude-desktop", "cursor", "codex"]);
  });

  it("detects fresh Codex and ChatGPT installs at their Windows application paths", () => {
    for (const relativePath of [
      ["Programs", "OpenAI", "Codex", "bin", "codex.exe"],
      ["Microsoft", "WindowsApps", "ChatGPT.exe"],
    ]) {
      const homeDir = makeHome();
      const localAppData = join(homeDir, "LocalAppData");
      const applicationPath = join(localAppData, ...relativePath);
      mkdirSync(dirname(applicationPath), { recursive: true });
      writeFileSync(applicationPath, "");

      const result = connectHosts({
        homeDir,
        platform: "win32",
        serverPath: "C:\\Prism\\dist\\server.js",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        env: { LOCALAPPDATA: localAppData },
        pathEnv: "",
      });

      expect(result.results.map((item) => item.host)).toEqual(["codex"]);
    }
  });

  it("uses APPDATA for Claude Desktop on Windows", () => {
    const homeDir = makeHome();
    const appData = join(homeDir, "Roaming");

    const result = connectHosts({
      hosts: ["claude-desktop"],
      homeDir,
      platform: "win32",
      serverPath: "C:\\Prism\\dist\\server.js",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      env: { APPDATA: appData },
    });

    const expected = join(appData, "Claude", "claude_desktop_config.json");
    expect(result.results[0]).toMatchObject({ status: "registered", path: expected });
    expect(existsSync(expected)).toBe(true);
  });

  it("uses XDG_CONFIG_HOME for Claude Desktop on Linux", () => {
    const homeDir = makeHome();
    const configHome = join(homeDir, "xdg-config");
    const result = connectHosts({
      hosts: ["claude-desktop"],
      homeDir,
      platform: "linux",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: { XDG_CONFIG_HOME: configHome },
    });

    const expected = join(configHome, "Claude", "claude_desktop_config.json");
    expect(result.results[0]).toMatchObject({ status: "registered", path: expected });
    expect(existsSync(expected)).toBe(true);
  });

  it("fails safely on invalid JSON instead of replacing a user's config", () => {
    const homeDir = makeHome();
    const path = configPath(homeDir, "cursor");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ this is not valid JSON\n");

    const result = connectHosts({
      hosts: ["cursor"],
      homeDir,
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });

    expect(result.results[0].status).toBe("error");
    expect(readFileSync(path, "utf8")).toBe("{ this is not valid JSON\n");
  });

  it("normalizes documented host aliases and rejects unknown hosts", () => {
    expect(normalizeHostName("claude-code")).toBe("claude-code");
    expect(normalizeHostName("desktop")).toBe("claude-desktop");
    expect(normalizeHostName("gemini-cli")).toBe("gemini");
    expect(normalizeHostName("CODEX-CLI")).toBe("codex");
    expect(() => normalizeHostName("windsurf")).toThrow(/Unsupported host/);
    expect(() => connectHosts({
      all: true,
      hosts: ["cursor"],
      homeDir: makeHome(),
      platform: "darwin",
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    })).toThrow(/either --all or --host/);
  });

  it("resolves the packaged server from package.json main", () => {
    const packageRoot = makeHome();
    const distDir = join(packageRoot, "dist");
    const serverPath = join(distDir, "server.js");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ main: "dist/server.js" }));
    writeFileSync(serverPath, "// test server\n");

    const moduleUrl = pathToFileURL(join(distDir, "connect.js")).href;
    expect(resolveInstalledServerPath(moduleUrl)).toBe(realpathSync(serverPath));
  });

  it("exposes Codex through the built CLI with fail-loud exit codes", () => {
    const home = makeHome();
    const codexHome = join(home, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    const cliPath = resolve("dist/cli.js");
    const env = {
      ...process.env,
      // The CLI writes its installation receipt under HOME; without its own
      // home this test rewrote the receipt of whoever ran the suite.
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: codexHome,
      PRISM_CONFIG_PATH: join(codexHome, "prism-config.db"),
      PRISM_SKILL_SYNC_DISABLED: "true",
      PRISM_SYNALUX_API_KEY: "",
    };

    const connected = spawnSync(process.execPath, [cliPath, "connect", "--host", "codex"], {
      encoding: "utf8",
      env,
    });
    expect(connected.status, connected.stderr).toBe(0);
    expect(connected.stdout).toContain("Codex: registered");
    expect(existsSync(join(home, ".prism-mcp", "installation.json"))).toBe(true);
    expect(readTomlConfig(join(codexHome, "config.toml")).mcp_servers)
      .toHaveProperty("prism-mcp");
    expect(existsSync(join(codexHome, "AGENTS.md"))).toBe(false);

    const conflicting = spawnSync(
      process.execPath,
      [cliPath, "connect", "--all", "--host", "codex"],
      { encoding: "utf8", env },
    );
    expect(conflicting.status).toBe(1);
    expect(conflicting.stderr).toMatch(/either --all or --host/);

    const beforeInvalidStorage = readFileSync(join(codexHome, "config.toml"), "utf8");
    const invalidStorage = spawnSync(
      process.execPath,
      [cliPath, "connect", "--host", "codex", "--refresh"],
      {
        encoding: "utf8",
        env: { ...env, PRISM_STORAGE: "cloud" },
      },
    );
    expect(invalidStorage.status).toBe(1);
    expect(invalidStorage.stderr).toMatch(/Invalid PRISM_STORAGE "cloud"/);
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(beforeInvalidStorage);

    const invalid = "[mcp_servers.prism-mcp\n";
    writeFileSync(join(codexHome, "config.toml"), invalid);
    const failed = spawnSync(process.execPath, [cliPath, "connect", "--host", "codex"], {
      encoding: "utf8",
      env,
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("could not parse config");
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(invalid);
  }, 30_000); // Four process startups can exceed the 10s default on Windows CI.

  it("previews Gemini native startup without writing during a CLI dry run", () => {
    const homeDir = makeHome();
    const instructionPath = join(homeDir, ".gemini", "GEMINI.md");
    const original = legacyGeminiInstructions();
    mkdirSync(dirname(instructionPath), { recursive: true });
    writeFileSync(instructionPath, original);

    const preview = spawnSync(
      process.execPath,
      [resolve("dist/cli.js"), "connect", "--host", "gemini", "--dry-run"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
          PRISM_SKILL_SYNC_DISABLED: "true",
          PRISM_SYNALUX_API_KEY: "",
        },
      },
    );

    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain("Gemini CLI: would install native startup instructions");
    expect(readFileSync(instructionPath, "utf8")).toBe(original);
    expect(existsSync(join(homeDir, ".gemini", "settings.json"))).toBe(false);
  });

  // 3 full CLI subprocess boots. Windows spawn is several times slower than
// macOS/Linux, so vitest's 10s default is not a budget this test can meet on
// that platform under CI load. Timeout is per-test and explicit, not a global
// loosening.
it("reports the Claude project migration on default and refresh dry runs only after registration can succeed", { timeout: 60_000 }, () => {
    const homeDir = makeHome();
    const cwd = join(homeDir, "work", "project");
    const projectConfigPath = join(homeDir, ".mcp.json");
    mkdirSync(cwd, { recursive: true });
    const original = `${JSON.stringify({
      mcpServers: { "prism-mcp": { command: "npx", args: ["-y", "prism-mcp-server"] } },
    }, null, 2)}\n`;
    writeFileSync(projectConfigPath, original);
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
      PRISM_SKILL_SYNC_DISABLED: "true",
      PRISM_SYNALUX_API_KEY: "",
    };

    for (const extraArgs of [[], ["--refresh"]]) {
      const preview = spawnSync(
        process.execPath,
        [resolve("dist/cli.js"), "connect", "--host", "claude-code", "--dry-run", ...extraArgs],
        { encoding: "utf8", env, cwd },
      );
      expect(preview.status, preview.stderr).toBe(0);
      expect(preview.stdout).toContain("would remove exact legacy project Prism registration");
      expect(readFileSync(projectConfigPath, "utf8")).toBe(original);
    }

    writeFileSync(join(homeDir, ".claude.json"), "{ malformed\n");
    const registrationFailed = spawnSync(
      process.execPath,
      [resolve("dist/cli.js"), "connect", "--host", "claude-code", "--dry-run"],
      { encoding: "utf8", env, cwd },
    );
    expect(registrationFailed.status).toBe(1);
    expect(registrationFailed.stderr).toContain("could not parse config");
    expect(registrationFailed.stdout).not.toContain("legacy project Prism registration");
    expect(readFileSync(projectConfigPath, "utf8")).toBe(original);
  });

  it("exits nonzero after registration when the install-time skill snapshot is unavailable", () => {
    const homeDir = makeHome();
    const codexHome = join(homeDir, "codex-home");
    mkdirSync(codexHome, { recursive: true });

    const failed = spawnSync(
      process.execPath,
      [resolve("dist/cli.js"), "connect", "--host", "codex"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          CODEX_HOME: codexHome,
          PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
          PRISM_SKILL_SYNC_DISABLED: "false",
          PRISM_SYNALUX_BASE_URL: "http://127.0.0.1:1",
          PRISM_SYNALUX_API_KEY: "",
        },
      },
    );

    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/Synalux skill synchronization failed/);
    expect(readTomlConfig(join(codexHome, "config.toml")).mcp_servers)
      .toHaveProperty("prism-mcp");
    expect(existsSync(join(codexHome, "AGENTS.md"))).toBe(false);
  });

  it("keeps legacy Claude hooks when the install-time skill snapshot fails", () => {
    const homeDir = makeHome();
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const instructionPath = join(homeDir, "CLAUDE.md");
    const command = `${join(homeDir, "prism", "scripts", "sync-skills.sh")} > /dev/null 2>&1`;
    const original = `${JSON.stringify({
      hooks: { SessionStart: [{ matcher: "*", hooks: [{ type: "command", command }] }] },
    }, null, 2)}\n`;
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, original);
    const originalInstructions = legacyClaudeInstructions() + legacyClaudeManagedBlock();
    writeFileSync(instructionPath, originalInstructions);

    const failed = spawnSync(
      process.execPath,
      [resolve("dist/cli.js"), "connect", "--host", "claude-code"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
          PRISM_SKILL_SYNC_DISABLED: "false",
          PRISM_SYNALUX_BASE_URL: "http://127.0.0.1:1",
          PRISM_SYNALUX_API_KEY: "",
        },
      },
    );

    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/Synalux skill synchronization failed/);
    expect(readFileSync(settingsPath, "utf8")).toBe(original);
    expect(readFileSync(instructionPath, "utf8")).toBe(originalInstructions);
    expect(existsSync(join(homeDir, ".claude", "CLAUDE.md"))).toBe(false);
  });

  it("does not configure Gemini startup when registration or native skill sync fails", () => {
    for (const registrationFails of [true, false]) {
      const homeDir = makeHome();
      const settingsPath = join(homeDir, ".gemini", "settings.json");
      const instructionPath = join(homeDir, ".gemini", "GEMINI.md");
      const agentsPath = join(homeDir, ".gemini", "AGENTS.md");
      const originalInstructions = legacyGeminiInstructions();
      const agents = "# Preserve Gemini agents\n";
      mkdirSync(dirname(settingsPath), { recursive: true });
      if (registrationFails) writeFileSync(settingsPath, "{ invalid json\n");
      writeFileSync(instructionPath, originalInstructions);
      writeFileSync(agentsPath, agents);

      const failed = spawnSync(
        process.execPath,
        [resolve("dist/cli.js"), "connect", "--host", "gemini"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: homeDir,
            USERPROFILE: homeDir,
            PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
            PRISM_SKILL_SYNC_DISABLED: "false",
            PRISM_SYNALUX_BASE_URL: "http://127.0.0.1:1",
            PRISM_SYNALUX_API_KEY: "",
          },
        },
      );

      expect(failed.status).toBe(1);
      expect(failed.stderr).toMatch(registrationFails
        ? /could not parse config/
        : /Synalux skill synchronization failed/);
      expect(readFileSync(instructionPath, "utf8")).toBe(originalInstructions);
      expect(readFileSync(agentsPath, "utf8")).toBe(agents);
    }
  });

  it("materializes entitled native skills before prism connect exits", async () => {
    const homeDir = makeHome();
    const codexHome = join(homeDir, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    const manifest = freeManifest();
    const server = createServer((request, response) => {
      if (request.url !== "/api/v1/prism/skill-manifest") {
        response.writeHead(404).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(manifest));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
      const result = await runBuiltCli(["connect", "--host", "codex"], {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        CODEX_HOME: codexHome,
        PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
        PRISM_SKILL_SYNC_DISABLED: "false",
        PRISM_SYNALUX_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        PRISM_SYNALUX_API_KEY: "",
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Synalux skills: free tier");
      expect(readFileSync(join(
        homeDir, ".agents", "skills", "prism-startup", "SKILL.md",
      ), "utf8")).toContain("name: prism-startup");
      expect(existsSync(join(
        homeDir, ".agents", "skills", "aba-precision-protocol", "SKILL.md",
      ))).toBe(false);
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  it("delivers native skills and migrates only recognized legacy Claude configuration after a successful snapshot", async () => {
    const homeDir = makeHome();
    const cwd = join(homeDir, "work", "project");
    const codexHome = join(homeDir, ".codex");
    const appData = join(homeDir, "appdata");
    const xdgConfigHome = join(homeDir, "xdg-config");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const claudeSettings = join(homeDir, ".claude", "settings.json");
    const claudeInstructions = join(homeDir, "CLAUDE.md");
    const cursorHooks = join(homeDir, ".cursor", "hooks.json");
    const geminiSettings = join(homeDir, ".gemini", "settings.json");
    const geminiInstructions = join(homeDir, ".gemini", "GEMINI.md");
    const geminiAgents = join(homeDir, ".gemini", "AGENTS.md");
    const codexInstructions = join(codexHome, "AGENTS.md");
    const claudeProjectMcp = join(homeDir, ".mcp.json");
    const legacySyncHook = `${join(homeDir, "prism", "scripts", "sync-skills.sh")} > /dev/null 2>&1`;
    const claudeConfig = {
      hooks: {
        SessionStart: ["user-owned-claude-hook"],
        SessionEnd: [{ matcher: "*", hooks: [{ type: "command", command: legacySyncHook, timeout: 10 }] }],
      },
    };
    const cursorHookSentinel = '{\n  "version": 1, "hooks": { "sessionStart": ["user-owned-cursor-hook"] }\n}\n';
    const geminiConfig = {
      theme: "user-theme",
      hooks: { SessionStart: [{ command: "user-owned-gemini-hook" }] },
    };
    mkdirSync(dirname(claudeSettings), { recursive: true });
    mkdirSync(dirname(cursorHooks), { recursive: true });
    mkdirSync(dirname(geminiSettings), { recursive: true });
    writeFileSync(claudeSettings, `${JSON.stringify(claudeConfig, null, 2)}\n`);
    writeFileSync(
      claudeInstructions,
      legacyClaudeInstructions("PRESERVE THIS CLAUDE RULE\n") + legacyClaudeManagedBlock(),
    );
    writeFileSync(cursorHooks, cursorHookSentinel);
    writeFileSync(geminiSettings, `${JSON.stringify(geminiConfig, null, 2)}\n`);
    writeFileSync(geminiInstructions, legacyGeminiInstructions());
    const geminiAgentsSentinel = "# User-owned Gemini agent rules\n";
    writeFileSync(geminiAgents, geminiAgentsSentinel);
    const codexInstructionsSentinel = "# User-owned Codex rules\n";
    writeFileSync(codexInstructions, codexInstructionsSentinel);
    writeFileSync(claudeProjectMcp, `${JSON.stringify({
      projectSetting: "keep-me",
      mcpServers: {
        "prism-mcp": { command: "npx", args: ["-y", "prism-mcp-server"] },
        other: { command: "other-server" },
      },
    }, null, 2)}\n`);
    const geminiHooksBefore = JSON.stringify(geminiConfig.hooks);

    const manifest = freeManifest();
    const server = createServer((request, response) => {
      if (request.url !== "/api/v1/prism/skill-manifest") {
        response.writeHead(404).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(manifest));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
      const result = await runBuiltCli(["connect", "--all"], {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        APPDATA: appData,
        XDG_CONFIG_HOME: xdgConfigHome,
        CODEX_HOME: codexHome,
        PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
        PRISM_SKILL_SYNC_DISABLED: "false",
        PRISM_SYNALUX_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        PRISM_SYNALUX_API_KEY: "",
      }, cwd);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Claude Code: registered");
      expect(result.stdout).toContain("Claude Desktop: registered");
      expect(result.stdout).toContain("Cursor: registered");
      expect(result.stdout).toContain("Gemini CLI: registered");
      expect(result.stdout).toContain("Codex: registered");
      expect(result.stdout).toContain("removed 1 legacy Prism hook action");
      expect(result.stdout).toContain("removed exact legacy project Prism registration");
      expect(result.stdout).toContain("removed 2 legacy Prism startup section");
      expect(result.stdout).toContain("removed legacy managed startup block from ~/CLAUDE.md");
      expect(result.stdout).toContain("Claude Code: installed hook-free native startup instructions");
      expect(result.stdout).toContain("Gemini CLI: installed hook-free native startup instructions");
      expect(result.stdout).toContain("Codex: installed hook-free native startup instructions");
      expect(result.stdout).toContain("Claude Code: refreshed local-first policy with Sonnet fallback");
      expect(result.stdout).toContain("Gemini CLI: refreshed local-first policy; native agents disabled");
      expect(result.stdout).toContain("Codex: refreshed hard local-first agent limits");

      // Free Codex and Gemini CLI share only the public startup package in the
      // Agent Skills standard root. Cursor receives the same native mirror.
      expect(readFileSync(join(
        homeDir, ".agents", "skills", "prism-startup", "SKILL.md",
      ), "utf8")).toContain("name: prism-startup");
      expect(readFileSync(join(
        homeDir, ".cursor", "skills", "prism-startup", "SKILL.md",
      ), "utf8")).toContain("name: prism-startup");
      // Claude Code has a separate native discovery root and gets a fully
      // Prism-managed copy. Claude Desktop has no local filesystem target.
      expect(readFileSync(join(
        homeDir, ".claude", "skills", "prism-startup", "SKILL.md",
      ), "utf8")).toContain("name: prism-startup");
      for (const nativeRoot of [
        join(homeDir, ".agents", "skills"),
        join(homeDir, ".cursor", "skills"),
        join(homeDir, ".claude", "skills"),
      ]) {
        expect(existsSync(join(nativeRoot, "aba-precision-protocol", "SKILL.md"))).toBe(false);
      }
      const claudeDesktopSkillsDir = process.platform === "darwin"
        ? join(homeDir, "Library", "Application Support", "Claude", "skills")
        : process.platform === "win32"
          ? join(appData, "Claude", "skills")
          : join(xdgConfigHome, "Claude", "skills");
      expect(existsSync(claudeDesktopSkillsDir)).toBe(false);

      const promptRouteHook = {
        type: "command",
        command: `python3 ${join(homeDir, ".claude", "hooks", "prism-route", "on_prompt.py")} --v${PROMPT_ROUTE_HOOK_VERSION}`,
        timeout: 15,
      };
      expect(readConfig(claudeSettings).hooks).toEqual({
        // The user's own SessionStart hook survives; ours is appended after
        // it and fires ONLY on `compact` — the post-compaction protected-floor
        // re-injection (startup/resume already carry it in the bootstrap).
        SessionStart: ["user-owned-claude-hook", { matcher: "compact", hooks: [promptRouteHook] }],
        // Installed by connect AFTER a successful sync — the prism-route
        // mid-session routing hook. A failed or disabled sync must NOT
        // produce this entry; the two tests above pin that.
        UserPromptSubmit: [{ matcher: "*", hooks: [promptRouteHook] }],
      });
      expect(result.stdout).toContain("prism-route hooks installed — prompt routing + post-compaction floor");
      // Codex gets the same hook in its own hooks.json (CODEX_HOME-aware).
      expect(readFileSync(join(codexHome, "hooks.json"), "utf8").replace(/\\+/g, "/")).toContain("prism-route/on_prompt.py");
      expect(readConfig(claudeSettings).env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("sonnet");
      expect(readConfig(claudeProjectMcp)).toEqual({
        projectSetting: "keep-me",
        mcpServers: { other: { command: "other-server" } },
      });
      expect(readFileSync(claudeInstructions, "utf8")).toContain("PRESERVE THIS CLAUDE RULE");
      expect(readFileSync(claudeInstructions, "utf8")).not.toContain('session_load_context(project="prism-mcp")');
      expect(readFileSync(claudeInstructions, "utf8")).not.toContain("prism connect managed: native startup");
      const canonicalClaudeInstructions = readFileSync(join(homeDir, ".claude", "CLAUDE.md"), "utf8");
      expect(canonicalClaudeInstructions).toContain("prism connect managed: native startup");
      expect(canonicalClaudeInstructions).toContain("mcp__prism-mcp__session_bootstrap");
      expect(canonicalClaudeInstructions).toContain("native tool discovery/ToolSearch");
      expect(canonicalClaudeInstructions).toContain("`Prism startup failure` and stop");
      expectVerbatimStartupContract(canonicalClaudeInstructions);
      expectContextRecoveryContract(canonicalClaudeInstructions);
      expectLocalFirstPolicy(canonicalClaudeInstructions);
      expectEvidenceWorkflowPolicy(canonicalClaudeInstructions);
      expect(readFileSync(cursorHooks, "utf8")).toBe(cursorHookSentinel);
      expect(JSON.stringify(readConfig(geminiSettings).hooks)).toBe(geminiHooksBefore);
      expect(readConfig(geminiSettings).experimental.enableAgents).toBe(true);
      const configuredGeminiInstructions = readFileSync(geminiInstructions, "utf8");
      expect(configuredGeminiInstructions).toContain("`session_bootstrap({prompt: \"<verbatim first user message>\"})`, exactly once");
      expect(configuredGeminiInstructions).not.toContain("# Startup — MANDATORY");
      expect(configuredGeminiInstructions).toContain("# Paths\n\n- Keep this user rule.\n");
      expectVerbatimStartupContract(configuredGeminiInstructions);
      expectContextRecoveryContract(configuredGeminiInstructions);
      expectLocalFirstPolicy(configuredGeminiInstructions);
      expectEvidenceWorkflowPolicy(configuredGeminiInstructions);
      expect(readFileSync(geminiAgents, "utf8")).toBe(geminiAgentsSentinel);
      const configuredCodexInstructions = readFileSync(codexInstructions, "utf8");
      expect(configuredCodexInstructions.startsWith(`${codexInstructionsSentinel}\n`)).toBe(true);
      expect(configuredCodexInstructions).toContain("prism connect managed: codex native startup");
      expect(configuredCodexInstructions).toContain("`session_bootstrap({prompt: \"<verbatim first user message>\"})`, exactly once");
      expectVerbatimStartupContract(configuredCodexInstructions);
      expectContextRecoveryContract(configuredCodexInstructions);
      expectLocalFirstPolicy(configuredCodexInstructions);
      expectEvidenceWorkflowPolicy(configuredCodexInstructions);
      expect(readTomlConfig(join(codexHome, "config.toml"))).toMatchObject({
        features: { multi_agent: true },
        agents: {
          max_threads: 1,
          max_depth: 1,
          default_subagent_model: "gpt-5.6-luna",
          default_subagent_reasoning_effort: "low",
        },
      });
      expect(JSON.stringify(readConfig(join(homeDir, ".claude.json")))).not.toMatch(/SessionStart|hooks/i);
      expect(JSON.stringify(readConfig(join(homeDir, ".cursor", "mcp.json")))).not.toMatch(/SessionStart|hooks/i);
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).not.toMatch(/SessionStart|hooks/i);
      expect(configuredCodexInstructions).not.toMatch(/SessionStart|UserPromptSubmit|SessionEnd/);
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  it("migrates the duplicate project registration while keeping legacy hooks when skill sync is disabled", async () => {
    const homeDir = makeHome();
    const cwd = join(homeDir, "work", "project");
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const instructionPath = join(homeDir, "CLAUDE.md");
    const projectMcpPath = join(homeDir, ".mcp.json");
    const command = `${join(homeDir, "prism", "scripts", "sync-skills.sh")} > /dev/null 2>&1`;
    const original = `${JSON.stringify({
      hooks: { SessionStart: [{ matcher: "*", hooks: [{ type: "command", command }] }] },
    }, null, 2)}\n`;
    mkdirSync(dirname(settingsPath), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(settingsPath, original);
    const originalInstructions = legacyClaudeInstructions() + legacyClaudeManagedBlock();
    writeFileSync(instructionPath, originalInstructions);
    writeFileSync(projectMcpPath, `${JSON.stringify({
      mcpServers: {
        "prism-mcp": { command: "npx", args: ["-y", "prism-mcp-server"] },
        other: { command: "other-server" },
      },
    }, null, 2)}\n`);

    const result = await runBuiltCli(["connect", "--host", "claude-code"], {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
      PRISM_SKILL_SYNC_DISABLED: "true",
      PRISM_SYNALUX_API_KEY: "",
    }, cwd);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(settingsPath, "utf8")).toBe(original);
    expect(readFileSync(instructionPath, "utf8")).toBe(originalInstructions);
    expect(existsSync(join(homeDir, ".claude", "CLAUDE.md"))).toBe(false);
    expect(result.stdout).not.toContain("legacy Prism hook");
    expect(result.stdout).toContain("removed exact legacy project Prism registration");
    expect(readConfig(projectMcpPath).mcpServers).toEqual({ other: { command: "other-server" } });
  });

  it("does not configure Gemini startup when native skill synchronization is disabled", async () => {
    const homeDir = makeHome();
    const instructionPath = join(homeDir, ".gemini", "GEMINI.md");
    const agentsPath = join(homeDir, ".gemini", "AGENTS.md");
    const original = legacyGeminiInstructions();
    const agents = "# Preserve Gemini agents\n";
    mkdirSync(dirname(instructionPath), { recursive: true });
    writeFileSync(instructionPath, original);
    writeFileSync(agentsPath, agents);

    const result = await runBuiltCli(["connect", "--host", "gemini"], {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
      PRISM_SKILL_SYNC_DISABLED: "true",
      PRISM_SYNALUX_API_KEY: "",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(instructionPath, "utf8")).toBe(original);
    expect(readFileSync(agentsPath, "utf8")).toBe(agents);
    expect(result.stdout).not.toContain("native startup instructions");
  });

  it("warns and leaves a corrupt ~/.claude/settings.json byte-identical instead of registering the prism-route hooks over it", async () => {
    // A trailing comma is the realistic shape: an operator hand-edited their
    // settings and left the file unparseable. The old ensureRegistered would
    // have treated the parse failure as "no config" and REPLACED the file
    // with a minimal one — wiping their model/env/permissions along with the
    // syntax error. Connect must say so on stdout and touch nothing.
    const homeDir = makeHome();
    const codexHome = join(homeDir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const claudeSettings = join(homeDir, ".claude", "settings.json");
    mkdirSync(dirname(claudeSettings), { recursive: true });
    const corrupt = '{\n  "model": "opus",\n  "env": { "KEEP": "me" },\n}\n';
    writeFileSync(claudeSettings, corrupt);

    const manifest = freeManifest();
    const server = createServer((request, response) => {
      if (request.url !== "/api/v1/prism/skill-manifest") {
        response.writeHead(404).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(manifest));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
      // `--host` targets one host; `--all` is the way to exercise both the
      // Claude and the Codex hook installs in a single run.
      const result = await runBuiltCli(["connect", "--all"], {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        APPDATA: join(homeDir, "appdata"),
        XDG_CONFIG_HOME: join(homeDir, "xdg-config"),
        CODEX_HOME: codexHome,
        PRISM_CONFIG_PATH: join(homeDir, "prism-config.db"),
        PRISM_SKILL_SYNC_DISABLED: "false",
        PRISM_SYNALUX_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        PRISM_SYNALUX_API_KEY: "",
      });

      expect(result.stdout).toContain(
        `⚠ claude: ${claudeSettings} is not valid JSON — prism-route hooks NOT registered; fix the file and re-run prism connect`,
      );
      expect(result.stdout).not.toContain("claude: prism-route hooks installed");
      expect(readFileSync(claudeSettings, "utf8")).toBe(corrupt);
      // The other host is independent: its hooks still land.
      expect(readFileSync(join(codexHome, "hooks.json"), "utf8").replace(/\\+/g, "/")).toContain("prism-route/on_prompt.py");
      // And connect as a whole fails loudly on the same file rather than
      // reporting success around it — the legacy-hook migration that follows
      // refuses to guess at an unparseable settings file.
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Could not parse Claude hook settings");
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});

// ── Agent-policy regressions ─────────────────────────────────────────────
describe("prism connect — economy subagent policy", () => {
  it("pins Gemini to its speed tier, from the packaged defaults", () => {
    // gemini-cli passes model names through to the API (its ALLOWED_MODELS list only gates speech binaries), so a name's absence from
    // the CLI bundle proves nothing; the packaged value is the confirmed one.
    const defaults = JSON.parse(readFileSync(resolve(process.cwd(), "config/local-defaults.json"), "utf8"));
    expect(defaults.managed_hosts.gemini_economy_subagent).toBe("gemini-3.6-flash");
    const src = readFileSync(resolve(process.cwd(), "src/connect.ts"), "utf8");
    expect(src).toMatch(/GEMINI_ECONOMY_SUBAGENT_MODEL\s*=\s*\(\): string => localDefaults\(\)\.managed_hosts\.gemini_economy_subagent/);
  });

  it("does not force subagents back on for a user who disabled them", () => {
    // Prism used to force enableAgents=false every run. Flipping that to an
    // unconditional `true` repeats the mistake in the more intrusive
    // direction. Enable only when the key is absent.
    const src = readFileSync(resolve(process.cwd(), "src/connect.ts"), "utf8");
    expect(src).toMatch(/userDisabledDeliberately/);
    expect(src, "must be conditional, never a bare assignment")
      .toMatch(/if \(!userDisabledDeliberately\) experimental\.enableAgents = true/);
  });

  it("bounds Codex to one subagent, matching the policy's own wording", () => {
    const src = readFileSync(resolve(process.cwd(), "src/connect.ts"), "utf8");
    const block = src.split("CODEX_LOCAL_FIRST_POLICY = {")[1]?.slice(0, 600) ?? "";
    expect(block).toMatch(/max_threads:\s*1/);   // "at most one"
    expect(block).toMatch(/max_depth:\s*1/);     // "no nesting"
  });


  // ── Project-scoped Claude registrations ─────────────────────────
  // ~/.claude.json can carry several prism-mcp registrations — the top-level
  // one plus project-scoped entries under projects["<dir>"]. `--refresh` must
  // converge all of them, or sessions started in those directories keep
  // launching a stale server path forever.
  describe("project-scoped Claude entries", () => {
    function seedThreeRegistrations(homeDir: string, stalePath: string) {
      const path = configPath(homeDir, "claude-code");
      const managed = (extra: Record<string, unknown> = {}) => ({
        command: "/old/node",
        args: [stalePath],
        env: { PRISM_INSTANCE: "prism-mcp", PRISM_STORAGE: "auto" },
        ...extra,
      });
      writeFileSync(path, JSON.stringify({
        mcpServers: { "prism-mcp": managed({ type: "stdio" }) },
        projects: {
          "/Users/dev": { mcpServers: { "prism-mcp": managed({ autoSearch: true }) } },
          "/Users/dev/Scripts": { mcpServers: { "prism-mcp": managed() } },
          "/Users/dev/other": { mcpServers: { custom: { command: "x" } } },
        },
      }, null, 2));
      return path;
    }

    const base = (homeDir: string) => ({
      hosts: ["claude-code"] as ConnectHostName[],
      homeDir,
      platform: "darwin" as const,
      serverPath: "/pkg/dist/server.js",
      nodePath: "/usr/bin/node",
      env: {},
    });

    it("--refresh converges EVERY Prism-managed registration, not just the top-level one", () => {
      const homeDir = makeHome();
      const path = seedThreeRegistrations(homeDir, "/stale/dist/server.js");

      const result = connectHosts({ ...base(homeDir), refresh: true });

      expect(result.results[0].status).toBe("refreshed");
      const config = readConfig(path);
      expect(config.mcpServers["prism-mcp"].args).toEqual(["/pkg/dist/server.js"]);
      expect(config.projects["/Users/dev"].mcpServers["prism-mcp"].args).toEqual(["/pkg/dist/server.js"]);
      expect(config.projects["/Users/dev/Scripts"].mcpServers["prism-mcp"].args).toEqual(["/pkg/dist/server.js"]);
      // Per-entry extras survive the refresh.
      expect(config.projects["/Users/dev"].mcpServers["prism-mcp"].autoSearch).toBe(true);
    });

    it("refreshes project entries even when the top-level entry is already current", () => {
      const homeDir = makeHome();
      const path = configPath(homeDir, "claude-code");
      connectHosts(base(homeDir));                       // writes a current top-level entry
      const current = readConfig(path);
      current.projects = {
        "/Users/dev": {
          mcpServers: {
            "prism-mcp": {
              command: "/old/node",
              args: ["/stale/dist/server.js"],
              env: { PRISM_INSTANCE: "prism-mcp" },
            },
          },
        },
      };
      writeFileSync(path, JSON.stringify(current, null, 2));

      const result = connectHosts({ ...base(homeDir), refresh: true });

      expect(result.results[0].status).toBe("refreshed");
      expect(readConfig(path).projects["/Users/dev"].mcpServers["prism-mcp"].args)
        .toEqual(["/pkg/dist/server.js"]);
    });

    it("never touches a project entry that Prism did not create", () => {
      const homeDir = makeHome();
      const path = configPath(homeDir, "claude-code");
      writeFileSync(path, JSON.stringify({
        mcpServers: { "prism-mcp": { command: "/old/node", args: ["/stale/dist/server.js"], env: { PRISM_INSTANCE: "prism-mcp" } } },
        projects: {
          "/Users/dev": { mcpServers: { "prism-mcp": { command: "hand-rolled", args: ["/my/server.js"] } } },
        },
      }, null, 2));

      connectHosts({ ...base(homeDir), refresh: true });

      const entry = readConfig(path).projects["/Users/dev"].mcpServers["prism-mcp"];
      expect(entry.command).toBe("hand-rolled");
      expect(entry.args).toEqual(["/my/server.js"]);
    });

    it("dry run reports the project entries and writes nothing", () => {
      const homeDir = makeHome();
      const path = seedThreeRegistrations(homeDir, "/stale/dist/server.js");
      const before = readFileSync(path, "utf8");

      const preview = connectHosts({ ...base(homeDir), refresh: true, dryRun: true });

      expect(preview.results[0].status).toBe("would-refresh");
      expect(preview.results[0].message ?? "").toMatch(/2 project-scoped/);
      expect(readFileSync(path, "utf8")).toBe(before);
    });


    it("converges project entries even when the TOP-LEVEL entry is hand-rolled", () => {
      // An operator who hand-edited
      // the top-level entry (no PRISM_INSTANCE, so Prism must not touch it)
      // could still have Prism-created project entries pinned to a stale path.
      // Leaving those behind because the top-level is off-limits would strand
      // exactly the directories this change exists to reach.
      const homeDir = makeHome();
      const path = configPath(homeDir, "claude-code");
      writeFileSync(path, JSON.stringify({
        mcpServers: { "prism-mcp": { command: "hand-rolled", args: ["/my/server.js"] } },
        projects: {
          "/Users/dev": {
            mcpServers: {
              "prism-mcp": {
                command: "/old/node",
                args: ["/stale/dist/server.js"],
                env: { PRISM_INSTANCE: "prism-mcp" },
              },
            },
          },
        },
      }, null, 2));

      const result = connectHosts({ ...base(homeDir), refresh: true });

      const config = readConfig(path);
      expect(config.mcpServers["prism-mcp"].command).toBe("hand-rolled");   // untouched
      expect(config.projects["/Users/dev"].mcpServers["prism-mcp"].args).toEqual(["/pkg/dist/server.js"]);
      expect(result.results[0].message ?? "").toMatch(/left untouched/);
      expect(result.results[0].message ?? "").toMatch(/1 project-scoped entry/);
    });

    it("the operator SEES the project-scoped detail — the message must reach stdout", () => {
      // Caught in pre-merge review: the writer reported "also refreshed 2
      // project-scoped entries" on the result while the CLI printed canned
      // per-status text, so the convergence this change exists to perform was
      // invisible to the person running the command.
      const line = connectResultLine({
        host: "claude-code", label: "Claude Code", path: "/home/.claude.json",
        status: "refreshed", startupCompatible: true,
        message: "also refreshed 2 project-scoped entries",
      } as any);
      expect(line).toContain("2 project-scoped entries");
      expect(line).toContain("Claude Code");
    });

    it("without --refresh, project entries are left alone", () => {
      const homeDir = makeHome();
      const path = seedThreeRegistrations(homeDir, "/stale/dist/server.js");
      const before = readFileSync(path, "utf8");

      connectHosts(base(homeDir));

      expect(readFileSync(path, "utf8")).toBe(before);
    });
  });

  it("validates the Codex write against the declaration, not a literal", () => {
    // The validator hardcoded `multi_agent === false`, so it rejected any
    // policy change rather than verifying the write matched the policy.
    const src = readFileSync(resolve(process.cwd(), "src/connect.ts"), "utf8");
    expect(src).not.toMatch(/isDeepStrictEqual\(parsedFeatures\.multi_agent, false\)/);
    expect(src).toMatch(/Object\.entries\(CODEX_LOCAL_FIRST_POLICY\.features\)/);
  });
});

it.each([
  ['codex'],
  ['claude-code'],
])('offline default local registration with %s', (host) => {
  const home = makeHome();

  // Create CODEX_HOME directory for codex host
  if (host === 'codex') {
    mkdirSync(join(home, '.codex'), { recursive: true });
  }

  const fetchBlocker = `data:text/javascript,${encodeURIComponent(
    'globalThis.fetch=async()=>{throw new TypeError("fetch failed")}',
  )}`;

  const result = spawnSync(process.execPath, [
    '--import', fetchBlocker,
    resolve('dist/cli.js'),
    'connect',
    '--host', host,
    '--no-self-update',
    '--no-models',
  ], {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, '.codex'),
      PRISM_CONFIG_PATH: join(home, 'prism-config.json'),
      PRISM_SKILL_SYNC_DISABLED: 'false',
    },
  });

  expect(result.status).toBe(0);

  const stderr = result.stderr.toString();
  expect(stderr).toMatch(/local MCP registration/i);
  expect(stderr).toMatch(/not updated/i);
  const agentPath = host === 'codex' ? join(home, '.codex', 'AGENTS.md') : join(home, '.claude', 'CLAUDE.md');
  expect(readFileSync(agentPath, 'utf-8')).toContain('prism_app_check');

  // Verify the registration file was created
  if (host === 'claude-code') {
    expect(existsSync(join(home, '.claude.json'))).toBe(true);
  } else {
    expect(existsSync(join(home, '.codex', 'config.toml'))).toBe(true);
  }
});
