import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { FACTORY_HOST_POLICY_LINES } from "./darkfactory/hostPolicy.js";
import { CONTEXT_RECOVERY_POLICY_LINES } from "./contextRecoveryPolicy.js";
import { EVIDENCE_WORKFLOW_POLICY_LINES } from "./evidenceWorkflowPolicy.js";
import { LOCAL_FIRST_POLICY_ID, LOCAL_FIRST_POLICY_LINES } from "./localFirstPolicy.js";
import { HOST_IMAGE_ROUTING_GUIDANCE } from "./tools/hostImageRouting.js";
import { localDefaults } from "./utils/localDefaults.js";

export const CONNECT_HOSTS = [
  "claude-code",
  "claude-desktop",
  "cursor",
  "gemini",
  "codex",
] as const;

export type ConnectHostName = (typeof CONNECT_HOSTS)[number];
export type ConnectStatus =
  | "registered"
  | "would-register"
  | "refreshed"
  | "would-refresh"
  | "existing"
  | "error";

export interface ConnectResult {
  host: ConnectHostName;
  label: string;
  path: string;
  status: ConnectStatus;
  /** True only when this registration can honor the current bootstrap contract. */
  startupCompatible: boolean;
  message?: string;
}

export interface ConnectSummary {
  results: ConnectResult[];
  usedApiKey: boolean;
  serverPath: string;
  installationReceiptPath?: string;
}

export interface InstallationReceipt {
  schema_version: 1;
  owner: "prism-connect";
  node_path: string;
  cli_path: string;
  server_path: string;
  package_version: string;
}

export interface LegacyHookMigration {
  path: string;
  status: "unchanged" | "would-remove" | "removed";
  removed: number;
}

export interface LegacyInstructionMigration {
  path: string;
  status: "unchanged" | "would-remove" | "removed";
  removed: number;
}

export interface LegacyProjectMcpMigration {
  path: string;
  status: "unchanged" | "would-remove" | "removed";
  removed: number;
}

export interface NativeStartupConfiguration {
  path: string;
  status: "unchanged" | "would-install" | "would-refresh" | "installed" | "refreshed" | "unmanaged";
}

export type NativeAgentPolicyConfiguration = NativeStartupConfiguration;

export interface ConnectOptions {
  all?: boolean;
  dryRun?: boolean;
  refresh?: boolean;
  hosts?: ConnectHostName[];
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathEnv?: string;
  serverPath?: string;
  nodePath?: string;
  cliPath?: string;
  packageVersion?: string;
  /** Test seam for simulating a host write immediately before commit. */
  beforeCommit?: (path: string) => void;
  /** Test seam for simulating a receipt write race. */
  beforeReceiptCommit?: (path: string) => void;
}

interface HostDefinition {
  name: ConnectHostName;
  label: string;
  format: "json" | "codex-toml";
  configPath: string;
  /** Additional host-owned config paths that use the same JSON MCP schema. */
  additionalConfigPaths?: string[];
  detectionPaths: string[];
  executables: string[];
  configurationError?: string;
}

type JsonObject = Record<string, unknown>;

const HOST_ALIASES: Record<string, ConnectHostName> = {
  "claude-code": "claude-code",
  claude: "claude-code",
  code: "claude-code",
  "claude-desktop": "claude-desktop",
  desktop: "claude-desktop",
  cursor: "cursor",
  gemini: "gemini",
  "gemini-cli": "gemini",
  codex: "codex",
  "codex-cli": "codex",
};

const CODEX_MANAGED_START = "# >>> prism connect managed: prism-mcp";
const CODEX_MANAGED_END = "# <<< prism connect managed: prism-mcp";
const CLAUDE_STARTUP_MANAGED_START = "<!-- >>> prism connect managed: native startup -->";
const CLAUDE_STARTUP_MANAGED_END = "<!-- <<< prism connect managed: native startup -->";
const GEMINI_STARTUP_MANAGED_START = "<!-- >>> prism connect managed: native startup -->";
const GEMINI_STARTUP_MANAGED_END = "<!-- <<< prism connect managed: native startup -->";
const CODEX_STARTUP_MANAGED_START = "<!-- >>> prism connect managed: codex native startup -->";
const CODEX_STARTUP_MANAGED_END = "<!-- <<< prism connect managed: codex native startup -->";
const HOST_IMAGE_POLICY_LINES = ["## Prism image generation", HOST_IMAGE_ROUTING_GUIDANCE] as const;
const CODEX_STARTUP_BODY = [
  "## Prism session startup",
  "On the first user turn of every conversation, including a greeting, your first action must be",
  "`session_bootstrap({prompt: \"<verbatim first user message>\"})`, exactly once — the prompt is what makes",
  "prompt-keyword skill routing fire on turn one (matched on-device; the prompt is never transmitted).",
  "Pass `{}` only when there is no user message. Emit no",
  "preamble. Print the complete tool result verbatim as the",
  "entire first-turn startup display, before any optional answer. Do not summarize, paraphrase, rename headings,",
  "reformat, or omit any returned section. Preserve its order and line content. For a greeting-only prompt, stop",
  "after the verbatim startup display. If `session_bootstrap` is deferred, use native tool discovery to load that",
  "exact tool, then invoke it. Do not use shell commands, file reads, subagents, or unrelated tool inspection as",
  "a substitute, and do not use `session_load_context` in place of it. If discovery or invocation fails, report",
  "`Prism startup failure` and stop. Reuse the `conversation_id` returned on the `<prism_session />` line for every",
  "session_save_ledger, session_save_handoff, and session_detect_drift call in this conversation. This hook-free",
  "block is managed by `prism connect`; do not edit it manually.",
  "",
  ...CONTEXT_RECOVERY_POLICY_LINES,
  "",
  ...FACTORY_HOST_POLICY_LINES,
  "",
  ...LOCAL_FIRST_POLICY_LINES,
  "For mobile or desktop tests on a trusted local HTTP app, after startup prefer prism_app_check: when its schema has check_id send only origin (no path) and config, otherwise send origin, config and spec.steps starting with goto, then replay with compare_to for a retest under normal approvals.",
  "",
  ...EVIDENCE_WORKFLOW_POLICY_LINES,
  "",
  ...HOST_IMAGE_POLICY_LINES,
] as const;
const CONNECT_STORAGE_BACKENDS = ["auto", "local", "synalux", "supabase"] as const;
const LEGACY_CLAUDE_PROJECT_PRISM_ENTRY = {
  command: "npx",
  args: ["-y", "prism-mcp-server"],
};
const INSTALLATION_RECEIPT_SCHEMA_VERSION = 1;
const INSTALLATION_RECEIPT_OWNER = "prism-connect";
/**
 * Economy subagent model per host.
 *
 * The local-first policy already permits exactly this — "a host-native subagent
 * is a last resort: at most one, no nesting, using the configured economy
 * model" — but only Claude was configured that way. Gemini and Codex banned
 * subagents outright, which is stricter than the policy Prism publishes.
 *
 * The stated reason for Gemini was "native/remote subagents". That does not
 * survive checking: Gemini CLI subagents execute locally, in-process, with
 * optional local container sandboxes. The model is remote, which is equally
 * true of Claude and Codex. There was no egress difference to justify the
 * asymmetry.
 *
 * Cursor is deliberately absent. Its Background Agents really do run in remote
 * cloud sandboxes with repository access — a different risk class — and no
 * subagent-model setting was found for it.
 */
const CLAUDE_FALLBACK_SUBAGENT_MODEL = "sonnet";
/** The managed Codex host's economy subagent model (config/local-defaults.json). */
const CODEX_ECONOMY_SUBAGENT_MODEL = (): string => localDefaults().managed_hosts.codex_economy_subagent;
/** The managed Gemini host's economy subagent model (config/local-defaults.json). */
const GEMINI_ECONOMY_SUBAGENT_MODEL = (): string => localDefaults().managed_hosts.gemini_economy_subagent;

const CODEX_LOCAL_FIRST_POLICY = {
  features: {
    // Subagents permitted, but bounded: the ceiling below is what keeps this
    // from becoming fan-out. Previously false, which contradicted the policy.
    multi_agent: true,
  },
  agents: {
    max_threads: 1,          // "at most one" — was 2
    max_depth: 1,            // "no nesting"
    default_subagent_model: CODEX_ECONOMY_SUBAGENT_MODEL(),
    default_subagent_reasoning_effort: "low",
    job_max_runtime_seconds: 900,
  },
} as const;
const CODEX_POLICY_MARKER_PREFIX = "# >>> prism connect managed: local-first";
const CODEX_POLICY_MARKER_SUFFIX = "# <<< prism connect managed: local-first";

interface RegularTextSnapshot {
  text: string;
  writePath: string;
  symlinkPath?: string;
}

/**
 * Read a host-owned text file through one descriptor, then verify that the
 * pathname still identifies that same regular file. This prevents a path from
 * being swapped between a metadata check and the read while retaining Prism's
 * documented support for symlinked dotfiles.
 */
function readRegularTextSnapshot(
  filePath: string,
  allowSymlink = true,
): RegularTextSnapshot {
  const nonBlocking = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
  const noFollow = !allowSymlink && typeof constants.O_NOFOLLOW === "number"
    ? constants.O_NOFOLLOW
    : 0;
  let descriptor: number;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | nonBlocking | noFollow);
  } catch (error) {
    // A dangling symlink is an existing, unsafe entry rather than an absent
    // config. Detect it only after the descriptor open failed, so this probe
    // cannot become a check-then-read race.
    if (isErrno(error, "ENOENT")) {
      let pathInfo: ReturnType<typeof lstatSync> | undefined;
      try {
        pathInfo = lstatSync(filePath);
      } catch (probeError) {
        if (!isErrno(probeError, "ENOENT")) throw probeError;
      }
      if (pathInfo?.isSymbolicLink()) {
        throw new Error(`symlink target is unavailable: ${filePath}`);
      }
    }
    throw error;
  }

  try {
    const openedInfo = fstatSync(descriptor);
    if (!openedInfo.isFile()) throw new Error("target is not a regular file");

    const pathInfo = lstatSync(filePath);
    let writePath = filePath;
    let symlinkPath: string | undefined;
    if (pathInfo.isSymbolicLink()) {
      if (!allowSymlink) throw new Error("symlink is not allowed");
      writePath = realpathSync(filePath);
      symlinkPath = filePath;
    } else if (!pathInfo.isFile()) {
      throw new Error("target is not a regular file");
    }

    const currentInfo = statSync(writePath);
    if (!currentInfo.isFile()
      || currentInfo.dev !== openedInfo.dev
      || currentInfo.ino !== openedInfo.ino) {
      throw new Error("file changed while Prism was opening it; retry");
    }

    return {
      text: readFileSync(descriptor, "utf8"),
      writePath,
      symlinkPath,
    };
  } finally {
    closeSync(descriptor);
  }
}

export function normalizeHostName(value: string): ConnectHostName {
  const normalized = value.trim().toLowerCase();
  const host = HOST_ALIASES[normalized];
  if (!host) {
    throw new Error(
      `Unsupported host "${value}". Choose one of: ${CONNECT_HOSTS.join(", ")}`,
    );
  }
  return host;
}

export function resolveInstalledServerPath(moduleUrl = import.meta.url): string {
  const manifestPath = fileURLToPath(new URL("../package.json", moduleUrl));
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Cannot read Prism package manifest at ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isJsonObject(manifest) || typeof manifest.main !== "string" || !manifest.main.trim()) {
    throw new Error(`Prism package manifest has no valid "main" entry: ${manifestPath}`);
  }

  const serverPath = resolve(dirname(manifestPath), manifest.main);
  if (!existsSync(serverPath)) {
    throw new Error(`Prism server entrypoint was not found: ${serverPath}. Run npm run build first.`);
  }
  return realpathSync(serverPath);
}

function resolveInstalledPackageVersion(moduleUrl = import.meta.url): string {
  const manifestPath = fileURLToPath(new URL("../package.json", moduleUrl));
  try {
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (isJsonObject(manifest) && typeof manifest.version === "string" && manifest.version.trim()) {
      return manifest.version;
    }
  } catch (error) {
    throw new Error(`Cannot read Prism package version at ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  throw new Error(`Prism package manifest has no valid "version" entry: ${manifestPath}`);
}

export function connectHosts(options: ConnectOptions = {}): ConnectSummary {
  if (options.all && options.hosts?.length) {
    throw new Error("Use either --all or --host, not both.");
  }

  const homeDir = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const serverPath = options.serverPath ?? resolveInstalledServerPath();
  const nodePath = options.nodePath ?? process.execPath;
  const definitions = getHostDefinitions(homeDir, platform, env, options.homeDir === undefined);
  const pathEnv = options.pathEnv ?? env.PATH ?? "";

  let selected: HostDefinition[];
  if (options.hosts?.length) {
    const requested = new Set(options.hosts);
    selected = definitions.filter((definition) => requested.has(definition.name));
    const unavailable = options.hosts.filter(
      (host) => !selected.some((definition) => definition.name === host),
    );
    if (unavailable.length > 0) {
      throw new Error(`${unavailable.join(", ")} is not supported on ${platform}`);
    }
  } else if (options.all) {
    selected = definitions;
  } else {
    selected = definitions.filter((definition) => isHostDetected(definition, platform, pathEnv));
  }

  const entry = buildMcpEntry(nodePath, serverPath, env);
  const results = selected.map((definition) => registerHost(
    definition,
    entry,
    !!options.dryRun,
    !!options.refresh,
    options.beforeCommit,
  ));
  let installationReceiptPath: string | undefined;
  if (!options.dryRun && results.some((item) => item.status !== "error" && item.startupCompatible)) {
    const pathApi = platform === "win32" ? win32Path : { dirname, join, isAbsolute, resolve };
    const absoluteNodePath = pathApi.isAbsolute(nodePath) ? nodePath : pathApi.resolve(nodePath);
    const absoluteServerPath = pathApi.isAbsolute(serverPath) ? serverPath : pathApi.resolve(serverPath);
    const rawCliPath = options.cliPath ?? pathApi.join(pathApi.dirname(absoluteServerPath), "cli.js");
    const absoluteCliPath = pathApi.isAbsolute(rawCliPath) ? rawCliPath : pathApi.resolve(rawCliPath);
    installationReceiptPath = writeInstallationReceipt(homeDir, {
      schema_version: INSTALLATION_RECEIPT_SCHEMA_VERSION,
      owner: INSTALLATION_RECEIPT_OWNER,
      node_path: absoluteNodePath,
      cli_path: absoluteCliPath,
      server_path: absoluteServerPath,
      package_version: options.packageVersion ?? resolveInstalledPackageVersion(),
    }, options.beforeReceiptCommit);
  }
  return {
    results,
    usedApiKey: typeof env.PRISM_SYNALUX_API_KEY === "string" && env.PRISM_SYNALUX_API_KEY.length > 0,
    serverPath,
    installationReceiptPath,
  };
}

/** Write the Prism-owned GUI discovery receipt without following symlinks. */
export function writeInstallationReceipt(
  homeDir: string,
  receipt: InstallationReceipt,
  beforeCommit?: (path: string) => void,
): string {
  if (!isAbsolute(resolve(homeDir))) throw new Error("Prism installation receipt home must resolve absolutely");
  for (const [key, value] of Object.entries(receipt)) {
    if (key.endsWith("_path") && (typeof value !== "string" || (!isAbsolute(value) && !win32Path.isAbsolute(value)))) {
      throw new Error(`Prism installation receipt ${key} must be absolute`);
    }
  }
  const directory = join(resolve(homeDir), ".prism-mcp");
  const receiptPath = join(directory, "installation.json");
  try {
    const directoryInfo = lstatSync(directory);
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
      throw new Error("receipt directory must be a real directory");
    }
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      throw new Error(`Could not secure Prism installation receipt directory: ${error instanceof Error ? error.message : String(error)}`);
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const directoryInfo = lstatSync(directory);
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
      throw new Error("Could not secure Prism installation receipt directory");
    }
  }

  let originalText: string | undefined;
  try {
    originalText = readRegularTextSnapshot(receiptPath, false).text;
    const current: unknown = JSON.parse(originalText);
    if (!isJsonObject(current)
      || current.schema_version !== INSTALLATION_RECEIPT_SCHEMA_VERSION
      || current.owner !== INSTALLATION_RECEIPT_OWNER) {
      throw new Error("existing receipt is not owned by prism-connect");
    }
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      throw new Error(`Could not inspect Prism installation receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  writeTextAtomically(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, originalText, beforeCommit);
  return receiptPath;
}

/**
 * Remove the exact project-scoped registration written by Prism's former
 * `npx -y prism-mcp-server` setup. Claude Code resolves the nearest ancestor
 * `.mcp.json`, so a stale entry there can shadow the native user registration.
 * Custom Prism commands, arguments, environment, and unrelated servers remain
 * untouched.
 */
export function migrateLegacyClaudeProjectMcp(
  homeDir = homedir(),
  cwd = process.cwd(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
): LegacyProjectMcpMigration {
  let resolvedHome: string;
  let resolvedCwd: string;
  try {
    resolvedHome = realpathSync(resolve(homeDir));
    resolvedCwd = realpathSync(resolve(cwd));
  } catch (error) {
    throw new Error(`Could not resolve Claude project MCP search path: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fallbackPath = join(resolvedHome, ".mcp.json");
  if (!isPathWithin(resolvedCwd, resolvedHome)) {
    return { path: fallbackPath, status: "unchanged", removed: 0 };
  }

  let configPath: string | undefined;
  for (let directory = resolvedCwd; ; directory = dirname(directory)) {
    const candidate = join(directory, ".mcp.json");
    try {
      lstatSync(candidate);
      configPath = candidate;
      break;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) {
        throw new Error(`Could not inspect Claude project MCP config: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (directory === resolvedHome) break;
  }

  if (!configPath) return { path: fallbackPath, status: "unchanged", removed: 0 };

  let writePath = configPath;
  let symlinkPath: string | undefined;
  let originalText: string;
  try {
    const snapshot = readRegularTextSnapshot(configPath);
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    throw new Error(`Could not inspect Claude project MCP config: ${error instanceof Error ? error.message : String(error)}`);
  }

  let config: JsonObject;
  try {
    const parsed: unknown = JSON.parse(originalText);
    if (!isJsonObject(parsed)) throw new Error("top-level JSON value must be an object");
    config = parsed;
  } catch (error) {
    throw new Error(`Could not parse Claude project MCP config: ${error instanceof Error ? error.message : String(error)}`);
  }

  const currentServers = config.mcpServers;
  if (currentServers === undefined) {
    return { path: configPath, status: "unchanged", removed: 0 };
  }
  if (!isJsonObject(currentServers)) {
    throw new Error('Could not inspect Claude project MCP config: "mcpServers" must be a JSON object');
  }
  if (!Object.prototype.hasOwnProperty.call(currentServers, "prism-mcp")
    || !isDeepStrictEqual(currentServers["prism-mcp"], LEGACY_CLAUDE_PROJECT_PRISM_ENTRY)) {
    return { path: configPath, status: "unchanged", removed: 0 };
  }

  delete currentServers["prism-mcp"];
  if (dryRun) return { path: configPath, status: "would-remove", removed: 1 };

  writeTextAtomically(
    writePath,
    `${JSON.stringify(config, null, 2)}\n`,
    originalText,
    beforeCommit,
    symlinkPath,
  );
  return { path: configPath, status: "removed", removed: 1 };
}

function legacyClaudeHookTuples(homeDir: string): Set<string> {
  const hooksDir = join(homeDir, ".claude", "hooks");
  const syncSkills = `${join(homeDir, "prism", "scripts", "sync-skills.sh")} > /dev/null 2>&1`;
  const loadMatcher = "session_load_context|mcp__prism-mcp__session_load_context";
  const driftMatcher = "session_detect_drift|mcp__prism-mcp__session_detect_drift|session_save_ledger|mcp__prism-mcp__session_save_ledger";
  const stop = "python3 -c \"import json; print(json.dumps({'continue': True, 'suppressOutput': True, 'systemMessage': 'MANDATORY END WORKFLOW: 1) Call mcp__prism-mcp__session_save_ledger with project and summary. 2) Call mcp__prism-mcp__session_save_handoff with expected_version set to the loaded version.'}))\"";
  const tuple = (event: string, matcher: string, command: string) =>
    JSON.stringify([event, matcher, "command", command]);
  return new Set([
    tuple("SessionStart", "*", `python3 ${join(hooksDir, "prism-startup", "init.py")}`),
    tuple("SessionStart", "*", syncSkills),
    tuple("UserPromptSubmit", "*", `python3 ${join(hooksDir, "prism-startup", "guard_on_submit.py")}`),
    tuple("UserPromptSubmit", "*", join(hooksDir, "prism-startup", "maybe_sync_skills.sh")),
    tuple("PostToolUse", loadMatcher, `python3 ${join(hooksDir, "prism-startup", "mark_loaded.py")}`),
    tuple("PostToolUse", driftMatcher, `python3 ${join(hooksDir, "drift-detection", "reset_timer.py")}`),
    tuple("PostToolUseFailure", loadMatcher, `python3 ${join(hooksDir, "prism-startup", "record_retry.py")}`),
    tuple("SessionEnd", "*", `python3 ${join(hooksDir, "prism-startup", "cleanup.py")}`),
    tuple("SessionEnd", "*", syncSkills),
    tuple("Stop", "*", stop),
  ]);
}

/**
 * Remove only the exact Claude lifecycle hooks installed by Prism's legacy
 * bootstrap script. Native skills and server-side drift reminders now own the
 * same behavior; unrelated and near-match user hooks must remain untouched.
 */
export function migrateLegacyClaudeHooks(
  homeDir = homedir(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
): LegacyHookMigration {
  const configPath = join(homeDir, ".claude", "settings.json");
  let writePath = configPath;
  let symlinkPath: string | undefined;
  let originalText: string;

  try {
    const snapshot = readRegularTextSnapshot(configPath);
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { path: configPath, status: "unchanged", removed: 0 };
    throw new Error(`Could not inspect Claude hook settings: ${error instanceof Error ? error.message : String(error)}`);
  }

  let config: JsonObject;
  try {
    const parsed: unknown = JSON.parse(originalText);
    if (!isJsonObject(parsed)) throw new Error("top-level JSON value must be an object");
    config = parsed;
  } catch (error) {
    throw new Error(`Could not parse Claude hook settings: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!isJsonObject(config.hooks)) return { path: configPath, status: "unchanged", removed: 0 };
  const legacyTuples = legacyClaudeHookTuples(homeDir);
  const nextEvents: JsonObject = {};
  let removed = 0;

  for (const [event, groups] of Object.entries(config.hooks)) {
    if (!Array.isArray(groups)) {
      nextEvents[event] = groups;
      continue;
    }
    const nextGroups: unknown[] = [];
    for (const group of groups) {
      if (!isJsonObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }
      let removedFromGroup = 0;
      const nextHooks = group.hooks.filter((hook) => {
        const owned = isJsonObject(hook)
          && hook.type === "command"
          && typeof hook.command === "string"
          && legacyTuples.has(JSON.stringify([event, group.matcher, hook.type, hook.command]));
        if (owned) removedFromGroup += 1;
        return !owned;
      });
      removed += removedFromGroup;
      if (removedFromGroup === 0) nextGroups.push(group);
      else if (nextHooks.length > 0) nextGroups.push({ ...group, hooks: nextHooks });
    }
    if (nextGroups.length > 0) nextEvents[event] = nextGroups;
  }

  if (removed === 0) return { path: configPath, status: "unchanged", removed: 0 };
  if (Object.keys(nextEvents).length > 0) config.hooks = nextEvents;
  else delete config.hooks;
  if (dryRun) return { path: configPath, status: "would-remove", removed };

  writeTextAtomically(
    writePath,
    `${JSON.stringify(config, null, 2)}\n`,
    originalText,
    beforeCommit,
    symlinkPath,
  );
  return { path: configPath, status: "removed", removed };
}

/**
 * Remove the legacy Prism-only startup sections from ~/CLAUDE.md. The rest of
 * the developer's global instructions remain byte-for-byte unchanged. Native
 * skill and MCP metadata now own first-turn bootstrap selection.
 */
export function migrateLegacyClaudeInstructions(
  homeDir = homedir(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
): LegacyInstructionMigration {
  const instructionPath = join(homeDir, "CLAUDE.md");
  let writePath = instructionPath;
  let symlinkPath: string | undefined;
  let originalText: string;
  let instructionEntryExists = false;

  try {
    const snapshot = readRegularTextSnapshot(instructionPath);
    instructionEntryExists = true;
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (!instructionEntryExists && isErrno(error, "ENOENT")) {
      return { path: instructionPath, status: "unchanged", removed: 0 };
    }
    throw new Error(`Could not inspect Claude instructions: ${error instanceof Error ? error.message : String(error)}`);
  }

  const stepOne = findExactLineRanges(
    originalText,
    "## STEP 1: Auto-Load Prism Memory (MUST BE YOUR FIRST ACTION — NO EXCEPTIONS)",
  );
  const hardGates = findExactLineRanges(
    originalText,
    "## HARD BEHAVIORAL GATES — SUPERSEDE ALL OTHER INSTRUCTIONS",
  );
  if (stepOne.length !== 1 || hardGates.length !== 1 || hardGates[0].start <= stepOne[0].start) {
    return { path: instructionPath, status: "unchanged", removed: 0 };
  }

  const legacyBlock = originalText.slice(stepOne[0].start, hardGates[0].start);
  const signatures = [
    'mcp__prism-mcp__session_load_context(project="prism-mcp")',
    "## STEP 2: Display Startup Block (ONLY AFTER STEP 1 COMPLETES)",
    "Use the `[📜 SKILL: ...]` blocks returned by session_load_context to build the display:",
  ];
  if (!signatures.every((signature) => legacyBlock.includes(signature))) {
    return { path: instructionPath, status: "unchanged", removed: 0 };
  }

  const nextText = originalText.slice(0, stepOne[0].start) + originalText.slice(hardGates[0].start);
  if (dryRun) return { path: instructionPath, status: "would-remove", removed: 2 };
  writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
  return { path: instructionPath, status: "removed", removed: 2 };
}

/** Remove only Prism's marked startup block from the former ~/CLAUDE.md path. */
export function migrateLegacyClaudeManagedStartup(
  homeDir = homedir(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
): LegacyInstructionMigration {
  const instructionPath = join(homeDir, "CLAUDE.md");
  let writePath = instructionPath;
  let symlinkPath: string | undefined;
  let originalText: string;
  let instructionEntryExists = false;

  try {
    const snapshot = readRegularTextSnapshot(instructionPath);
    instructionEntryExists = true;
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (!instructionEntryExists && isErrno(error, "ENOENT")) {
      return { path: instructionPath, status: "unchanged", removed: 0 };
    }
    throw new Error(`Could not inspect legacy Claude instructions: ${error instanceof Error ? error.message : String(error)}`);
  }

  const startRanges = findExactLineRanges(originalText, CLAUDE_STARTUP_MANAGED_START);
  const endRanges = findExactLineRanges(originalText, CLAUDE_STARTUP_MANAGED_END);
  if (startRanges.length !== endRanges.length || startRanges.length > 1) {
    throw new Error(`Legacy Claude instructions contain ambiguous Prism startup ownership markers: ${instructionPath}`);
  }
  if (startRanges.length === 0) return { path: instructionPath, status: "unchanged", removed: 0 };
  if (endRanges[0].start <= startRanges[0].start) {
    throw new Error(`Legacy Claude instructions contain out-of-order Prism startup ownership markers: ${instructionPath}`);
  }

  const nextText = originalText.slice(0, startRanges[0].start) + originalText.slice(endRanges[0].end);
  if (dryRun) return { path: instructionPath, status: "would-remove", removed: 1 };
  writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
  return { path: instructionPath, status: "removed", removed: 1 };
}

function serializeClaudeStartupBlock(newline: string): string {
  return [
    CLAUDE_STARTUP_MANAGED_START,
    "## Prism session startup",
    "On the first user turn of every conversation, including a greeting, your first action must be to call",
    "`mcp__prism-mcp__session_bootstrap` exactly once, passing the user's verbatim first message as",
    "`{prompt: \"<first user message>\"}` so prompt-keyword skill routing fires on turn one. The prompt is",
    "matched on-device and is never transmitted. Pass `{}` only when",
    "there is no user message. Emit no preamble. Print the",
    "complete tool result verbatim as the entire first-turn startup display, before any optional answer. Do not",
    "summarize, paraphrase, rename headings, reformat, or omit any returned section. Preserve its order and line",
    "content. For a greeting-only prompt, stop after the verbatim startup display. If `session_bootstrap` is",
    "deferred, use native tool discovery/ToolSearch to load that",
    "exact tool, then invoke it. Do not use shell commands, file reads, subagents, or unrelated tool inspection",
    "as a substitute, and do not use `session_load_context` in place of it. If discovery or invocation fails, report",
    "`Prism startup failure` and stop. Reuse the `conversation_id` returned on the `<prism_session />` line for every",
    "session_save_ledger, session_save_handoff, and session_detect_drift call in this conversation. This block is",
    "managed by `prism connect`; do not edit it manually.",
    "",
    ...CONTEXT_RECOVERY_POLICY_LINES,
    "",
    ...FACTORY_HOST_POLICY_LINES,
    "",
    ...LOCAL_FIRST_POLICY_LINES,
    "For mobile or desktop tests on a trusted local HTTP app, after startup prefer prism_app_check: when its schema has check_id send only origin (no path) and config, otherwise send origin, config and spec.steps starting with goto, then replay with compare_to for a retest under normal approvals.",
    "",
    ...EVIDENCE_WORKFLOW_POLICY_LINES,
    "",
    ...HOST_IMAGE_POLICY_LINES,
    CLAUDE_STARTUP_MANAGED_END,
    "",
  ].join(newline);
}

/** Install or refresh Claude Code's native, hook-free first-turn instruction. */
export function configureClaudeNativeStartup(
  homeDir = homedir(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
  /** Refresh an existing managed block and nothing else. With this set the
   *  install branch is unreachable, so a caller that did not receive the
   *  operator's consent (the unattended startup refresh) cannot create a
   *  block — not through a marker that only appears in prose, and not through
   *  a marker removed between a caller's check and this read. */
  refreshOnly = false,
  createOnly = false,
): NativeStartupConfiguration {
  const instructionPath = join(homeDir, ".claude", "CLAUDE.md");
  let writePath = instructionPath;
  let symlinkPath: string | undefined;
  let originalText: string | undefined;
  let instructionEntryExists = false;

  try {
    const snapshot = readRegularTextSnapshot(instructionPath);
    instructionEntryExists = true;
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (instructionEntryExists || !isErrno(error, "ENOENT")) {
      throw new Error(`Could not inspect Claude instructions: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (createOnly && originalText !== undefined) return { path: instructionPath, status: "unchanged" };
  const currentText = originalText ?? "";
  const newline = currentText.includes("\r\n") ? "\r\n" : "\n";
  const startRanges = findExactLineRanges(currentText, CLAUDE_STARTUP_MANAGED_START);
  const endRanges = findExactLineRanges(currentText, CLAUDE_STARTUP_MANAGED_END);
  // Not ours: no opening marker at all. Under refreshOnly that is the ordinary
  // case (a host the operator never connected), not an ambiguity to shout about.
  if (refreshOnly && startRanges.length === 0) {
    return { path: instructionPath, status: "unmanaged" };
  }
  if (startRanges.length !== endRanges.length || startRanges.length > 1) {
    throw new Error(`Claude instructions contain ambiguous Prism startup ownership markers: ${instructionPath}`);
  }

  const managedBlock = serializeClaudeStartupBlock(newline);
  let nextText: string;
  let action: "install" | "refresh";
  if (startRanges.length === 1) {
    if (endRanges[0].start <= startRanges[0].start) {
      throw new Error(`Claude instructions contain out-of-order Prism startup ownership markers: ${instructionPath}`);
    }
    const managedEnd = endRanges[0].end;
    if (currentText.slice(startRanges[0].start, managedEnd) === managedBlock) {
      return { path: instructionPath, status: "unchanged" };
    }
    nextText = currentText.slice(0, startRanges[0].start) + managedBlock + currentText.slice(managedEnd);
    action = "refresh";
  } else {
    if (refreshOnly) return { path: instructionPath, status: "unmanaged" };
    const separator = currentText.length === 0
      ? ""
      : currentText.endsWith("\n") || currentText.endsWith("\r")
        ? newline
        : `${newline}${newline}`;
    nextText = currentText + separator + managedBlock;
    action = "install";
  }

  if (dryRun) {
    return { path: instructionPath, status: action === "install" ? "would-install" : "would-refresh" };
  }
  writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
  return { path: instructionPath, status: action === "install" ? "installed" : "refreshed" };
}

function serializeGeminiStartupBlock(newline: string): string {
  return [
    GEMINI_STARTUP_MANAGED_START,
    "## Prism session startup",
    "On the first user turn of every conversation, including a greeting, your first action must be",
    "`session_bootstrap({prompt: \"<verbatim first user message>\"})`, exactly once — the prompt is what makes",
  "prompt-keyword skill routing fire on turn one (matched on-device; the prompt is never transmitted).",
  "Pass `{}` only when there is no user message. Emit no",
  "preamble. Print the complete tool result verbatim as the",
    "entire first-turn startup display, before any optional answer. Do not summarize, paraphrase, rename headings,",
    "reformat, or omit any returned section. Preserve its order and line content. For a greeting-only prompt, stop",
    "after the verbatim startup display. If `session_bootstrap` is deferred, use native tool discovery/ToolSearch",
    "to load that exact tool, then invoke it.",
    "Do not use shell commands, file reads, subagents, or unrelated tool inspection as a substitute, and do not use",
    "`session_load_context` in place of it. If discovery or invocation fails, report `Prism startup failure` and stop.",
    "Reuse the `conversation_id` returned on the `<prism_session />` line for session_save_ledger, session_save_handoff,",
    "and session_detect_drift calls. This block is managed by `prism connect`; do not edit it manually.",
    "",
    ...CONTEXT_RECOVERY_POLICY_LINES,
    "",
    ...FACTORY_HOST_POLICY_LINES,
    "",
    ...LOCAL_FIRST_POLICY_LINES,
    "",
    ...EVIDENCE_WORKFLOW_POLICY_LINES,
    "",
    ...HOST_IMAGE_POLICY_LINES,
    GEMINI_STARTUP_MANAGED_END,
    "",
  ].join(newline);
}

/** The exact Gemini startup section provisioned before native bootstrap support. */
function legacyGeminiStartupBlock(newline: string): string {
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
    "",
  ].join(newline);
}

/** Install or refresh Gemini CLI's native, hook-free first-turn instruction. */
export function configureGeminiNativeStartup(
  homeDir = homedir(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
  /** See configureClaudeNativeStartup. */
  refreshOnly = false,
): NativeStartupConfiguration {
  const instructionPath = join(homeDir, ".gemini", "GEMINI.md");
  let writePath = instructionPath;
  let symlinkPath: string | undefined;
  let originalText: string | undefined;
  let instructionEntryExists = false;

  try {
    const snapshot = readRegularTextSnapshot(instructionPath);
    instructionEntryExists = true;
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (instructionEntryExists || !isErrno(error, "ENOENT")) {
      throw new Error(`Could not inspect Gemini instructions: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const currentText = originalText ?? "";
  const newline = currentText.includes("\r\n") ? "\r\n" : "\n";
  const startRanges = findExactLineRanges(currentText, GEMINI_STARTUP_MANAGED_START);
  const endRanges = findExactLineRanges(currentText, GEMINI_STARTUP_MANAGED_END);
  // Not ours: no opening marker at all. Under refreshOnly that is the ordinary
  // case (a host the operator never connected), not an ambiguity to shout about.
  if (refreshOnly && startRanges.length === 0) {
    return { path: instructionPath, status: "unmanaged" };
  }
  if (startRanges.length !== endRanges.length || startRanges.length > 1) {
    throw new Error(`Gemini instructions contain ambiguous Prism startup ownership markers: ${instructionPath}`);
  }

  const managedBlock = serializeGeminiStartupBlock(newline);
  let nextText: string;
  let action: "install" | "refresh";
  if (startRanges.length === 1) {
    if (endRanges[0].start <= startRanges[0].start) {
      throw new Error(`Gemini instructions contain out-of-order Prism startup ownership markers: ${instructionPath}`);
    }
    const managedEnd = endRanges[0].end;
    if (currentText.slice(startRanges[0].start, managedEnd) === managedBlock) {
      return { path: instructionPath, status: "unchanged" };
    }
    nextText = currentText.slice(0, startRanges[0].start) + managedBlock + currentText.slice(managedEnd);
    action = "refresh";
  } else {
    if (refreshOnly) return { path: instructionPath, status: "unmanaged" };
    const legacyBlock = legacyGeminiStartupBlock(newline);
    if (currentText.startsWith(legacyBlock)) {
      nextText = managedBlock + newline + currentText.slice(legacyBlock.length);
    } else {
      const separator = currentText.length === 0
        ? ""
        : currentText.endsWith("\n") || currentText.endsWith("\r")
          ? newline
          : `${newline}${newline}`;
      nextText = currentText + separator + managedBlock;
    }
    action = "install";
  }

  if (dryRun) {
    return { path: instructionPath, status: action === "install" ? "would-install" : "would-refresh" };
  }
  writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
  return { path: instructionPath, status: action === "install" ? "installed" : "refreshed" };
}

function serializeCodexStartupBlock(newline: string): string {
  return [
    CODEX_STARTUP_MANAGED_START,
    ...CODEX_STARTUP_BODY,
    CODEX_STARTUP_MANAGED_END,
    "",
  ].join(newline);
}

/** Install or refresh Codex's official global, hook-free first-turn instruction. */
export function configureCodexNativeStartup(
  homeDir?: string,
  dryRun = false,
  beforeCommit?: (path: string) => void,
  env: NodeJS.ProcessEnv = homeDir === undefined ? process.env : {},
  /** See configureClaudeNativeStartup. */
  refreshOnly = false,
  createOnly = false,
): NativeStartupConfiguration {
  const userHome = homeDir ?? homedir();
  const configuredCodexHome = env.CODEX_HOME?.trim();
  const codexHome = configuredCodexHome ? resolve(configuredCodexHome) : join(userHome, ".codex");
  const instructionPath = join(codexHome, "AGENTS.md");
  let writePath = instructionPath;
  let symlinkPath: string | undefined;
  let originalText: string | undefined;
  let instructionEntryExists = false;

  try {
    const snapshot = readRegularTextSnapshot(instructionPath);
    instructionEntryExists = true;
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (instructionEntryExists || !isErrno(error, "ENOENT")) {
      throw new Error(`Could not inspect Codex instructions: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (createOnly && originalText !== undefined) return { path: instructionPath, status: "unchanged" };
  const currentText = originalText ?? "";
  const newline = currentText.includes("\r\n") ? "\r\n" : "\n";
  const startRanges = findExactLineRanges(currentText, CODEX_STARTUP_MANAGED_START);
  const endRanges = findExactLineRanges(currentText, CODEX_STARTUP_MANAGED_END);
  // Not ours: no opening marker at all. Under refreshOnly that is the ordinary
  // case (a host the operator never connected), not an ambiguity to shout about.
  if (refreshOnly && startRanges.length === 0) {
    return { path: instructionPath, status: "unmanaged" };
  }
  if (startRanges.length !== endRanges.length || startRanges.length > 1) {
    throw new Error(`Codex instructions contain ambiguous Prism startup ownership markers: ${instructionPath}`);
  }

  const managedBlock = serializeCodexStartupBlock(newline);
  let nextText: string;
  let action: "install" | "refresh";
  if (startRanges.length === 1) {
    if (endRanges[0].start <= startRanges[0].start) {
      throw new Error(`Codex instructions contain out-of-order Prism startup ownership markers: ${instructionPath}`);
    }
    const managedEnd = endRanges[0].end;
    if (currentText.slice(startRanges[0].start, managedEnd) === managedBlock) {
      return { path: instructionPath, status: "unchanged" };
    }
    nextText = currentText.slice(0, startRanges[0].start) + managedBlock + currentText.slice(managedEnd);
    action = "refresh";
  } else {
    if (refreshOnly) return { path: instructionPath, status: "unmanaged" };
    const separator = currentText.length === 0
      ? ""
      : currentText.endsWith("\n") || currentText.endsWith("\r")
        ? newline
        : `${newline}${newline}`;
    nextText = currentText + separator + managedBlock;
    action = "install";
  }

  if (dryRun) {
    return { path: instructionPath, status: action === "install" ? "would-install" : "would-refresh" };
  }
  writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
  return { path: instructionPath, status: action === "install" ? "installed" : "refreshed" };
}

type JsonPolicyMutator = (config: JsonObject) => boolean;

function configureJsonAgentPolicy(
  configPath: string,
  label: string,
  mutate: JsonPolicyMutator,
  dryRun: boolean,
  beforeCommit?: (path: string) => void,
): NativeAgentPolicyConfiguration {
  let writePath = configPath;
  let symlinkPath: string | undefined;
  let originalText: string | undefined;
  let config: JsonObject = {};

  try {
    const snapshot = readRegularTextSnapshot(configPath);
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
    const parsed: unknown = JSON.parse(originalText);
    if (!isJsonObject(parsed)) throw new Error("top-level JSON value must be an object");
    config = parsed;
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      throw new Error(`Could not inspect ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const changed = mutate(config);
  if (!changed) return { path: configPath, status: "unchanged" };
  const action = originalText === undefined ? "install" : "refresh";
  if (dryRun) {
    return { path: configPath, status: action === "install" ? "would-install" : "would-refresh" };
  }
  writeTextAtomically(
    writePath,
    `${JSON.stringify(config, null, 2)}\n`,
    originalText,
    beforeCommit,
    symlinkPath,
  );
  return { path: configPath, status: action === "install" ? "installed" : "refreshed" };
}

/** Configure Claude Code's economy fallback model; policy text prevents routine fan-out. */
/** One host's managed startup block, as the self-heal sees it. */
export interface ManagedStartupRefresh {
  host: "claude-code" | "gemini" | "codex";
  path: string;
  /** `unmanaged` — no instruction file, or no exact opening marker line: the
   *  operator never ran connect for this host, so nothing is written.
   *  `unchanged` — a managed block already matches this binary.
   *  `refreshed` — a managed block differed and was replaced.
   *  `would-refresh` — a dry run found a stale block; nothing was written.
   *  `failed` — malformed markers (unpaired, duplicated, out of order), a file
   *  shared with another host, or an I/O or write failure. Reported, never
   *  thrown. */
  status: "unmanaged" | "unchanged" | "refreshed" | "would-refresh" | "failed";
  detail?: string;
}

/** Rewrite a managed startup block whose content differs from what THIS binary
 *  writes, and nothing else. Not "older": there is no version ordering in the
 *  block, so a pinned older install can rewrite what a newer one wrote.
 *
 *  The instruction files are the one delivery channel that does not travel with
 *  the package: the MCP `initialize` instructions and every tool description
 *  update the moment the server binary does, but a native instruction file keeps
 *  whatever text `prism connect` last wrote. Released 20.21.0 changed that text —
 *  it used to tell hosts to pass `cloud_fallback: false`, which made a
 *  plan's escalation unreachable — and a machine that never re-runs connect keeps
 *  telling its host the retracted thing. `prism update` deliberately never
 *  touches host configuration, autoupdate runs `update`, and npm's ignore-scripts
 *  blocks the postinstall refresh, so on an ordinary machine nothing heals it.
 *
 *  This is the narrow, safe subset of connect, and the narrowness is the point:
 *
 *  - MARKER-GATED. A file without the ownership marker is left byte-for-byte
 *    alone. Connect is still the only thing that can FIRST install a block;
 *    consent is never inferred from a server start.
 *  - Startup blocks ONLY. It never touches MCP host registration — that is what
 *    connect's "close target hosts before registration" warning is about, since
 *    a live host rewrites its own config. These files DO have another writer —
 *    Gemini CLI writes GEMINI.md on a remember request, Claude Code writes
 *    CLAUDE.md on /init — so only the marker-delimited block is replaced,
 *    marker lines included, and the file is re-checked immediately before
 *    committing; a write landing inside that final window would still be
 *    lost.
 *  - Content-addressed, so it is a no-op once current: the block is compared
 *    byte-for-byte and only a difference writes.
 *
 *  The host reads its instruction file when a session starts, so a refresh made
 *  during this session lands on the NEXT one. That is the cost of healing
 *  without asking, and it is one session. */
export function refreshManagedStartupBlocks(options: {
  homeDir?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): ManagedStartupRefresh[] {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  // The opt-out lives here, next to the writing, so it is one decision and a
  // test can exercise it without starting a server.
  if (env.PRISM_NO_STARTUP_REFRESH === "1") return [];
  const dryRun = !!options.dryRun;
  const codexHome = env.CODEX_HOME?.trim() ? resolve(env.CODEX_HOME.trim()) : join(homeDir, ".codex");
  const targets: Array<{ host: ManagedStartupRefresh["host"]; path: string; configure: () => NativeStartupConfiguration }> = [
    { host: "claude-code", path: join(homeDir, ".claude", "CLAUDE.md"), configure: () => configureClaudeNativeStartup(homeDir, dryRun, undefined, true) },
    { host: "gemini", path: join(homeDir, ".gemini", "GEMINI.md"), configure: () => configureGeminiNativeStartup(homeDir, dryRun, undefined, true) },
    { host: "codex", path: join(codexHome, "AGENTS.md"), configure: () => configureCodexNativeStartup(homeDir, dryRun, undefined, env, true) },
  ];
  const results: ManagedStartupRefresh[] = [];
  // Two hosts can resolve to ONE file — GEMINI.md symlinked to CLAUDE.md is a
  // common single-file setup — and Claude and Gemini serialize the SAME
  // ownership marker, so without this each start would rewrite that file twice
  // and never converge: two "refreshed" lines on every start, forever. Whoever
  // gets there first owns it; the second reports it as already handled.
  // Identity is the FILE, not the path: statSync follows symlinks, and dev:ino
  // is shared by hard links too, which a path comparison misses entirely (an
  // atomic replace would then break the link and hand both hosts a "refreshed"
  // they should never have got). Resolved ONCE per target and reused, so the
  // decision below is the one that was actually checked; a target retargeted
  // after this point is the same inherent window as the compare-to-rename one
  // documented on writeTextAtomically.
  const identityOf = (path: string): string => {
    try {
      const info = statSync(path);
      return `${info.dev}:${info.ino}`;
    } catch {
      return `path:${path}`;   // absent or unreadable: the path itself is identity enough
    }
  };
  const resolved = targets.map(target => ({ target, identity: identityOf(target.path) }));
  const shared = new Map<string, ManagedStartupRefresh["host"][]>();
  for (const { target, identity } of resolved) {
    shared.set(identity, [...(shared.get(identity) ?? []), target.host]);
  }
  for (const { target, identity } of resolved) {
    const sharing = shared.get(identity) ?? [target.host];
    if (sharing.length > 1) {
      // One file, two hosts. Claude and Gemini serialize the SAME ownership
      // marker but DIFFERENT instructions (the tool is named differently for
      // each), so there is no content that satisfies both: healing it would
      // hand one host the other's block, and before this check each start
      // rewrote the file once per host, forever. Whose block it should be is
      // the operator's call, not a background process's.
      results.push({
        host: target.host,
        path: target.path,
        status: "failed",
        detail: `shared with ${sharing.filter(h => h !== target.host).join(", ")} (one file cannot hold both blocks); run: prism connect`,
      });
      continue;
    }
    try {
      // No independent pre-read. The configurator's own exact-line marker
      // recognition decides, from ONE snapshot: a second, weaker check here
      // (a substring scan) would call a file managed because the marker
      // appears in its prose, and the window between two reads is a way to
      // lose the marker after the check. With refreshOnly the install branch
      // is unreachable either way.
      const outcome = target.configure();
      results.push({
        host: target.host,
        path: outcome.path,
        // A dry run must not claim a write it did not make: would-refresh is
        // carried through as itself. installed/would-install are unreachable
        // under refreshOnly, so anything else is a completed refresh.
        status: outcome.status === "unchanged" || outcome.status === "unmanaged" || outcome.status === "would-refresh"
          ? outcome.status
          : "refreshed",
      });
    } catch (error) {
      // A self-heal must never be the reason a server fails to start.
      results.push({
        host: target.host,
        path: target.path,
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

export function configureClaudeAgentPolicy(
  homeDir = homedir(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
): NativeAgentPolicyConfiguration {
  const configPath = join(homeDir, ".claude", "settings.json");
  return configureJsonAgentPolicy(configPath, "Claude agent settings", (config) => {
    const currentEnv = config.env;
    if (currentEnv !== undefined && !isJsonObject(currentEnv)) {
      throw new Error('"env" must be a JSON object');
    }
    const env = (currentEnv ?? {}) as JsonObject;
    if (env.CLAUDE_CODE_SUBAGENT_MODEL === CLAUDE_FALLBACK_SUBAGENT_MODEL) return false;
    env.CLAUDE_CODE_SUBAGENT_MODEL = CLAUDE_FALLBACK_SUBAGENT_MODEL;
    config.env = env;
    return true;
  }, dryRun, beforeCommit);
}

/**
 * Pin Gemini's subagents to the economy model rather than banning them.
 *
 * Previously this wrote `enableAgents = false`, which is stricter than the
 * local-first policy Prism publishes — that policy allows "at most one, no
 * nesting, using the configured economy model", and Claude was configured
 * exactly that way. The stated reason was "native/remote subagents", which does
 * not hold: Gemini CLI subagents execute locally, in-process, with optional
 * local container sandboxes. Only the model is remote, as it is for every host.
 *
 * `agents.overrides.<name>.modelConfig.model` is the documented shape. Only
 * `codebase_investigator` is pinned: it is the built-in whose name is published,
 * and inventing names for the others would write dead config. Unpinned
 * subagents inherit the session model, which is the pre-existing behaviour.
 */
export function configureGeminiAgentPolicy(
  homeDir = homedir(),
  dryRun = false,
  beforeCommit?: (path: string) => void,
): NativeAgentPolicyConfiguration {
  const configPath = join(homeDir, ".gemini", "settings.json");
  return configureJsonAgentPolicy(configPath, "Gemini agent settings", (config) => {
    const currentExperimental = config.experimental;
    if (currentExperimental !== undefined && !isJsonObject(currentExperimental)) {
      throw new Error('"experimental" must be a JSON object');
    }
    const currentAgents = config.agents;
    if (currentAgents !== undefined && !isJsonObject(currentAgents)) {
      throw new Error('"agents" must be a JSON object');
    }
    const experimental = (currentExperimental ?? {}) as JsonObject;
    const agents = (currentAgents ?? {}) as JsonObject;
    const currentOverrides = agents.overrides;
    if (currentOverrides !== undefined && !isJsonObject(currentOverrides)) {
      throw new Error('"agents.overrides" must be a JSON object');
    }
    const overrides = (currentOverrides ?? {}) as JsonObject;
    const investigator = (isJsonObject(overrides.codebase_investigator)
      ? overrides.codebase_investigator
      : {}) as JsonObject;
    const modelConfig = (isJsonObject(investigator.modelConfig)
      ? investigator.modelConfig
      : {}) as JsonObject;

    // Respect a deliberate opt-out. Prism previously forced enableAgents=false
    // on every run; flipping that to an unconditional `true` would repeat the
    // same mistake pointing the other way, and switching something ON that a
    // user turned OFF is the more intrusive direction. Only enable when the
    // key is absent — pin the model either way, so a user who keeps subagents
    // off still gets the economy default if they later turn them on.
    const userDisabledDeliberately = experimental.enableAgents === false;
    const alreadyApplied = (userDisabledDeliberately || experimental.enableAgents === true)
      && modelConfig.model === GEMINI_ECONOMY_SUBAGENT_MODEL();
    if (alreadyApplied) return false;

    if (!userDisabledDeliberately) experimental.enableAgents = true;
    modelConfig.model = GEMINI_ECONOMY_SUBAGENT_MODEL();
    investigator.modelConfig = modelConfig;
    overrides.codebase_investigator = investigator;
    agents.overrides = overrides;
    config.experimental = experimental;
    config.agents = agents;
    return true;
  }, dryRun, beforeCommit);
}

function tomlValue(value: string | number | boolean): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applyTomlTablePolicy(
  source: string,
  table: string,
  desired: Readonly<Record<string, string | number | boolean>>,
): string {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const hadFinalNewline = source.endsWith("\n");
  const lines = source.length === 0 ? [] : source.split(/\r?\n/);
  if (hadFinalNewline) lines.pop();
  const tablePattern = new RegExp(`^\\s*\\[${escapeRegExp(table)}\\]\\s*(?:#.*)?$`);
  const tableIndexes = lines
    .map((line, index) => tablePattern.test(line) ? index : -1)
    .filter((index) => index >= 0);
  if (tableIndexes.length > 1) throw new Error(`duplicate [${table}] tables`);

  let tableStart = tableIndexes[0];
  if (tableStart === undefined) {
    if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
    lines.push(`[${table}]`);
    tableStart = lines.length - 1;
  }
  let tableEnd = lines.findIndex((line, index) =>
    index > tableStart && /^\s*\[{1,2}[^\]]+\]{1,2}\s*(?:#.*)?$/.test(line));
  if (tableEnd < 0) tableEnd = lines.length;

  const missing: Array<[string, string | number | boolean]> = [];
  for (const [key, value] of Object.entries(desired)) {
    const keyPattern = new RegExp(`^(\\s*${escapeRegExp(key)}\\s*=\\s*)(.*?)(\\s+#.*)?$`);
    const matches: number[] = [];
    for (let index = tableStart + 1; index < tableEnd; index++) {
      if (keyPattern.test(lines[index])) matches.push(index);
    }
    if (matches.length > 1) throw new Error(`duplicate ${table}.${key} assignments`);
    if (matches.length === 0) {
      missing.push([key, value]);
      continue;
    }
    lines[matches[0]] = lines[matches[0]].replace(
      keyPattern,
      (_match, prefix: string, _oldValue: string, comment: string | undefined) =>
        `${prefix}${tomlValue(value)}${comment ?? ""}`,
    );
  }

  if (missing.length > 0) {
    const marker = `${CODEX_POLICY_MARKER_PREFIX} ${table}`;
    const markerEnd = `${CODEX_POLICY_MARKER_SUFFIX} ${table}`;
    lines.splice(
      tableEnd,
      0,
      marker,
      ...missing.map(([key, value]) => `${key} = ${tomlValue(value)}`),
      markerEnd,
    );
  }
  return `${lines.join(newline)}${hadFinalNewline || lines.length > 0 ? newline : ""}`;
}

/** Hard-disable Codex fan-out while retaining a bounded economy fallback profile. */
export function configureCodexAgentPolicy(
  homeDir?: string,
  dryRun = false,
  beforeCommit?: (path: string) => void,
  env: NodeJS.ProcessEnv = homeDir === undefined ? process.env : {},
): NativeAgentPolicyConfiguration {
  const userHome = homeDir ?? homedir();
  const configuredCodexHome = env.CODEX_HOME?.trim();
  const codexHome = configuredCodexHome ? resolve(configuredCodexHome) : join(userHome, ".codex");
  const configPath = join(codexHome, "config.toml");
  let writePath = configPath;
  let symlinkPath: string | undefined;
  let originalText: string | undefined;

  try {
    const snapshot = readRegularTextSnapshot(configPath);
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
    parseToml(originalText);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      throw new Error(`Could not inspect Codex agent settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let nextText = originalText ?? "";
  nextText = applyTomlTablePolicy(nextText, "features", CODEX_LOCAL_FIRST_POLICY.features);
  nextText = applyTomlTablePolicy(nextText, "agents", CODEX_LOCAL_FIRST_POLICY.agents);
  let parsed: unknown;
  try {
    parsed = parseToml(nextText);
  } catch (error) {
    throw new Error(`Could not build valid Codex local-first policy: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsedFeatures = isJsonObject(parsed) && isJsonObject(parsed.features)
    ? parsed.features
    : undefined;
  const parsedAgents = isJsonObject(parsed) && isJsonObject(parsed.agents)
    ? parsed.agents
    : undefined;
  if (!parsedFeatures
    || !parsedAgents
    // Validate against the declared policy, not a literal. Hardcoding `false`
    // here meant the guard rejected any change to CODEX_LOCAL_FIRST_POLICY
    // rather than verifying the write matched it — a guard pinned to a value
    // instead of to the invariant it exists to protect.
    || !Object.entries(CODEX_LOCAL_FIRST_POLICY.features)
      .every(([key, value]) => isDeepStrictEqual(parsedFeatures[key], value))
    || !Object.entries(CODEX_LOCAL_FIRST_POLICY.agents)
      .every(([key, value]) => isDeepStrictEqual(parsedAgents[key], value))) {
    throw new Error("Generated Codex local-first policy failed validation");
  }
  if (nextText === originalText) return { path: configPath, status: "unchanged" };
  const action = originalText === undefined ? "install" : "refresh";
  if (dryRun) {
    return { path: configPath, status: action === "install" ? "would-install" : "would-refresh" };
  }
  writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
  return { path: configPath, status: action === "install" ? "installed" : "refreshed" };
}

function getHostDefinitions(
  homeDir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  includeSystemPaths: boolean,
): HostDefinition[] {
  const claudeDesktop = claudeDesktopPath(homeDir, platform, env);
  const cursorDetectionPaths = [join(homeDir, ".cursor")];
  const desktopDetectionPaths = claudeDesktop ? [dirname(claudeDesktop)] : [];
  const configuredCodexHome = includeSystemPaths && env.CODEX_HOME?.trim()
    ? resolve(env.CODEX_HOME.trim())
    : undefined;
  const codexHome = configuredCodexHome ?? join(homeDir, ".codex");
  const codexDetectionPaths = [codexHome];
  let codexConfigurationError: string | undefined;
  if (configuredCodexHome) {
    try {
      if (!statSync(configuredCodexHome).isDirectory()) {
        codexConfigurationError = `CODEX_HOME must be an existing directory: ${configuredCodexHome}`;
      }
    } catch (error) {
      codexConfigurationError = `CODEX_HOME must be an existing directory: ${configuredCodexHome} (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  if (platform === "darwin") {
    desktopDetectionPaths.push(join(homeDir, "Applications", "Claude.app"));
    cursorDetectionPaths.push(join(homeDir, "Applications", "Cursor.app"));
    codexDetectionPaths.push(join(homeDir, "Applications", "ChatGPT.app"));
    if (includeSystemPaths) {
      desktopDetectionPaths.push("/Applications/Claude.app");
      cursorDetectionPaths.push("/Applications/Cursor.app");
      codexDetectionPaths.push("/Applications/ChatGPT.app");
    }
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(homeDir, "AppData", "Local");
    desktopDetectionPaths.push(
      join(localAppData, "Programs", "Claude", "Claude.exe"),
      join(localAppData, "AnthropicClaude", "Claude.exe"),
    );
    cursorDetectionPaths.push(
      join(localAppData, "Programs", "cursor", "Cursor.exe"),
      join(localAppData, "Cursor", "Cursor.exe"),
    );
    codexDetectionPaths.push(
      join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
      join(localAppData, "Microsoft", "WindowsApps", "ChatGPT.exe"),
    );
  }
  const definitions: HostDefinition[] = [
    {
      name: "claude-code",
      label: "Claude Code",
      format: "json",
      configPath: join(homeDir, ".claude.json"),
      detectionPaths: [join(homeDir, ".claude.json"), join(homeDir, ".claude")],
      executables: ["claude"],
    },
  ];

  if (claudeDesktop) {
    definitions.push({
      name: "claude-desktop",
      label: "Claude Desktop",
      format: "json",
      configPath: claudeDesktop,
      detectionPaths: desktopDetectionPaths,
      executables: ["claude-desktop"],
    });
  }

  definitions.push(
    {
      name: "cursor",
      label: "Cursor",
      format: "json",
      configPath: join(homeDir, ".cursor", "mcp.json"),
      detectionPaths: cursorDetectionPaths,
      executables: ["cursor"],
    },
    {
      name: "gemini",
      label: "Gemini CLI",
      format: "json",
      configPath: join(homeDir, ".gemini", "settings.json"),
      additionalConfigPaths: antigravityMcpConfigPaths(homeDir),
      detectionPaths: [join(homeDir, ".gemini")],
      executables: ["gemini"],
    },
    {
      name: "codex",
      label: "Codex",
      format: "codex-toml",
      configPath: join(codexHome, "config.toml"),
      detectionPaths: codexDetectionPaths,
      executables: ["codex"],
      configurationError: codexConfigurationError,
    },
  );
  return definitions;
}

function claudeDesktopPath(
  homeDir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA || join(homeDir, "AppData", "Roaming");
    return join(appData, "Claude", "claude_desktop_config.json");
  }
  if (platform === "linux") {
    const configHome = env.XDG_CONFIG_HOME || join(homeDir, ".config");
    return join(configHome, "Claude", "claude_desktop_config.json");
  }
  return undefined;
}

function isHostDetected(
  definition: HostDefinition,
  platform: NodeJS.Platform,
  pathEnv: string,
): boolean {
  return definition.configurationError !== undefined
    || definition.detectionPaths.some(existsSync)
    || definition.executables.some((executable) => executableExists(executable, platform, pathEnv));
}

function executableExists(name: string, platform: NodeJS.Platform, pathEnv: string): boolean {
  if (!pathEnv) return false;
  const separator = platform === "win32" ? ";" : ":";
  const extensions = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const directory of pathEnv.split(separator).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory, `${name}${extension}`);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== "win32") accessSync(candidate, constants.X_OK);
        return true;
      } catch {
        // Keep searching PATH entries when a candidate is absent or not executable.
      }
    }
  }
  return false;
}

/**
 * Antigravity has used three user-level MCP locations across releases. Keep
 * the Gemini CLI settings registration as the primary result, and converge
 * only Antigravity paths whose parent directory already exists. That avoids
 * creating an unrelated host config on a Gemini-CLI-only installation while
 * repairing an existing Antigravity installation, including the legacy IDE
 * path that can otherwise continue launching an old server indefinitely.
 */
function antigravityMcpConfigPaths(homeDir: string): string[] {
  const geminiDir = join(homeDir, ".gemini");
  return [
    join(geminiDir, "config", "mcp_config.json"),
    join(geminiDir, "antigravity", "mcp_config.json"),
    join(geminiDir, "antigravity-ide", "mcp_config.json"),
  ].filter((configPath) => existsSync(configPath) || existsSync(dirname(configPath)));
}

function buildMcpEntry(nodePath: string, serverPath: string, env: NodeJS.ProcessEnv): JsonObject {
  const storage = env.PRISM_STORAGE ?? "auto";
  if (!CONNECT_STORAGE_BACKENDS.includes(storage as (typeof CONNECT_STORAGE_BACKENDS)[number])) {
    throw new Error(
      `Invalid PRISM_STORAGE "${storage}". Choose one of: ${CONNECT_STORAGE_BACKENDS.join(", ")}`,
    );
  }

  const serverEnv: Record<string, string> = {
    PRISM_INSTANCE: "prism-mcp",
    PRISM_AGENT_POLICY: LOCAL_FIRST_POLICY_ID,
    PRISM_SYNALUX_BASE_URL: env.PRISM_SYNALUX_BASE_URL || "https://synalux.ai",
    PRISM_STORAGE: storage,
  };
  // process.env is hydrated from the settings store before connect runs, so a
  // machine that logged in once keeps its subscription across re-registration
  // instead of silently dropping to unauthenticated search.
  if (env.PRISM_SYNALUX_API_KEY) {
    serverEnv.PRISM_SYNALUX_API_KEY = env.PRISM_SYNALUX_API_KEY;
  }

  return {
    command: nodePath,
    args: [serverPath],
    env: serverEnv,
  };
}

function registerHost(
  definition: HostDefinition,
  entry: JsonObject,
  dryRun: boolean,
  refresh: boolean,
  beforeCommit?: (path: string) => void,
): ConnectResult {
  if (definition.configurationError) {
    return result(definition, "error", definition.configurationError);
  }
  const configDefinitions = [
    definition,
    ...(definition.additionalConfigPaths ?? []).map((configPath) => ({ ...definition, configPath })),
  ];
  const registerOne = (configDefinition: HostDefinition): ConnectResult => {
    if (configDefinition.format === "codex-toml") {
      return registerCodexTomlHost(configDefinition, entry, dryRun, refresh, beforeCommit);
    }
    return registerJsonHost(configDefinition, entry, dryRun, refresh, beforeCommit);
  };
  const primary = registerOne(configDefinitions[0]);
  if (primary.status === "error") return primary;
  const registrations = [primary, ...configDefinitions.slice(1).map(registerOne)];
  const failures = registrations.slice(1).filter((registration) => registration.status === "error");
  if (failures.length > 0) {
    return {
      ...primary,
      status: "error",
      startupCompatible: false,
      message: `additional config registration failed: ${failures.map((failure) => `${failure.path}: ${failure.message || "unknown error"}`).join("; ")}`,
    };
  }

  const additionalChanges = registrations.slice(1).filter((registration) => registration.status !== "existing");
  const incompatible = registrations.filter((registration) => !registration.startupCompatible);
  const additionalMessage = additionalChanges.length > 0
    ? `also ${additionalChanges.map((registration) => `${registration.status} ${registration.path}`).join(", ")}`
    : undefined;
  const incompatibleMessage = incompatible.length > 0
    ? `retained incompatible or unmanaged registration(s): ${incompatible.map((registration) => registration.path).join(", ")}`
    : undefined;
  return {
    ...primary,
    startupCompatible: registrations.every((registration) => registration.startupCompatible),
    message: [primary.message, additionalMessage, incompatibleMessage].filter(Boolean).join("; ") || undefined,
  };
}

function registerJsonHost(
  definition: HostDefinition,
  entry: JsonObject,
  dryRun: boolean,
  refresh: boolean,
  beforeCommit?: (path: string) => void,
): ConnectResult {
  const { configPath } = definition;
  let config: JsonObject = {};
  let originalText: string | undefined;
  let writePath = configPath;
  let symlinkPath: string | undefined;

  try {
    const snapshot = readRegularTextSnapshot(configPath);
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      return result(definition, "error", `could not inspect config: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (originalText !== undefined) {
    try {
      const parsed: unknown = JSON.parse(originalText);
      if (!isJsonObject(parsed)) {
        throw new Error("top-level JSON value must be an object");
      }
      config = parsed;
    } catch (error) {
      return result(definition, "error", `could not parse config: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const currentServers = config.mcpServers;
  if (currentServers !== undefined && !isJsonObject(currentServers)) {
    return result(definition, "error", '"mcpServers" must be a JSON object');
  }
  const mcpServers = (currentServers ?? {}) as JsonObject;

  const existingKey = Object.prototype.hasOwnProperty.call(mcpServers, "prism-mcp")
    ? "prism-mcp"
    : Object.prototype.hasOwnProperty.call(mcpServers, "prism")
      ? "prism"
      : undefined;

  // Claude Code keeps ADDITIONAL, directory-scoped registrations under
  // projects["<dir>"].mcpServers, and the scoped one wins for sessions started
  // in that directory. Refreshing only the top-level entry would leave those
  // pinned to a stale server path forever, so directories would keep launching
  // an old build indefinitely. Only entries Prism itself created are eligible,
  // and only under --refresh, so this cannot reach a hand-rolled entry. Hosts
  // without a `projects` map are unaffected: the collector returns nothing.
  const pendingProjects = refresh ? collectProjectScopedRefreshes(config, entry) : [];
  const scopedCount = pendingProjects.length;
  const scopedNoun = `${scopedCount} project-scoped ${scopedCount === 1 ? "entry" : "entries"}`;
  const writeConfig = (status: ConnectStatus, message: string | undefined, compatible: boolean): ConnectResult => {
    try {
      writeTextAtomically(
        writePath,
        `${JSON.stringify(config, null, 2)}\n`,
        originalText,
        beforeCommit,
        symlinkPath,
      );
      return result(definition, status, message, compatible);
    } catch (error) {
      return result(definition, "error", error instanceof Error ? error.message : String(error));
    }
  };

  if (existingKey) {
    const existingEntry = mcpServers[existingKey];
    const startupCompatible = existingKey === "prism-mcp"
      && isManagedPrismEntry(existingEntry)
      && isDeepStrictEqual(refreshManagedEntry(existingEntry, entry), existingEntry);
    if (!refresh || existingKey !== "prism-mcp" || !isManagedPrismEntry(existingEntry)) {
      if (scopedCount === 0) {
        return result(definition, "existing", "Prism is already registered; existing entry left untouched", startupCompatible);
      }
      if (dryRun) {
        return result(definition, "would-refresh", `top-level entry left untouched; would refresh ${scopedNoun}`, startupCompatible);
      }
      applyProjectScopedRefreshes(config, pendingProjects);
      return writeConfig("refreshed", `top-level entry left untouched; refreshed ${scopedNoun}`, startupCompatible);
    }

    const refreshedEntry = refreshManagedEntry(existingEntry, entry);
    const topLevelStale = JSON.stringify(refreshedEntry) !== JSON.stringify(existingEntry);
    if (!topLevelStale && scopedCount === 0) {
      return result(definition, "existing", "Prism-managed entry is already current", true);
    }
    if (dryRun) {
      return result(definition, "would-refresh", scopedCount > 0 ? `also ${scopedNoun}` : undefined, true);
    }

    if (topLevelStale) {
      mcpServers[existingKey] = refreshedEntry;
      config.mcpServers = mcpServers;
    }
    applyProjectScopedRefreshes(config, pendingProjects);
    return writeConfig("refreshed", scopedCount > 0 ? `also refreshed ${scopedNoun}` : undefined, true);
  }

  if (dryRun) {
    return result(definition, "would-register", scopedCount > 0 ? `also ${scopedNoun}` : undefined, true);
  }

  mcpServers["prism-mcp"] = entry;
  config.mcpServers = mcpServers;
  applyProjectScopedRefreshes(config, pendingProjects);

  try {
    writeTextAtomically(
      writePath,
      `${JSON.stringify(config, null, 2)}\n`,
      originalText,
      beforeCommit,
      symlinkPath,
    );
    return result(definition, "registered", undefined, true);
  } catch (error) {
    return result(definition, "error", error instanceof Error ? error.message : String(error));
  }
}

function registerCodexTomlHost(
  definition: HostDefinition,
  entry: JsonObject,
  dryRun: boolean,
  refresh: boolean,
  beforeCommit?: (path: string) => void,
): ConnectResult {
  const { configPath } = definition;
  let config: JsonObject = {};
  let originalText: string | undefined;
  let writePath = configPath;
  let symlinkPath: string | undefined;

  try {
    const snapshot = readRegularTextSnapshot(configPath);
    writePath = snapshot.writePath;
    symlinkPath = snapshot.symlinkPath;
    originalText = snapshot.text;
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      return result(definition, "error", `could not inspect config: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (originalText !== undefined) {
    try {
      const parsed: unknown = parseToml(originalText);
      if (!isJsonObject(parsed)) {
        throw new Error("top-level TOML value must be a table");
      }
      config = parsed;
    } catch (error) {
      return result(definition, "error", `could not parse config: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // A Codex plugin may already register prism-mcp. Writing our own entry would
  // configure the same server twice under one key, so every Prism tool appears
  // in duplicate and load order decides which wins. Skip instead, and say why —
  // an unexplained no-op is worse than the duplicate it prevents.
  // Build the set of plugins Codex will actually load: present in [plugins]
  // and not explicitly disabled. Detection must not fire on a stale cache
  // entry for a plugin that is disabled or gone.
  const enabledPluginKeys = new Set<string>();
  const pluginsTable = isJsonObject(config) ? config.plugins : undefined;
  if (isJsonObject(pluginsTable)) {
    for (const [key, entry] of Object.entries(pluginsTable)) {
      if (isJsonObject(entry) && entry.enabled !== false) enabledPluginKeys.add(key);
    }
  }
  const providingPlugin = codexPluginProvidesPrismMcp(dirname(configPath), enabledPluginKeys);
  if (providingPlugin && !locateCodexManagedBlock(originalText ?? "")) {
    // "existing" rather than a new status: the server IS already registered,
    // just by the plugin rather than by us. Nothing to do is the truth.
    return result(
      definition,
      "existing",
      `the Codex plugin ${providingPlugin} already registers prism-mcp; ` +
      "not adding a second registration under the same key. Remove the plugin " +
      "if you would rather prism connect manage this server.",
    );
  }

  let managedBlock: { start: number; end: number } | undefined;
  try {
    managedBlock = locateCodexManagedBlock(originalText ?? "");
  } catch (error) {
    return result(definition, "error", error instanceof Error ? error.message : String(error));
  }

  const currentServers = config.mcp_servers;
  if (currentServers !== undefined && !isJsonObject(currentServers)) {
    return result(definition, "error", '"mcp_servers" must be a TOML table');
  }
  const mcpServers = (currentServers ?? {}) as JsonObject;
  const hasCanonical = Object.prototype.hasOwnProperty.call(mcpServers, "prism-mcp");
  const hasLegacy = Object.prototype.hasOwnProperty.call(mcpServers, "prism");

  if (hasCanonical && hasLegacy) {
    return result(definition, "error", "Codex config contains both prism and prism-mcp entries; resolve the duplicate before retrying");
  }

  if (hasCanonical || hasLegacy) {
    const existingKey = hasCanonical ? "prism-mcp" : "prism";
    const existingEntry = mcpServers[existingKey];
    const startupCompatible = existingKey === "prism-mcp"
      && managedBlock !== undefined
      && isManagedPrismEntry(existingEntry)
      && isDeepStrictEqual(refreshManagedEntry(existingEntry, entry), existingEntry);
    if (!refresh || existingKey !== "prism-mcp") {
      return result(definition, "existing", "Prism is already registered; existing entry left untouched", startupCompatible);
    }
    if (!managedBlock) {
      return result(definition, "existing", "Prism is already registered; existing entry left untouched", false);
    }
    if (!isManagedPrismEntry(existingEntry)) {
      return result(definition, "error", "Prism-managed Codex block has an invalid ownership marker");
    }

    const refreshedEntry = refreshManagedEntry(existingEntry, entry);
    if (isDeepStrictEqual(refreshedEntry, existingEntry)) {
      return result(definition, "existing", "Prism-managed entry is already current", true);
    }

    let nextText: string;
    try {
      nextText = `${originalText!.slice(0, managedBlock.start)}${serializeCodexManagedBlock(refreshedEntry, originalText!)}${originalText!.slice(managedBlock.end)}`;
      validateCodexCandidate(nextText);
    } catch (error) {
      return result(definition, "error", `could not build valid Codex config: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (dryRun) {
      return result(definition, "would-refresh", undefined, true);
    }

    try {
      writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
      return result(definition, "refreshed", undefined, true);
    } catch (error) {
      return result(definition, "error", error instanceof Error ? error.message : String(error));
    }
  }

  if (managedBlock) {
    return result(definition, "error", "Codex config contains a Prism-managed marker without its MCP entry");
  }

  let nextText: string;
  try {
    const currentText = originalText ?? "";
    const newline = currentText.includes("\r\n") ? "\r\n" : "\n";
    const separator = currentText.length === 0
      ? ""
      : currentText.endsWith("\n") || currentText.endsWith("\r")
        ? newline
        : `${newline}${newline}`;
    nextText = `${currentText}${separator}${serializeCodexManagedBlock(entry, currentText)}`;
    validateCodexCandidate(nextText);
  } catch (error) {
    return result(
      definition,
      "error",
      `could not safely extend Codex config without rewriting existing TOML: ${error instanceof Error ? error.message : String(error)}. Convert an inline mcp_servers value to standard TOML tables, then retry`,
    );
  }
  if (dryRun) {
    return result(definition, "would-register", undefined, true);
  }

  try {
    writeTextAtomically(writePath, nextText, originalText, beforeCommit, symlinkPath);
    return result(definition, "registered", undefined, true);
  } catch (error) {
    return result(definition, "error", error instanceof Error ? error.message : String(error));
  }
}

function serializeCodexManagedBlock(entry: JsonObject, existingText: string): string {
  const newline = existingText.includes("\r\n") ? "\r\n" : "\n";
  const serialized = stringifyToml({ mcp_servers: { "prism-mcp": entry } }).trimEnd();
  return `${CODEX_MANAGED_START}\n${serialized}\n${CODEX_MANAGED_END}\n`.replaceAll("\n", newline);
}


/**
 * Is a Codex plugin already providing the prism-mcp server?
 *
 * Installing the plugin and running `prism connect` both register a server
 * under the key `prism-mcp`, so doing both leaves the same server configured
 * twice — every Prism tool appears in duplicate, and which one wins depends on
 * load order. Documenting "install the plugin OR run prism connect, not both"
 * would put the burden on the user to remember.
 *
 * Detection reads the installed plugin's own manifest rather than matching a
 * plugin NAME, so it keeps working if the plugin is renamed or vendored:
 *   <codexHome>/plugins/cache/<marketplace>/<plugin>/<version>/.mcp.json
 *
 * A cache manifest is necessary but NOT sufficient: a disabled or half-removed
 * plugin leaves its .mcp.json on disk (flipping `enabled = false` in
 * config.toml does not clear the cache). Counting file presence alone would
 * make `prism connect` skip its own registration for a plugin that is not
 * actually providing the server, leaving the user with no prism-mcp at all. So
 * the plugin@marketplace key must ALSO be enabled in the caller's parsed
 * config for it to count.
 */
export function codexPluginProvidesPrismMcp(
  codexHome: string,
  enabledPluginKeys: ReadonlySet<string>,
): string | null {
  const cacheRoot = join(codexHome, "plugins", "cache");
  let marketplaces: string[];
  try {
    marketplaces = readdirSync(cacheRoot);
  } catch {
    return null; // no plugins installed
  }
  for (const marketplace of marketplaces) {
    let plugins: string[];
    try { plugins = readdirSync(join(cacheRoot, marketplace)); } catch { continue; }
    for (const plugin of plugins) {
      let versions: string[];
      try { versions = readdirSync(join(cacheRoot, marketplace, plugin)); } catch { continue; }
      for (const version of versions) {
        const manifest = join(cacheRoot, marketplace, plugin, version, ".mcp.json");
        try {
          const parsed = JSON.parse(readFileSync(manifest, "utf8")) as {
            mcpServers?: Record<string, unknown>;
          };
          const key = `${plugin}@${marketplace}`;
          if (
            enabledPluginKeys.has(key) &&
            parsed?.mcpServers &&
            Object.prototype.hasOwnProperty.call(parsed.mcpServers, "prism-mcp")
          ) {
            return key;
          }
        } catch {
          // absent or unreadable manifest — not a provider
        }
      }
    }
  }
  return null;
}

function validateCodexCandidate(text: string): void {
  const parsed: unknown = parseToml(text);
  if (!isJsonObject(parsed) || !isJsonObject(parsed.mcp_servers)) {
    throw new Error("generated mcp_servers table is unavailable");
  }
  const entry = parsed.mcp_servers["prism-mcp"];
  if (!isManagedPrismEntry(entry)) {
    throw new Error("generated prism-mcp entry failed ownership validation");
  }
}

function locateCodexManagedBlock(text: string): { start: number; end: number } | undefined {
  const starts = findExactLineRanges(text, CODEX_MANAGED_START);
  const ends = findExactLineRanges(text, CODEX_MANAGED_END);
  if (starts.length === 0 && ends.length === 0) return undefined;
  if (starts.length !== 1 || ends.length !== 1 || starts[0].start >= ends[0].start) {
    throw new Error("Codex config has malformed or duplicate Prism-managed markers; no changes made");
  }
  return { start: starts[0].start, end: ends[0].end };
}

function findExactLineRanges(text: string, expected: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (start <= text.length) {
    const newline = text.indexOf("\n", start);
    const lineEnd = newline === -1 ? text.length : newline;
    const contentEnd = lineEnd > start && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    if (text.slice(start, contentEnd) === expected) {
      ranges.push({ start, end: newline === -1 ? text.length : newline + 1 });
    }
    if (newline === -1) break;
    start = newline + 1;
  }
  return ranges;
}

function writeTextAtomically(
  filePath: string,
  contents: string,
  expectedText: string | undefined,
  beforeCommit?: (path: string) => void,
  symlinkPath?: string,
): void {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const mode = existsSync(filePath) ? statSync(filePath).mode & 0o777 : 0o600;
  const tempPath = join(
    directory,
    `.${basename(filePath)}.prism-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );

  try {
    writeFileSync(tempPath, contents, {
      encoding: "utf8",
      flag: "wx",
      mode,
    });
    beforeCommit?.(filePath);

    if (symlinkPath) {
      let currentTarget: string;
      try {
        currentTarget = realpathSync(symlinkPath);
        if (currentTarget !== filePath || !statSync(currentTarget).isFile()) {
          throw new Error("target changed");
        }
      } catch (error) {
        throw new Error(
          `Config symlink changed while Prism was preparing the update; retry: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (expectedText === undefined) {
      if (existsSync(filePath)) {
        throw new Error(`Config changed while Prism was preparing the update; retry: ${filePath}`);
      }
    } else {
      let currentText: string;
      try {
        currentText = readFileSync(filePath, "utf8");
      } catch (error) {
        throw new Error(`Config changed while Prism was preparing the update; retry: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (currentText !== expectedText) {
        throw new Error(`Config changed while Prism was preparing the update; retry: ${filePath}`);
      }
    }
    // This compare-before-rename catches observable host edits and the rename
    // itself is atomic. No portable filesystem API can make the comparison and
    // replacement one operation against an uncooperative host, which is why the
    // CLI also tells users to close target hosts before writing.
    renameSync(tempPath, filePath);
  } finally {
    if (existsSync(tempPath)) unlinkSync(tempPath);
  }
}

function result(
  definition: HostDefinition,
  status: ConnectStatus,
  message?: string,
  startupCompatible = false,
): ConnectResult {
  return {
    host: definition.name,
    label: definition.label,
    path: definition.configPath,
    status,
    startupCompatible,
    message,
  };
}

/** One operator-facing line per host result.
 *  The `message` a host writer attaches (e.g. "also refreshed 2 project-scoped
 *  entries") MUST survive to stdout: the earlier printer used canned per-status
 *  text and dropped it, so a converged directory-scoped registration was
 *  invisible to the person who asked for it. */
export function connectResultLine(result: ConnectResult): string {
  const detail = result.message ? ` — ${result.message}` : "";
  switch (result.status) {
    case "registered":     return `✓ ${result.label}: registered${detail} (${result.path})`;
    case "would-register": return `• ${result.label}: would register${detail} (${result.path})`;
    case "refreshed":      return `✓ ${result.label}: Prism-managed entry refreshed${detail} (${result.path})`;
    case "would-refresh":  return `• ${result.label}: would refresh Prism-managed entry${detail} (${result.path})`;
    case "existing":       return `− ${result.label}: already registered — untouched (${result.path})`;
    default:               return `✗ ${result.label}: ${result.message || "registration failed"} (${result.path})`;
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPathWithin(candidate: string, parent: string): boolean {
  const relativePath = relative(parent, candidate);
  return relativePath === ""
    || (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`));
}

function isManagedPrismEntry(value: unknown): value is JsonObject {
  return isJsonObject(value)
    && isJsonObject(value.env)
    && value.env.PRISM_INSTANCE === "prism-mcp";
}

interface PendingProjectRefresh {
  project: string;
  entry: JsonObject;
}

/** Prism-managed, directory-scoped registrations that are out of date.
 *  Claude Code stores these under projects["<dir>"].mcpServers; other hosts
 *  have no `projects` map, so this returns nothing for them. */
function collectProjectScopedRefreshes(config: JsonObject, desired: JsonObject): PendingProjectRefresh[] {
  const projects = config.projects;
  if (!isJsonObject(projects)) return [];
  const pending: PendingProjectRefresh[] = [];
  for (const [project, projectConfig] of Object.entries(projects)) {
    if (!isJsonObject(projectConfig)) continue;
    const servers = projectConfig.mcpServers;
    if (!isJsonObject(servers)) continue;
    const existing = servers["prism-mcp"];
    if (!isManagedPrismEntry(existing)) continue;   // hand-rolled entries stay untouched
    const refreshed = refreshManagedEntry(existing, desired);
    if (JSON.stringify(refreshed) !== JSON.stringify(existing)) {
      pending.push({ project, entry: refreshed });
    }
  }
  return pending;
}

function applyProjectScopedRefreshes(config: JsonObject, pending: PendingProjectRefresh[]): void {
  if (pending.length === 0) return;
  const projects = config.projects;
  if (!isJsonObject(projects)) return;
  for (const { project, entry } of pending) {
    const projectConfig = projects[project];
    if (!isJsonObject(projectConfig)) continue;
    const servers = projectConfig.mcpServers;
    if (!isJsonObject(servers)) continue;
    servers["prism-mcp"] = entry;
  }
}

function refreshManagedEntry(existing: JsonObject, desired: JsonObject): JsonObject {
  const existingEnv = isJsonObject(existing.env) ? existing.env : {};
  const desiredEnv = isJsonObject(desired.env) ? desired.env : {};
  const mergedEnv: JsonObject = {
    ...existingEnv,
    ...desiredEnv,
  };
  if (!Object.prototype.hasOwnProperty.call(desiredEnv, "PRISM_SYNALUX_API_KEY")) {
    delete mergedEnv.PRISM_SYNALUX_API_KEY;
  }
  return {
    ...existing,
    command: desired.command,
    args: desired.args,
    env: mergedEnv,
  };
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
