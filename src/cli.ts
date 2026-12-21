#!/usr/bin/env node

import { Command } from 'commander';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { SqliteStorage } from './storage/sqlite.js';
import { handleVerifyStatus, handleGenerateHarness } from './verification/cliHandler.js';
import * as path from 'path';
import { getStorage, closeStorage } from './storage/index.js';
import { getSetting } from './storage/configStorage.js';
import { PRISM_USER_ID, SERVER_CONFIG } from './config.js';
import { getCurrentGitState } from './utils/git.js';
import {
  sessionBootstrapHandler,
  sessionLoadContextHandler,
  sessionSaveLedgerHandler,
  sessionSaveHandoffHandler,
} from './tools/ledgerHandlers.js';
import {
  configureClaudeAgentPolicy,
  configureClaudeNativeStartup,
  configureCodexAgentPolicy,
  configureCodexNativeStartup,
  configureGeminiAgentPolicy,
  configureGeminiNativeStartup,
  connectHosts,
  migrateLegacyClaudeHooks,
  migrateLegacyClaudeInstructions,
  migrateLegacyClaudeManagedStartup,
  migrateLegacyClaudeProjectMcp,
  connectResultLine,
  normalizeHostName,
} from './connect.js';
import { runBrowserCli } from './browserCli.js';
import { filterPrismMemoryContext } from './utils/memoryQuality.js';
import { isRecoverableStartupStorageError } from './utils/startupRecovery.js';
import { verifyBehaviorHandler } from './tools/behavioralVerifierHandler.js';
import {
  dashboardOpenSuccessMessage,
  findRunningDashboardAccessState,
  openDashboardUrl,
} from './dashboard/dashboardAccess.js';

const program = new Command();

const local = program.command('local').description('Local coding setup and backend preference');
local.command('run').description('Execute one fully reviewed host-task packet through the host terminal')
  .requiredOption('--host-task <file>', 'Owner-only packet JSON file, or - for stdin')
  .option('--approve', 'Host confirms this exact task is resolved and permitted for local execution')
  .action(async (options: { hostTask: string; approve?: boolean }) => {
    try {
      const { runHostTaskCli } = await import('./hostTaskCli.js');
      console.log(JSON.stringify(await runHostTaskCli(options.hostTask, options.approve === true)));
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'host_task_execution_failed'); process.exitCode = 1;
    } finally {
      await closeStorage();
      const { closeConfigStorage } = await import('./storage/configStorage.js'); closeConfigStorage();
    }
  });
local.command('bridge').description('Machine JSON bridge for dashboard-managed oMLX clients').action(async () => {
  const { runLocalBridgeCommand } = await import('./localBridge.js');
  try { await runLocalBridgeCommand(); }
  finally { await closeStorage().catch(() => {}); }
});
local.command('status').description('Show oMLX installation and saved coding preference').action(async () => {
  const { omlxSetup } = await import('./utils/omlxSetup.js');
  const { readLocalCodingSettings } = await import('./utils/localCodingSettings.js');
  console.log(JSON.stringify({ settings: await readLocalCodingSettings(), managed: await omlxSetup.status() }, null, 2));
});
local.command('install').description('Opt in to isolated oMLX + pinned classifier/coder downloads (about 25 GB; 40 GiB free required)').action(async () => {
  const { omlxSetup } = await import('./utils/omlxSetup.js');
  try {
    const job = await omlxSetup.install();
    console.log(`oMLX setup ${job.id} started. Follow progress in Dashboard → Account & Settings → Local Coding.`);
    await omlxSetup.waitForInstall();
    const state = await omlxSetup.status();
    if (state.job?.state !== 'complete') throw new Error(state.job?.error ?? 'oMLX setup did not complete.');
    console.log('Installed. Run prism local start, then select Prism-managed installation in the Local Coding dashboard.');
  } catch (error) { console.error(error instanceof Error ? error.message : 'oMLX setup failed.'); process.exitCode = 1; }
});
local.command('start').description('Start the installed managed oMLX server without replacing an existing daemon').action(async () => {
  const { omlxSetup } = await import('./utils/omlxSetup.js');
  try { console.log(JSON.stringify(await omlxSetup.start())); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Unable to start oMLX.'); process.exitCode = 1; }
});
local.command('backend <backend>').description('Save auto, omlx or ollama for coding; explicit tasks override it').action(async (backend: string) => {
  const { readLocalCodingSettings, saveLocalCodingSettings, isLocalCodingBackend } = await import('./utils/localCodingSettings.js');
  if (!isLocalCodingBackend(backend)) { console.error('Backend must be auto, omlx or ollama.'); process.exitCode = 1; return; }
  await saveLocalCodingSettings({ ...await readLocalCodingSettings(), backend });
  console.log(`Saved coding preference: ${backend}. Applies to new tasks; explicit task choices override it.`);
});

interface LoadJsonOutputMetadata {
  agentName?: string;
  effectiveRole?: string;
  gitHash: string | null;
  gitBranch: string | null;
  packageVersion: string;
}

/** Build the stable `prism load --json` envelope from depth-specific context. */
export function buildLoadJsonOutput(
  project: string,
  data: Record<string, any>,
  level: string,
  metadata: LoadJsonOutputMetadata,
) {
  const filteredData = filterPrismMemoryContext(data);
  let history: any[] = [];
  let historyLimit = 0;
  if (level === 'standard') {
    history = Array.isArray(filteredData.recent_sessions) ? filteredData.recent_sessions : [];
    historyLimit = 5;
  } else if (level === 'deep') {
    // Canonical deep context uses session_history. Fall back only when that
    // field is absent so older portal responses remain consumable.
    history = Array.isArray(filteredData.session_history)
      ? filteredData.session_history
      : Array.isArray(filteredData.recent_sessions)
        ? filteredData.recent_sessions
        : [];
    historyLimit = 50;
  }

  return {
    agent_name: metadata.agentName || null,
    handoff: [{
      project,
      role: metadata.effectiveRole || filteredData.role || 'global',
      last_summary: filteredData.last_summary || null,
      pending_todo: filteredData.pending_todo || null,
      active_decisions: filteredData.active_decisions || null,
      keywords: filteredData.keywords || null,
      key_context: filteredData.key_context || null,
      active_branch: filteredData.active_branch || null,
      version: filteredData.version ?? null,
      updated_at: filteredData.updated_at || null,
    }],
    // Keep the established key for callers while sourcing the canonical field
    // for the requested depth.
    recent_ledger: history.slice(0, historyLimit).map((entry: any) => ({
      summary: entry?.summary || null,
      decisions: entry?.decisions || null,
      keywords: entry?.keywords || null,
      created_at: entry?.session_date || entry?.created_at || null,
    })),
    git_hash: metadata.gitHash,
    git_branch: metadata.gitBranch,
    pkg_version: metadata.packageVersion,
  };
}

program
  .name('prism')
  .description('Prism — The Mind Palace for AI Agents')
  .version(SERVER_CONFIG.version);

/** Print the canonical hook-free first-turn display used by the MCP tool. */
export const isRecoverableBootstrapStorageError = isRecoverableStartupStorageError;

async function printBootstrapDisplay(): Promise<void> {
  const result = await sessionBootstrapHandler({});
  const output = result.content?.map((part: any) => part?.text).filter(Boolean).join('\n') || '';
  if (!output) throw new Error('session_bootstrap returned no display content');
  console.log(output);
  if (result.isError) process.exitCode = 1;
}

export async function runBootstrapCommand(): Promise<void> {
  const previousStorage = process.env.PRISM_STORAGE;
  try {
    try {
      await printBootstrapDisplay();
    } catch (err) {
      if (!isRecoverableBootstrapStorageError(err)) throw err;

      // Startup is a read-only display. If cloud memory is temporarily
      // unavailable, retry this one read against the local last-good database
      // instead of blocking the host's entire first turn. Do not persist the
      // override: normal saves still use the configured subscription backend.
      await closeStorage().catch(() => { });
      process.env.PRISM_STORAGE = 'local';
      console.error('Prism cloud startup unavailable; using local last-good context for this startup.');
      await printBootstrapDisplay();
    }
  } catch (err) {
    console.error(`Bootstrap failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    if (previousStorage === undefined) {
      delete process.env.PRISM_STORAGE;
    } else {
      process.env.PRISM_STORAGE = previousStorage;
    }
    await closeStorage().catch(() => { });
  }
}

program
  .command('bootstrap')
  .description('Print the canonical dashboard-configured first-turn Prism greeting')
  .action(runBootstrapCommand);

program
  .command('dashboard')
  .description('Open the current local Mind Palace dashboard (no Synalux account required)')
  .option('--print', 'Print the current local dashboard link instead of opening a browser')
  .action(async (options: { print?: boolean }) => {
    try {
      const { url } = await findRunningDashboardAccessState();
      if (options.print) {
        console.log(url);
        return;
      }
      openDashboardUrl(url);
      console.log(dashboardOpenSuccessMessage());
    } catch (error) {
      console.error(`Dashboard unavailable: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

interface VerifyBehaviorCliOptions {
  file: string;
  summary: string;
  project?: string;
  workspaceId?: string;
}

/**
 * One-shot fallback for hosts whose long-lived MCP transport has closed.
 * This calls the canonical handler, including its authenticated portal path
 * and fail-closed offline scenario; it never asks the host to invent one.
 */
export async function runVerifyBehaviorCommand(
  options: VerifyBehaviorCliOptions,
): Promise<void> {
  try {
    const baseUrl = process.env.PRISM_SYNALUX_BASE_URL?.trim() ||
      process.env.SYNALUX_BASE_URL?.trim() ||
      (await getSetting('PRISM_SYNALUX_BASE_URL', '')).trim() ||
      (await getSetting('SYNALUX_BASE_URL', '')).trim() ||
      'https://synalux.ai';
    const apiKey = process.env.PRISM_SYNALUX_API_KEY?.trim() ||
      (await getSetting('PRISM_SYNALUX_API_KEY', '')).trim();
    process.env.PRISM_SYNALUX_BASE_URL = baseUrl.replace(/\/+$/, '');
    if (apiKey) process.env.PRISM_SYNALUX_API_KEY = apiKey;

    const result = await verifyBehaviorHandler({
      file_path: options.file,
      change_summary: options.summary,
      ...(options.project ? { project: options.project } : {}),
      ...(options.workspaceId ? { workspace_id: options.workspaceId } : {}),
    });
    const output = result.content
      ?.map((part) => part?.text)
      .filter(Boolean)
      .join('\n') || '';
    if (!output) throw new Error('verify_behavior returned no scenario');
    console.log(output);
  } catch (err) {
    console.error(`Behavioral verification failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

program
  .command('verify-behavior')
  .description('Get the behavioral edit scenario when an MCP transport is unavailable')
  .requiredOption('--file <path>', 'Path of the file about to be edited')
  .requiredOption('--summary <text>', 'Brief description of the intended change')
  .option('--project <project>', 'Project identifier for workspace-scoped scenarios')
  .option('--workspace-id <id>', 'Workspace ID for custom scenarios')
  .action(runVerifyBehaviorCommand);

// Parsed by the direct dispatch at the bottom so all Python CLI flags pass
// through unchanged. Registering it here keeps the command visible in help.
program
  .command('browser')
  .description('Run the packaged local Prism Browser automation CLI');

// ─── prism update / prism autoupdate ──────────────────────────
// Unattended-safe package updates. Deliberately NOT connect-on-a-timer:
// connect writes host configuration and expects hosts to be closed, which
// a scheduler cannot guarantee. `update` touches only the global npm
// package; running servers pick the release up on their next start.

program
  .command('update')
  .description('Update the global prism-mcp-server package (never touches host configuration)')
  .option('--if-idle', 'Only update while no Prism MCP server process is running (scheduler-safe)')
  .action(async (options: { ifIdle?: boolean }) => {
    const { runPackageUpdate } = await import('./autoUpdate.js');
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    const result = runPackageUpdate({
      currentVersion: pkg.version,
      ifIdle: options.ifIdle,
      log: (l) => console.log(l),
    });
    console.log(`${result.action}: ${result.detail}`);
    process.exit(result.action === 'failed' ? 1 : 0);
  });

program
  .command('autoupdate <action>')
  .description('Scheduled daily `prism update --if-idle` — enable | disable | status (opt-in, macOS)')
  .action(async (action: string) => {
    const { enableAutoupdate, disableAutoupdate, autoupdateStatus } = await import('./autoUpdate.js');
    const log = (l: string) => console.log(l);
    let status;
    if (action === 'enable') status = enableAutoupdate(log);
    else if (action === 'disable') status = disableAutoupdate();
    else if (action === 'status') status = autoupdateStatus();
    else {
      console.error(`unknown action "${action}" — use enable, disable, or status`);
      process.exit(1);
    }
    if (!status.supported) {
      console.log(`− ${status.detail}`);
      process.exit(action === 'status' ? 0 : 1);
    }
    console.log(status.enabled
      ? `✓ autoupdate ${status.detail}\n  agent: ${status.plistPath}`
      : `− autoupdate ${status.detail}`);
  });

// ─── prism connect ────────────────────────────────────────────
// Registers this installed package with supported MCP hosts. The
// merge is additive: an existing `prism` or `prism-mcp` entry is
// reported and left byte-for-byte untouched.

program
  .command('connect')
  .description('Register Prism with installed MCP hosts (close hosts before writing)')
  .option('--host <name>', 'Target one host: claude-code, claude-desktop, cursor, gemini, or codex')
  .option('--all', 'Target all supported hosts instead of auto-detecting installed hosts')
  .option('--dry-run', 'Preview configuration changes without writing files')
  .option('--refresh', 'Refresh only entries previously created by Prism; custom entries stay untouched')
  .option('--no-self-update', 'Skip the npm self-update check; configure with the currently installed version')
  .option('--no-models', 'Skip model convergence; keep whatever model versions are installed')
  .action(async (options: { host?: string; all?: boolean; dryRun?: boolean; refresh?: boolean; selfUpdate?: boolean; models?: boolean }) => {
    try {
      // Take the subscription key from the settings store when the environment
      // does not carry it. connect writes into each host's MCP env block only
      // what it can see, so without this a machine that logged in once lost its
      // subscription on the next re-registration and every search fell through
      // to a Brave key in the server's own environment, which a host launched
      // from the graphical shell does not carry.
      {
        const { hydrateSynaluxCredentials } = await import('./utils/synaluxSearch.js');
        const { getSetting } = await import('./storage/configStorage.js');
        await hydrateSynaluxCredentials(getSetting);
      }
      // ── Converge the PACKAGE first, then the configs ──────────────
      // connect is the one command the operator runs to make a machine
      // current; leaving it configuring with stale code would produce a
      // "fresh hook, stale CLI" state. After a successful update we RE-EXEC
      // the new binary so the remainder of connect runs the code it just
      // installed. Dry runs never update.
      if (options.selfUpdate !== false && !options.dryRun) {
        const { maybeSelfUpdate } = await import('./selfUpdate.js');
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
        const upd = maybeSelfUpdate({ currentVersion: pkg.version, invokedFrom: process.argv[1], log: (l) => console.log(l) });
        if (upd.action === 'updated') {
          console.log(`✓ prism updated to ${upd.latest}; re-running connect with the new version`);
          const rerun = spawnSync(process.execPath, [process.argv[1], 'connect', ...process.argv.slice(3), '--no-self-update'], { stdio: 'inherit' });
          process.exit(rerun.status ?? 0);
        } else if (upd.action === 'failed') {
          console.log(`⚠ self-update: ${upd.detail}`);
        } else if (upd.action === 'skipped') {
          console.log(`− self-update skipped: ${upd.detail}`);
        }
      }
      if (!options.dryRun) {
        console.log('Close target MCP hosts before registration so they cannot edit configuration concurrently.');
      }
      const hosts = options.host ? [normalizeHostName(options.host)] : undefined;
      const summary = connectHosts({
        all: !!options.all,
        dryRun: !!options.dryRun,
        refresh: !!options.refresh,
        hosts,
      });

      if (summary.results.length === 0) {
        console.error('No supported MCP hosts detected. Use --host <name> or --all to target one explicitly.');
        process.exitCode = 1;
        return;
      }

      for (const result of summary.results) {
        if (result.status === 'error') {
          console.error(connectResultLine(result));
          process.exitCode = 1;
        } else {
          console.log(connectResultLine(result));
        }
      }
      const connectedClaude = summary.results.some((result) =>
        result.host === 'claude-code' && result.status !== 'error' && result.startupCompatible);
      const connectedGemini = summary.results.some((result) =>
        result.host === 'gemini' && result.status !== 'error' && result.startupCompatible);
      const connectedCodex = summary.results.some((result) =>
        result.host === 'codex' && result.status !== 'error' && result.startupCompatible);

      if (options.dryRun) {
        if (connectedClaude) {
          const projectMcpMigration = migrateLegacyClaudeProjectMcp(undefined, undefined, true);
          const hookMigration = migrateLegacyClaudeHooks(undefined, true);
          const instructionMigration = migrateLegacyClaudeInstructions(undefined, true);
          const managedMigration = migrateLegacyClaudeManagedStartup(undefined, true);
          const nativeStartup = configureClaudeNativeStartup(undefined, true);
          const agentPolicy = configureClaudeAgentPolicy(undefined, true);
          if (projectMcpMigration.status === 'would-remove') {
            console.log(`• Claude Code: would remove exact legacy project Prism registration (${projectMcpMigration.path})`);
          }
          if (hookMigration.status === 'would-remove') {
            console.log(`• Claude Code: would remove ${hookMigration.removed} legacy Prism hook action(s) (${hookMigration.path})`);
          }
          if (instructionMigration.status === 'would-remove') {
            console.log(`• Claude Code: would remove ${instructionMigration.removed} legacy Prism startup section(s) (${instructionMigration.path})`);
          }
          if (managedMigration.status === 'would-remove') {
            console.log(`• Claude Code: would remove legacy managed startup block (${managedMigration.path})`);
          }
          if (nativeStartup.status === 'would-install' || nativeStartup.status === 'would-refresh') {
            console.log(`• Claude Code: would ${nativeStartup.status === 'would-install' ? 'install' : 'refresh'} native startup instructions (${nativeStartup.path})`);
          }
          if (agentPolicy.status === 'would-install' || agentPolicy.status === 'would-refresh') {
            console.log(`• Claude Code: would ${agentPolicy.status === 'would-install' ? 'install' : 'refresh'} local-first fallback policy (${agentPolicy.path})`);
          }
        }
        if (connectedGemini) {
          const nativeStartup = configureGeminiNativeStartup(undefined, true);
          const agentPolicy = configureGeminiAgentPolicy(undefined, true);
          if (nativeStartup.status === 'would-install' || nativeStartup.status === 'would-refresh') {
            console.log(`• Gemini CLI: would ${nativeStartup.status === 'would-install' ? 'install' : 'refresh'} native startup instructions (${nativeStartup.path})`);
          }
          if (agentPolicy.status === 'would-install' || agentPolicy.status === 'would-refresh') {
            console.log(`• Gemini CLI: would ${agentPolicy.status === 'would-install' ? 'disable native agents for' : 'refresh'} local-first policy (${agentPolicy.path})`);
          }
        }
        if (connectedCodex) {
          const nativeStartup = configureCodexNativeStartup(undefined, true);
          const agentPolicy = configureCodexAgentPolicy(undefined, true);
          if (nativeStartup.status === 'would-install' || nativeStartup.status === 'would-refresh') {
            console.log(`• Codex: would ${nativeStartup.status === 'would-install' ? 'install' : 'refresh'} native startup instructions (${nativeStartup.path})`);
          }
          if (agentPolicy.status === 'would-install' || agentPolicy.status === 'would-refresh') {
            console.log(`• Codex: would ${agentPolicy.status === 'would-install' ? 'install' : 'refresh'} hard local-first agent limits (${agentPolicy.path})`);
          }
        }
        console.log('\nDry run complete — no files changed.');
      } else if (summary.results.some((result) =>
        result.status !== 'error' && result.startupCompatible)) {
        // Codex discovers native skills before it starts MCP servers. Syncing
        // only from server startup therefore makes a fresh install require a
        // second host restart. Materialize the entitlement snapshot before
        // this registration command exits so the first launch sees it.
        const { triggerSkillManifestSync } = await import('./skillManifestSync.js');
        const skillSync = await triggerSkillManifestSync();
        if (skillSync.status === 'failed' || skillSync.status === 'partial') {
          const isDefaultTransport = process.env.PRISM_SYNALUX_BASE_URL === 'https://synalux.ai';
          const allCompatible = summary.results.length > 0 && summary.results.every(r =>
            (r.host === 'codex' || r.host === 'claude-code') && r.status !== 'error' && r.startupCompatible);
          if (skillSync.status === 'failed' && skillSync.error === 'fetch failed' && isDefaultTransport && allCompatible && summary.usedApiKey === false) {
            if (connectedCodex && !options.refresh) {
              const result = configureCodexNativeStartup(undefined, false, undefined, process.env, false, true);
              if (result.status === 'installed') {
                console.log('Codex offline guidance was installed.');
              }
            }
            if (connectedClaude && !options.refresh) {
              const preview1 = migrateLegacyClaudeHooks(undefined, true);
              const preview2 = migrateLegacyClaudeInstructions(undefined, true);
              const preview3 = migrateLegacyClaudeManagedStartup(undefined, true);

              if (
                preview1.status !== 'would-remove' &&
                preview2.status !== 'would-remove' &&
                preview3.status !== 'would-remove'
              ) {
                const result = configureClaudeNativeStartup(undefined, false, undefined, false, true);
                if (result.status === 'installed') {
                  console.log('Claude Code offline guidance was installed.');
                }
              }
            }
            console.warn(
              `Warning: Synalux service offline — local MCP registration succeeded but skills were not updated.`
            );
            return;
          }
          throw new Error(`Synalux skill synchronization failed: ${skillSync.error || skillSync.status}`);
        }
        if (skillSync.status !== 'disabled') {
          const changed = skillSync.installed.length + skillSync.updated.length + skillSync.pruned.length;
          console.log(`✓ Synalux skills: ${skillSync.tier || 'free'} tier (${changed} changed)`);
          // prism-route hook: AFTER sync success on purpose — a connect that
          // fails must leave the machine untouched (pinned by the
          // "keeps legacy Claude hooks when the snapshot fails" test).
          {
            const hookHosts: Array<'claude' | 'codex'> = [];
            if (summary.results.some((r) => (r.host === 'claude-code' || r.host === 'claude-desktop') && r.status !== 'error')) hookHosts.push('claude');
            if (summary.results.some((r) => r.host === 'codex' && r.status !== 'error')) hookHosts.push('codex');
            if (hookHosts.length > 0) {
              try {
                const { ensurePromptRouteHook } = await import('./promptRouteHostHook.js');
                for (const r of ensurePromptRouteHook({ hosts: hookHosts, mode: 'explicit' })) {
                  const state = r.script === 'unchanged' && r.config === 'unchanged' ? 'up to date' : 'installed';
                  if (r.config === 'skipped-unparseable') {
                    // The file was left byte-identical on purpose: replacing
                    // it would have wiped the operator's own settings along
                    // with the syntax error.
                    console.log(`⚠ ${r.host}: ${r.configPath} is not valid JSON — prism-route hooks NOT registered; fix the file and re-run prism connect`);
                  } else if (r.host === 'codex' && r.codexApproval === 'pending-or-unknown') {
                    // Codex silently skips untrusted hooks — a green "installed"
                    // here would be the "configured and inert" lie.
                    console.log(`⚠ codex: prism-route hook ${state}, AWAITING TRUST — run codex, then /hooks, and trust BOTH entries ending prism-route/on_prompt.py (UserPromptSubmit and SessionStart)`);
                  } else if (r.host === 'codex' && r.codexApproval === 'state-present-unverifiable') {
                    // Approvals are keyed by definition hash, whose algorithm is
                    // not public — once ANY trust state exists we cannot tell
                    // ours apart from here. Say exactly that; asserting AWAITING
                    // after the operator pressed t reads as "the trust didn't
                    // take", which is a false alarm against their own action.
                    console.log(`− codex: prism-route hook ${state}; trust state exists but is not verifiable from here — confirm once in /hooks`);
                  } else {
                    console.log(`✓ ${r.host}: prism-route hooks ${state} — prompt routing + post-compaction floor (${r.scriptPath})`);
                  }
                }
              } catch {
                console.error('⚠ prism-route hook installation failed — skills still route at session start');
              }
            }
          }
          if (skillSync.conflicts.length > 0) {
            console.error(`⚠ Preserved locally modified skill conflicts: ${skillSync.conflicts.join(', ')}`);
          }
          if (connectedClaude) {
            // Validate every affected surface before mutating any file.
            migrateLegacyClaudeHooks(undefined, true);
            migrateLegacyClaudeInstructions(undefined, true);
            migrateLegacyClaudeManagedStartup(undefined, true);
            configureClaudeNativeStartup(undefined, true);
            configureClaudeAgentPolicy(undefined, true);
            // Install the canonical block first. Never remove the legacy block
            // unless the canonical path is already current or commits safely.
            const nativeStartup = configureClaudeNativeStartup();
            const agentPolicy = configureClaudeAgentPolicy();
            const projectMcpMigration = migrateLegacyClaudeProjectMcp();
            const hookMigration = migrateLegacyClaudeHooks();
            const instructionMigration = migrateLegacyClaudeInstructions();
            const managedMigration = migrateLegacyClaudeManagedStartup();
            if (projectMcpMigration.status === 'removed') {
              console.log(`✓ Claude Code: removed exact legacy project Prism registration (${projectMcpMigration.path}); user-scope registration now owns Prism`);
            }
            if (hookMigration.status === 'removed') {
              console.log(`✓ Claude Code: removed ${hookMigration.removed} legacy Prism hook action(s); native skills now own startup and sync`);
            }
            if (instructionMigration.status === 'removed') {
              console.log(`✓ Claude Code: removed ${instructionMigration.removed} legacy Prism startup section(s); MCP bootstrap now owns first-turn context`);
            }
            if (managedMigration.status === 'removed') {
              console.log('✓ Claude Code: removed legacy managed startup block from ~/CLAUDE.md');
            }
            if (nativeStartup.status === 'installed' || nativeStartup.status === 'refreshed') {
              console.log(`✓ Claude Code: ${nativeStartup.status} hook-free native startup instructions`);
            }
            if (agentPolicy.status === 'installed' || agentPolicy.status === 'refreshed') {
              console.log(`✓ Claude Code: ${agentPolicy.status} local-first policy with Sonnet fallback`);
            }
          }
          if (connectedGemini) {
            configureGeminiNativeStartup(undefined, true);
            configureGeminiAgentPolicy(undefined, true);
            const nativeStartup = configureGeminiNativeStartup();
            const agentPolicy = configureGeminiAgentPolicy();
            if (nativeStartup.status === 'installed' || nativeStartup.status === 'refreshed') {
              console.log(`✓ Gemini CLI: ${nativeStartup.status} hook-free native startup instructions`);
            }
            if (agentPolicy.status === 'installed' || agentPolicy.status === 'refreshed') {
              console.log(`✓ Gemini CLI: ${agentPolicy.status} local-first policy; native agents disabled`);
            }
          }
          if (connectedCodex) {
            configureCodexNativeStartup(undefined, true);
            configureCodexAgentPolicy(undefined, true);
            const nativeStartup = configureCodexNativeStartup();
            const agentPolicy = configureCodexAgentPolicy();
            if (nativeStartup.status === 'installed' || nativeStartup.status === 'refreshed') {
              console.log(`✓ Codex: ${nativeStartup.status} hook-free native startup instructions`);
            }
            if (agentPolicy.status === 'installed' || agentPolicy.status === 'refreshed') {
              console.log(`✓ Codex: ${agentPolicy.status} hard local-first agent limits`);
            }
          }
        } else if (connectedClaude) {
          // The project-level npx registration is redundant once the
          // user-level installed-server entry succeeds. Removing that exact
          // legacy tuple is independent of native skill delivery; leave hooks
          // and startup instructions untouched while synchronization is off.
          const projectMcpMigration = migrateLegacyClaudeProjectMcp();
          if (projectMcpMigration.status === 'removed') {
            console.log(`✓ Claude Code: removed exact legacy project Prism registration (${projectMcpMigration.path}); user-scope registration now owns Prism`);
          }
        }
      }
      if (!summary.usedApiKey) {
        console.log('PRISM_SYNALUX_API_KEY is not set; no Synalux subscription key was copied into new registrations.');
      }
      // ── Converge the MODELS last ────────────────────────────────
      // selfUpdate above is the package half of convergence; without this
      // half a machine keeps stale models after the registry carries a fix,
      // and `ollama cp` aliases are snapshots that silently detach from their
      // source on every re-pull.
      // Failures here never fail connect — runOllamaConverge reports and
      // returns.
      if (options.models !== false) {
        const { runOllamaConverge } = await import('./modelConvergeRunner.js');
        await runOllamaConverge({ dryRun: options.dryRun === true });
      }
    } catch (err) {
      console.error(`Connect failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

// ─── prism load <project> ─────────────────────────────────────
// Loads session context using the same storage layer as the MCP
// session_load_context tool. Works with both SQLite and Supabase.
// Designed for environments that cannot use MCP tools directly
// (Antigravity, Bash scripts, CI/CD pipelines).
//
// CRITICAL: --storage flag (v9.2.2)
// When multiple MCP clients use different storage backends (e.g.
// Claude Desktop → Supabase, Antigravity → SQLite), the CLI must
// be told which backend to read from. Without this, the CLI
// inherits PRISM_STORAGE from the shell env (defaulting to
// supabase), which may differ from the MCP server's config.
// This causes a "split-brain" where the CLI returns stale state
// from the wrong backend.
//
// TEXT MODE: Delegates to the real sessionLoadContextHandler for
// full feature parity — morning briefing, reality drift detection,
// SDM recall, visual memory, skill injection, behavioral warnings,
// importance scores, recent validations. Any future MCP enrichments
// automatically appear in CLI too.
//
// JSON MODE: Structured envelope for programmatic consumption
// (session loader scripts, CI/CD pipelines, etc.).

// ── route-prompt ──────────────────────────────────────────────
// Called by the prism-route UserPromptSubmit hook on EVERY prompt in both
// Claude Code and Codex, so the contract is: always exit 0, always print one
// JSON object, and stay off the network (cached settings DB only). A hook
// that can fail a turn gets uninstalled; a hook that is slow gets noticed.

/** Deliberate offload for payloads over the host inline cap. The host's own
 *  overflow path swaps the payload for a 2KB preview with no instruction to
 *  read the rest; this file plus the inline pointer is the recoverable form.
 *  Round-2 review: this file kept its own UNBOUNDED copy after the shared
 *  extraction — two implementations, one fixed, the hook path (the hotter
 *  one) still stat-ing every entry. One shared implementation serves both. */
import { writeRouteOffload as sharedWriteRouteOffload } from './utils/routeOffload.js';
const writeRouteOffload = (fullText: string): string | undefined =>
  sharedWriteRouteOffload(fullText, 'route');

program
  .command('route-prompt')
  .description('Match a prompt (stdin) against skill triggers; prints {names, text} JSON. Used by the prism-route host hook.')
  .option('--loaded <names>', 'Comma-separated skill names already active in the session')
  .action(async (options: { loaded?: string }) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      // A pasted log can be megabytes; triggers live in the first human-sized
      // stretch of a prompt, and unbounded input is regex food.
      const prompt = Buffer.concat(chunks).toString('utf8').slice(0, 100_000);
      const loaded = (options.loaded ?? '')
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean);
      const { runPromptRouteFromCache } = await import('./tools/ledgerHandlers.js');
      const { reshapeForInlineBudget, HOOK_INLINE_SAFE_CHARS } = await import('./tools/promptRouteHandler.js');
      const result = await runPromptRouteFromCache(prompt, loaded);
      // The hook path must fit the host's inline cap; the MCP tool path
      // (session_route_prompt) keeps the full 30k — tool results inline far
      // higher than hook context does.
      const shaped = result.names.length > 0
        ? reshapeForInlineBudget(result, HOOK_INLINE_SAFE_CHARS, writeRouteOffload)
        : { text: '' };
      const payload = JSON.stringify({
        names: result.names,
        alreadyLoaded: result.alreadyLoaded,
        text: result.names.length > 0 ? shaped.text : '',
      });
      await new Promise<void>((resolveWrite) => process.stdout.write(payload + '\n', () => resolveWrite()));
    } catch {
      // Never break the hook: an empty result is a routing miss, not an error.
      await new Promise<void>((resolveWrite) => process.stdout.write('{"names":[],"text":""}\n', () => resolveWrite()));
    } finally {
      try { await closeStorage(); } catch { /* exit anyway */ }
      process.exit(0);
    }
  });

// Re-inject the most recently active task skills after the host discards its
// transcript, or immediately after a new managed manifest reaches disk. Names
// are re-authorized against the cached manifest before any body is returned.
program
  .command('reinject-skills')
  .description('Render previously active, still-entitled skills for the host hook.')
  .requiredOption('--names <names>', 'Comma-separated skill names from the hook session state')
  .option('--budget <chars>', 'Maximum inline characters', String(9_800))
  .action(async (options: { names: string; budget?: string }) => {
    try {
      const names = options.names.split(',').map((name) => name.trim()).filter(Boolean);
      const requestedBudget = Number.parseInt(options.budget ?? '', 10);
      const { runNamedSkillRouteFromCache } = await import('./tools/ledgerHandlers.js');
      const { reshapeForInlineBudget, HOOK_INLINE_SAFE_CHARS } = await import('./tools/promptRouteHandler.js');
      const budget = Number.isFinite(requestedBudget)
        ? Math.max(256, Math.min(HOOK_INLINE_SAFE_CHARS, requestedBudget))
        : HOOK_INLINE_SAFE_CHARS;
      const result = await runNamedSkillRouteFromCache(names);
      const shaped = result.names.length > 0
        ? reshapeForInlineBudget(result, budget, writeRouteOffload)
        : { text: '' };
      const payload = JSON.stringify({ ok: true, names: result.names, text: result.names.length > 0 ? shaped.text : '' });
      await new Promise<void>((resolveWrite) => process.stdout.write(payload + '\n', () => resolveWrite()));
    } catch {
      await new Promise<void>((resolveWrite) => process.stdout.write('{"ok":false,"names":[],"text":""}\n', () => resolveWrite()));
    } finally {
      try { await closeStorage(); } catch { /* exit anyway */ }
      process.exit(0);
    }
  });

// ── floor-digest ──────────────────────────────────────────────
// Called by the same hook on SessionStart with source "compact": the host
// just discarded the bootstrap along with the rest of the transcript, and
// this is the protected floor coming back in one line per rule. Same
// contract as route-prompt — exit 0, one JSON line, cached DB and the local
// skills root only. Fires once per compaction, never per prompt.
program
  .command('floor-digest')
  .description('Print the protected-floor digest as {names, text} JSON. Used by the prism-route host hook after a context compaction.')
  .action(async () => {
    try {
      const { renderProtectedFloorDigestForHook } = await import('./tools/ledgerHandlers.js');
      const result = await renderProtectedFloorDigestForHook();
      const payload = JSON.stringify({ names: result.names, text: result.text });
      await new Promise<void>((resolveWrite) => process.stdout.write(payload + '\n', () => resolveWrite()));
    } catch {
      await new Promise<void>((resolveWrite) => process.stdout.write('{"names":[],"text":""}\n', () => resolveWrite()));
    } finally {
      try { await closeStorage(); } catch { /* exit anyway */ }
      process.exit(0);
    }
  });

program
  .command('load <project>')
  .description('Load session context for a project (same output as session_load_context MCP tool)')
  .option('-l, --level <level>', 'Context depth: quick, standard, deep (defaults to dashboard setting)')
  .option('-r, --role <role>', 'Role scope for context loading')
  .option('-s, --storage <backend>', 'Storage backend: auto (default, prefers cloud), local (SQLite), or supabase. Overrides PRISM_STORAGE env var.')
  .option('--json', 'Emit machine-readable JSON instead of formatted text')
  .action(async (project: string, options: { level?: string; role?: string; storage?: string; json?: boolean }) => {
    try {
      const { level: requestedLevel, role, storage, json: jsonOutput } = options;

      // v9.2.2: --storage flag overrides PRISM_STORAGE env var to prevent
      // split-brain when CLI environment differs from MCP server config.
      if (storage) {
        // Must mirror the PRISM_STORAGE union in config.ts: the list must accept
        // 'auto' (the documented default in this very command's --storage help
        // text) and 'synalux' (the production backend); the config type is the
        // truth.
        const validStorages = ['auto', 'local', 'supabase', 'synalux'];
        if (!validStorages.includes(storage)) {
          console.error(`Error: Invalid storage "${storage}". Must be one of: ${validStorages.join(', ')}`);
          process.exit(1);
        }
        process.env.PRISM_STORAGE = storage;
      }

      const validLevels = ['quick', 'standard', 'deep'];
      if (requestedLevel && !validLevels.includes(requestedLevel)) {
        console.error(`Error: Invalid level "${requestedLevel}". Must be one of: ${validLevels.join(', ')}`);
        process.exit(1);
      }
      const configuredLevel = requestedLevel ?? await getSetting('default_context_depth', 'standard');
      const level = validLevels.includes(configuredLevel) ? configuredLevel : 'standard';

      if (jsonOutput) {
        // ── JSON mode: structured output for programmatic consumption ──
        const storageBackend = await getStorage();
        const effectiveRole = role || await getSetting('default_role', '') || undefined;
        const agentName = await getSetting('agent_name', '') || undefined;
        const data = await storageBackend.loadContext(project, level, PRISM_USER_ID, effectiveRole);

        if (!data) {
          console.log(JSON.stringify({ error: `No session context found for project "${project}"` }));
          await closeStorage();
          process.exit(0);
        }

        const d = data as Record<string, any>;
        const gitState = getCurrentGitState();

        const output = buildLoadJsonOutput(project, d, level, {
          agentName,
          effectiveRole,
          gitHash: gitState.commitSha ? gitState.commitSha.substring(0, 7) : null,
          gitBranch: gitState.branch || null,
          packageVersion: SERVER_CONFIG.version,
        });
        console.log(JSON.stringify(output, null, 2));
      } else {
        // ── Text mode: full parity with MCP session_load_context ──
        // Delegates to the real handler so all enrichments (morning briefing,
        // reality drift, SDM recall, visual memory, skill injection,
        // behavioral warnings, etc.) are included automatically.
        const result = await sessionLoadContextHandler({ project, ...(requestedLevel ? { level: requestedLevel } : {}), role });

        // Surface handler-level errors (e.g. invalid args, storage failures)
        if (result.isError) {
          console.error((result.content[0] as any)?.text || 'Unknown error loading context');
          await closeStorage();
          process.exit(1);
        }

        let output = '';
        if (result.content?.[0]) {
          output = (result.content[0] as any).text;
        }

        // Append git state (not included in the MCP handler output)
        const gitState = getCurrentGitState();
        if (gitState.isRepo) {
          output += `\n\n🔧 Git: ${gitState.branch} @ ${gitState.commitSha?.substring(0, 7)} (Prism v${SERVER_CONFIG.version})`;
        }

        console.log(output);
      }

      await closeStorage();
    } catch (err) {
      console.error(`Error loading context: ${err instanceof Error ? err.message : String(err)}`);
      await closeStorage().catch(() => { });
      process.exit(1);
    }
  });

// ─── prism save ───────────────────────────────────────────────
// Saves session state using the same storage layer as the MCP
// session_save_ledger and session_save_handoff tools. Works with
// both SQLite and Supabase.
//
// Designed for Antigravity and other environments that cannot use
// MCP tools directly. This is the counterpart to `prism load`.
//
// Two subcommands:
//   prism save ledger <project>  — append immutable session log entry
//   prism save handoff <project> — update live project state for next session

const saveCmd = program
  .command('save')
  .description('Save session state (ledger entries and handoff)');

/**
 * Parse a CLI string argument that may be a JSON array or a plain string.
 * Returns string[] for arrays, wraps plain strings in an array.
 */
function parseJsonArrayArg(val: string | undefined, fieldName: string): string[] | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) throw new Error('not an array');
      return parsed.map(String);
    } catch (err) {
      console.error(`Error: --${fieldName} must be a valid JSON array. Got: ${trimmed}`);
      process.exit(1);
    }
  }
  // Plain string → single-element array
  return [trimmed];
}

saveCmd
  .command('ledger <project>')
  .description('Save an immutable session log entry (same as session_save_ledger MCP tool)')
  .requiredOption('-c, --conversation-id <id>', 'Unique conversation/session identifier')
  .requiredOption('-m, --summary <text>', 'Summary of what was accomplished')
  .option('-t, --todos <json>', 'Open TODO items as JSON array, e.g. \'["item1","item2"]\'')
  .option('-f, --files-changed <json>', 'Files changed as JSON array')
  .option('-d, --decisions <json>', 'Key decisions as JSON array')
  .option('-r, --role <role>', 'Agent role for Hivemind scoping')
  .option('-s, --storage <backend>', 'Storage backend: local (SQLite) or supabase')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (project: string, options: {
    conversationId: string;
    summary: string;
    todos?: string;
    filesChanged?: string;
    decisions?: string;
    role?: string;
    storage?: string;
    json?: boolean;
  }) => {
    try {
      // Storage override
      if (options.storage) {
        // Must mirror the PRISM_STORAGE union in config.ts: the list must accept
        // 'auto' (the documented default in this very command's --storage help
        // text) and 'synalux' (the production backend); the config type is the
        // truth.
        const validStorages = ['auto', 'local', 'supabase', 'synalux'];
        if (!validStorages.includes(options.storage)) {
          console.error(`Error: Invalid storage "${options.storage}". Must be one of: ${validStorages.join(', ')}`);
          process.exit(1);
        }
        process.env.PRISM_STORAGE = options.storage;
      }

      const args = {
        project,
        conversation_id: options.conversationId,
        summary: options.summary,
        todos: parseJsonArrayArg(options.todos, 'todos'),
        files_changed: parseJsonArrayArg(options.filesChanged, 'files-changed'),
        decisions: parseJsonArrayArg(options.decisions, 'decisions'),
        role: options.role,
      };

      const result = await sessionSaveLedgerHandler(args);

      if (options.json) {
        console.log(JSON.stringify({
          success: !result.isError,
          text: (result.content[0] as any)?.text || '',
        }, null, 2));
      } else {
        console.log((result.content[0] as any)?.text || 'Done');
      }

      if (result.isError) {
        await closeStorage();
        process.exit(1);
      }

      await closeStorage();
    } catch (err) {
      console.error(`Error saving ledger: ${err instanceof Error ? err.message : String(err)}`);
      await closeStorage().catch(() => { });
      process.exit(1);
    }
  });

saveCmd
  .command('handoff <project>')
  .description('Update the live project state for next session (same as session_save_handoff MCP tool)')
  .option('-m, --last-summary <text>', 'Summary of the most recent session')
  .option('-t, --open-todos <json>', 'Current open TODO items as JSON array')
  .option('-k, --key-context <text>', 'Free-form critical context for next session')
  .option('-b, --active-branch <branch>', 'Git branch or context to resume on')
  .option('-v, --expected-version <n>', 'Version for optimistic concurrency control', parseInt)
  .option('-r, --role <role>', 'Agent role for Hivemind scoping')
  .option('-s, --storage <backend>', 'Storage backend: local (SQLite) or supabase')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (project: string, options: {
    lastSummary?: string;
    openTodos?: string;
    keyContext?: string;
    activeBranch?: string;
    expectedVersion?: number;
    role?: string;
    storage?: string;
    json?: boolean;
  }) => {
    try {
      // Storage override
      if (options.storage) {
        // Must mirror the PRISM_STORAGE union in config.ts: the list must accept
        // 'auto' (the documented default in this very command's --storage help
        // text) and 'synalux' (the production backend); the config type is the
        // truth.
        const validStorages = ['auto', 'local', 'supabase', 'synalux'];
        if (!validStorages.includes(options.storage)) {
          console.error(`Error: Invalid storage "${options.storage}". Must be one of: ${validStorages.join(', ')}`);
          process.exit(1);
        }
        process.env.PRISM_STORAGE = options.storage;
      }

      const args = {
        project,
        last_summary: options.lastSummary,
        open_todos: parseJsonArrayArg(options.openTodos, 'open-todos'),
        key_context: options.keyContext,
        active_branch: options.activeBranch,
        expected_version: options.expectedVersion,
        role: options.role,
      };

      const result = await sessionSaveHandoffHandler(args);

      if (options.json) {
        console.log(JSON.stringify({
          success: !result.isError,
          text: (result.content[0] as any)?.text || '',
        }, null, 2));
      } else {
        console.log((result.content[0] as any)?.text || 'Done');
      }

      if (result.isError) {
        await closeStorage();
        process.exit(1);
      }

      await closeStorage();
    } catch (err) {
      console.error(`Error saving handoff: ${err instanceof Error ? err.message : String(err)}`);
      await closeStorage().catch(() => { });
      process.exit(1);
    }
  });

// ─── prism verify ─────────────────────────────────────────────

const verifyCmd = program
  .command('verify')
  .description('Manage the verification harness');

verifyCmd
  .command('status')
  .description('Check the current verification state and view config drift')
  .option('-p, --project <name>', 'Project name', path.basename(process.cwd()))
  .option('-f, --force', 'Bypass verification failures and drift tracking constraints')
  .option('-u, --user <id>', 'User ID for tenant isolation', 'default')
  .option('--json', 'Emit machine-readable JSON output with stable keys')
  .action(async (options) => {
    const storage = new SqliteStorage();
    const localDbPath = process.env.PRISM_DB_PATH || './prism-local.db';
    await storage.initialize(true, localDbPath);

    // H4 fix: Ensure storage is closed on exit to flush WAL and prevent data loss
    try {
      await handleVerifyStatus(storage, options.project, !!options.force, options.user, !!options.json);
    } finally {
      await storage.close();
    }
  });

verifyCmd
  .command('generate')
  .description('Bless the current ./verification_harness.json as the canonical rubric')
  .option('-p, --project <name>', 'Project name', path.basename(process.cwd()))
  .option('-f, --force', 'Bypass verification failures and drift tracking constraints')
  .option('-u, --user <id>', 'User ID for tenant isolation', 'default')
  .option('--json', 'Emit machine-readable JSON output with stable keys')
  .action(async (options) => {
    const storage = new SqliteStorage();
    const localDbPath = process.env.PRISM_DB_PATH || './prism-local.db';
    await storage.initialize(true, localDbPath);

    // H4 fix: Ensure storage is closed on exit to flush WAL and prevent data loss
    try {
      await handleGenerateHarness(storage, options.project, !!options.force, options.user, !!options.json);
    } finally {
      await storage.close();
    }
  });
// ─── prism sync ───────────────────────────────────────────────
// M4: Bidirectional reconciliation commands.
// `prism sync push` pushes local SQLite data to Supabase.

const syncCmd = program
  .command('sync')
  .description('Cross-backend data synchronization');

syncCmd
  .command('push')
  .description('Push local SQLite data to Supabase (handoffs + recent ledger)')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (options) => {
    try {
      // Force local storage mode to read from SQLite
      process.env.PRISM_STORAGE = 'local';
      const storage = await getStorage();

      // Verify Supabase credentials are available
      const { getSetting } = await import('./storage/configStorage.js');
      const sbUrl = process.env.SUPABASE_URL || await getSetting('SUPABASE_URL');
      const sbKey = process.env.SUPABASE_KEY || await getSetting('SUPABASE_KEY');
      if (!sbUrl || !sbKey) {
        console.error('❌ Supabase credentials not configured. Set SUPABASE_URL and SUPABASE_KEY.');
        await closeStorage();
        process.exit(1);
      }
      // Ensure process.env has the credentials for supabaseApi.ts
      process.env.SUPABASE_URL = sbUrl;
      process.env.SUPABASE_KEY = sbKey;

      const { pushReconciliation } = await import('./storage/reconcile.js');
      const { SqliteStorage } = await import('./storage/sqlite.js');
      const sqliteInstance = storage as InstanceType<typeof SqliteStorage>;
      const getTimestamps = () => sqliteInstance.getHandoffTimestamps();

      const result = await pushReconciliation(storage, getTimestamps);

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.handoffsPushed === 0 && result.ledgerEntriesPushed === 0) {
          console.log('✅ Supabase is already up-to-date with local data.');
        } else {
          console.log(`✅ Pushed ${result.handoffsPushed} handoff(s) + ${result.ledgerEntriesPushed} ledger entries to Supabase`);
          if (result.projects.length > 0) {
            console.log(`   Projects: ${result.projects.join(', ')}`);
          }
        }
      }

      await closeStorage();
    } catch (err) {
      console.error(`Error during sync push: ${err instanceof Error ? err.message : String(err)}`);
      await closeStorage().catch(() => { });
      process.exit(1);
    }
  });

// ─── prism scm ────────────────────────────────────────────────
// Synalux SCM integration — thin API client that calls Synalux
// endpoints. All engines run server-side; Prism only renders.
//
// Subcommands:
//   prism scm search <query>   — Multi-repo code search
//   prism scm review <file>    — AI code review
//   prism scm scan <file>      — Secret detection + license compliance
//   prism scm dora             — DORA metrics for the current project

const scmCmd = program
  .command('scm')
  .description('Synalux SCM — source control, AI review, security scanning, DORA metrics');

scmCmd
  .command('search <query>')
  .description('Search code across repos (supports exact, regex, symbol, semantic modes)')
  .option('-m, --mode <mode>', 'Search mode: exact, regex, symbol, semantic', 'exact')
  .option('-r, --repo <owner/name>', 'Target repo (e.g. "synalux/portal")')
  .option('-p, --pattern <glob>', 'File pattern filter (e.g. "*.ts")')
  .option('-n, --max-results <n>', 'Maximum results', '20')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (query: string, options: {
    mode: string; repo?: string; pattern?: string;
    maxResults: string; json?: boolean;
  }) => {
    try {
      const { ScmClient } = await import('./scm/client.js');
      const client = new ScmClient();
      const repo = options.repo || path.basename(process.cwd());

      const results = await client.search(repo, {
        query,
        mode: options.mode as any,
        file_patterns: options.pattern ? [options.pattern] : undefined,
        max_results: parseInt(options.maxResults) || 20,
      });

      if (options.json) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        console.log(`🔍 ${results.total_matches} match(es) in ${results.search_time_ms}ms\n`);
        for (const r of results.results) {
          console.log(`  ${r.file}:${r.line_number}  (score: ${r.score})`);
          console.log(`    ${r.content.trim()}\n`);
        }
        if (results.truncated) console.log(`  ... truncated. Use --max-results to see more.`);
      }
    } catch (err) {
      console.error(`Search failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

scmCmd
  .command('review <files...>')
  .description('AI code review — security, performance, and style analysis')
  .option('-r, --repo <owner/name>', 'Target repo')
  .option('--hipaa', 'Enable HIPAA compliance check')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (filePaths: string[], options: { repo?: string; hipaa?: boolean; json?: boolean }) => {
    try {
      const fs = await import('fs');
      const { ScmClient } = await import('./scm/client.js');
      const client = new ScmClient();
      const repo = options.repo || path.basename(process.cwd());

      const files = filePaths.map(fp => ({
        name: path.basename(fp),
        content: fs.readFileSync(path.resolve(fp), 'utf-8'),
      }));

      const result = await client.review(repo, files, { hipaa: options.hipaa });

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const icon = result.review.overall_score >= 80 ? '✅' : result.review.overall_score >= 60 ? '⚠️' : '❌';
        console.log(`${icon} AI Review Score: ${result.review.overall_score}/100`);
        console.log(`   Findings: ${result.review.total_findings} | Auto-approve: ${result.review.auto_approve ? 'yes' : 'no'}`);
        if (result.hipaa) {
          const h = result.hipaa;
          console.log(`${h.compliant ? '✅' : '❌'} HIPAA: ${h.compliant ? 'Compliant' : 'VIOLATIONS'} (score: ${h.score})`);
        }
      }
    } catch (err) {
      console.error(`Review failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

scmCmd
  .command('scan <files...>')
  .description('Security scan — secret detection, license compliance, Dockerfile best practices')
  .option('-r, --repo <owner/name>', 'Target repo')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (filePaths: string[], options: { repo?: string; json?: boolean }) => {
    try {
      const fs = await import('fs');
      const { ScmClient } = await import('./scm/client.js');
      const client = new ScmClient();
      const repo = options.repo || path.basename(process.cwd());

      const files = filePaths.map(fp => ({
        name: path.basename(fp),
        content: fs.readFileSync(path.resolve(fp), 'utf-8'),
      }));

      const result = await client.scan(repo, files);

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const icon = result.summary.pass ? '✅' : '❌';
        console.log(`${icon} Security Scan: ${result.summary.total_findings} finding(s)`);
        if (result.summary.critical > 0) console.log(`   🔴 Critical: ${result.summary.critical}`);
        if (result.summary.high > 0) console.log(`   🟠 High: ${result.summary.high}`);
        if (result.summary.medium > 0) console.log(`   🟡 Medium: ${result.summary.medium}`);
        console.log(`   Duration: ${result.summary.scan_duration_ms}ms`);
      }
    } catch (err) {
      console.error(`Scan failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

scmCmd
  .command('dora')
  .description('Show DORA metrics for the current project')
  .option('-r, --repo <owner/name>', 'Target repo')
  .option('-p, --period <period>', 'Period label (e.g. "2024-Q4")')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (options: { repo?: string; period?: string; json?: boolean }) => {
    try {
      const { ScmClient } = await import('./scm/client.js');
      const client = new ScmClient();
      const repo = options.repo || path.basename(process.cwd());

      const dora = await client.dora(repo, options.period);

      if (options.json) {
        console.log(JSON.stringify(dora, null, 2));
      } else {
        console.log(`📊 DORA Metrics — ${dora.period}`);
        console.log(`   Deploy Frequency: ${dora.deployment_frequency.value.toFixed(2)}/day (${dora.deployment_frequency.level})`);
        console.log(`   Lead Time:        ${dora.lead_time.value.toFixed(1)}h (${dora.lead_time.level})`);
        console.log(`   Change Failure:   ${dora.change_failure_rate.value.toFixed(1)}% (${dora.change_failure_rate.level})`);
        console.log(`   MTTR:             ${dora.mttr.value.toFixed(1)}h (${dora.mttr.level})`);
        console.log(`   Overall:          ${dora.overall_level.toUpperCase()}`);
      }
    } catch (err) {
      console.error(`DORA failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

// ─── prism savings ────────────────────────────────────────────
// Surfaces the local-serving meter outside an MCP host. Reports TOKENS, not
// money — see the header of tools/savingsHandler.ts for why a dollar figure
// would be fabricated.
program
  .command('savings')
  .description('Show token volume displaced by local serving (all time by default)')
  .option('-p, --period <period>', 'Window: all | month | week | session', 'all')
  .option('-d, --days <n>', 'Custom trailing window in days (overrides --period)')
  .option('--team', 'Show the team roll-up from the portal (if your plan includes it; members who opted in)')
  .option('--workspace <id>', 'Workspace id for --team')
  .option('--sync-enable', 'Opt in to savings sync (if your plan includes it): daily COUNTERS only, never content')
  .option('--sync-disable', 'Opt out of savings sync')
  .option('--sync-now', 'Push the trailing window of daily counters now (requires sync enabled first)')
  .option('--json', 'Emit machine-readable JSON output')
  .action(async (options: { period?: string; days?: string; team?: boolean; workspace?: string;
                            syncEnable?: boolean; syncDisable?: boolean; syncNow?: boolean; json?: boolean }) => {
    try {
      if (options.syncEnable || options.syncDisable) {
        const { setSetting } = await import('./storage/configStorage.js');
        await setSetting('PRISM_SAVINGS_SYNC', options.syncEnable ? '1' : '0');
        console.log(options.syncEnable
          ? 'Savings sync enabled. What leaves this machine: per-day call/token COUNTERS only — '
            + 'never prompts, completions, or project names. Disable anytime with --sync-disable.'
          : 'Savings sync disabled. Nothing further leaves this machine on this channel.');
        if (!options.syncNow) return;
      }
      if (options.syncNow) {
        const { pushSavings } = await import('./sync/savingsSync.js');
        const r = await pushSavings();
        if (r.pushed) { console.log(`Pushed ${r.days} day row(s) of counters.`); return; }
        console.error(`Not pushed: ${r.reason}`);
        process.exit(r.reason === 'nothing_to_push' || r.reason === 'disabled' ? 0 : 1);
      }
      if (options.team) {
        const { fetchTeamSavings, renderTeamSavings } = await import('./sync/savingsSync.js');
        const teamDays = options.days !== undefined ? Math.floor(Number(options.days)) : 30;
        if (!Number.isFinite(teamDays) || teamDays <= 0) {
          console.error(`--days expects a positive number, got "${options.days}".`);
          process.exit(1);
        }
        const result = await fetchTeamSavings(options.workspace, teamDays);
        if (!result.ok) {
          console.error(result.reason === 'not_entitled'
            ? 'Team savings needs a plan that includes team features, and workspace membership.'
            : `Team savings unavailable: ${result.reason}`);
          process.exit(1);
        }
        console.log(options.json ? JSON.stringify(result.team, null, 2) : renderTeamSavings(result.team));
        return;
      }
      const { queryLocalSavings } = await import('./storage/inferMetricsLedger.js');
      const { renderSavings, sessionSavings, windowStart } = await import('./tools/savingsHandler.js');

      const raw = (options.days !== undefined && options.period === undefined ? 'all' : (options.period ?? 'all')).toLowerCase();
      if (!['all', 'month', 'week', 'session'].includes(raw)) {
        console.error(`Unknown period "${raw}" — expected all, month, week, or session.`);
        process.exit(1);
      }
      const period = raw as 'all' | 'month' | 'week' | 'session';
      let days: number | undefined;
      if (options.days !== undefined) {
        days = Number(options.days);
        if (!Number.isFinite(days) || days <= 0) {
          console.error(`--days expects a positive number, got "${options.days}".`);
          process.exit(1);
        }
        days = Math.floor(days);
      }

      // A CLI invocation is a fresh process, so the in-memory session
      // accumulators are always empty here. Say so rather than printing a
      // truthful-but-useless zero that reads as "local serving does nothing".
      if (period === 'session') {
        console.error('Note: `prism savings --period session` runs in a new process with no ' +
                      'session history. Use the local_savings MCP tool inside a host session, ' +
                      'or --period month/all for the durable ledger.');
      }

      const data = period === 'session'
        ? sessionSavings()
        : await queryLocalSavings(windowStart(period, Date.now(), days));

      if (!data) {
        console.error('Inference ledger unavailable — no durable figure can be reported.');
        process.exit(1);
      }

      const rendered = renderSavings(data, period, days);
      console.log(options.json ? JSON.stringify(rendered.data, null, 2) : rendered.text);
    } catch (err) {
      console.error(`savings failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

// ─── prism handoff ────────────────────────────────────────────
// Cross-machine handoff sync controls ('sync' was taken by cross-backend
// data synchronization above — a collision the stale local dist hid until
// CI built fresh). Push happens automatically on session_save_handoff once
// enabled; everything E2E lives in src/crypto/.
program
  .command('handoff <action> [project]')
  .description('Cross-machine handoff sync (E2E): enable | disable | status | pull <project> | devices')
  .action(async (action: string, project?: string) => {
    try {
      switch (action) {
        case 'enable':
        case 'disable': {
          const { setSetting } = await import('./storage/configStorage.js');
          await setSetting('PRISM_HANDOFF_SYNC', action === 'enable' ? '1' : '0');
          console.log(action === 'enable'
            ? 'Handoff sync enabled. On each session_save_handoff, the handoff is sealed to your '
              + 'account devices (end-to-end encrypted — the relay stores ciphertext only) and uploaded. '
              + 'Needs a plan that includes it; disable anytime with: prism handoff disable'
            : 'Handoff sync disabled. Nothing further leaves this machine on this channel.');
          return;
        }
        case 'status': {
          const enabled = process.env.PRISM_HANDOFF_SYNC === '1' ||
            (process.env.PRISM_HANDOFF_SYNC !== '0' &&
             ['1', 'true'].includes((await (await import('./storage/configStorage.js')).getSetting('PRISM_HANDOFF_SYNC', '')).trim().toLowerCase()));
          const { loadOrCreateDeviceIdentity } = await import('./crypto/deviceKeys.js');
          const id = loadOrCreateDeviceIdentity();
          console.log(`Handoff sync: ${enabled ? 'ENABLED' : 'disabled'}`);
          console.log(`This device: ${id.keyId}${id.created ? ' (key created just now)' : ''}`);
          return;
        }
        case 'pull': {
          if (!project) { console.error('Usage: prism handoff pull <project>'); process.exit(1); }
          const { pullHandoff, renderPulledHandoff } = await import('./sync/handoffSync.js');
          const r = await pullHandoff(project);
          console.log(renderPulledHandoff(r));
          if (!r.ok) process.exit(1);
          return;
        }
        case 'devices': {
          const { getSynaluxJwt } = await import('./utils/synaluxJwt.js');
          const jwt = await getSynaluxJwt();
          if (!jwt) { console.error('No portal credentials — sign in first.'); process.exit(1); }
          const base = (process.env.PRISM_SYNALUX_BASE_URL?.trim() || process.env.SYNALUX_BASE_URL?.trim() ||
            (await import('./config.js')).PRISM_SYNALUX_BASE_URL || '').replace(/\/+$/, '');
          const res = await fetch(`${base}/api/v1/prism/sync/devices`, {
            headers: { Authorization: `Bearer ${jwt}` }, signal: AbortSignal.timeout(10_000) });
          if (!res.ok) { console.error(`Device list unavailable (HTTP ${res.status}).`); process.exit(1); }
          const data = await res.json() as { devices: Array<{ device_id: string; label: string | null; last_seen_at: string; revoked: boolean }> };
          for (const d of data.devices) {
            console.log(`${d.revoked ? '✗ (revoked)' : '✓'} ${d.device_id}  ${d.label ?? ''}  last seen ${d.last_seen_at}`);
          }
          console.log('Revoke a lost machine via the portal dashboard.');
          return;
        }
        default:
          console.error(`Unknown action "${action}" — expected enable | disable | status | pull | devices.`);
          process.exit(1);
      }
    } catch (err) {
      console.error(`sync failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

// ─── prism update-models ──────────────────────────────────────
// Standalone model convergence: pull each installed prism-coder tier from
// the registry and repair its local alias. connect runs this automatically;
// this command is for updating models without touching host configuration.
program
  .command('update-models')
  .description('Pull installed prism-coder models from the registry and repair stale local aliases')
  .option('--dry-run', 'Print what would be pulled/re-aliased without executing')
  .action(async (options: { dryRun?: boolean }) => {
    const { runOllamaConverge } = await import('./modelConvergeRunner.js');
    const { convergeFailed } = await import('./utils/modelConverge.js');
    const outcomes = await runOllamaConverge({ dryRun: options.dryRun === true });
    if (convergeFailed(outcomes)) process.exitCode = 1;
  });

// ─── prism register-models ────────────────────────────────────
// Convenience: alias the namespaced prism-coder tags to the bare tags
// some external tooling expects. The MCP picker handles both forms
// natively as of v15.5, so this command is OPTIONAL — useful only
// when a user wants to run a tier with `ollama run` directly,
// or for tools that pre-date the picker's namespace fallback.

program
  .command('register-models')
  .description('Alias namespaced prism-coder Ollama tags to bare tags (optional convenience)')
  .option('-u, --url <url>', 'Ollama base URL', process.env.PRISM_LOCAL_LLM_URL || 'http://localhost:11434')
  .option('--dry-run', 'Print what would be aliased without running ollama cp')
  .action(async (options: { url: string; dryRun?: boolean }) => {
    type OllamaModel = { name: string };
    let installed: OllamaModel[] = [];
    try {
      const res = await fetch(`${options.url}/api/tags`, { signal: AbortSignal.timeout(3_000) });
      if (!res.ok) {
        console.error(`Ollama /api/tags returned HTTP ${res.status}. Is Ollama running at ${options.url}?`);
        process.exit(1);
      }
      const data = (await res.json()) as { models?: OllamaModel[] };
      installed = data.models ?? [];
    } catch (err) {
      console.error(`Cannot reach Ollama at ${options.url}: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    const installedNames = new Set(installed.map(m => m.name));
    const candidates = installed
      .map(m => m.name)
      .filter(n => /\/prism-coder:/.test(n))
      .map(n => ({ from: n, to: n.replace(/^[^/]+\//, '') }))
      .filter(({ to }) => !installedNames.has(to));

    if (candidates.length === 0) {
      console.log('Nothing to do — no namespaced prism-coder tags need aliasing.');
      return;
    }

    console.log(`Found ${candidates.length} model(s) to alias:`);
    for (const { from, to } of candidates) {
      console.log(`  ${from}  →  ${to}`);
    }

    if (options.dryRun) {
      console.log('\n(dry-run — no changes made)');
      return;
    }

    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const exec = promisify(execFile);

    let ok = 0;
    let fail = 0;
    for (const { from, to } of candidates) {
      try {
        await exec('ollama', ['cp', from, to]);
        console.log(`  ✓ aliased ${to}`);
        ok++;
      } catch (err) {
        console.error(`  ✗ ${from} → ${to}: ${err instanceof Error ? err.message : String(err)}`);
        fail++;
      }
    }
    console.log(`\nDone. Aliased ${ok}, failed ${fail}.`);
    if (fail > 0) process.exit(1);
  });

if (process.argv[2] === 'browser') {
  try {
    const exitCode = await runBrowserCli(process.argv.slice(3));
    if (exitCode !== 0) process.exitCode = exitCode;
  } catch (err) {
    console.error(`Prism Browser failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
} else {
  await program.parseAsync(process.argv);
}
