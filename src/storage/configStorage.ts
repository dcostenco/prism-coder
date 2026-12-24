import type { Client } from "@libsql/client";
import { openDatabase } from "./openDatabase.js";
import { resolve, dirname } from "path";
import { homedir } from "os";
import { existsSync } from "fs";
import { mkdirUsableSync } from "../utils/usableDirectory.js";
import { createHash, randomUUID } from "node:crypto";
import type { PipelineState } from './interface.js';

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// We use a small, dedicated DB just for configuration settings.
// This solves the chicken-and-egg problem: we need to know WHICH
// storage backend to boot *before* we can use that backend.
//
// Stored in ~/.prism-mcp/prism-config.db — the same root directory
// used by sqlite.ts and autoCapture.ts for all Prism files.
//
// ⚡ BOOT SETTINGS NOTE:
//   Settings in this store that affect server initialization (e.g.
//   PRISM_STORAGE, PRISM_ENABLE_HIVEMIND) are read only at startup.
//   Changing them at runtime requires a server restart to take effect.
//   Runtime-only settings (e.g. dashboard_theme) take effect immediately.
const CONFIG_PATH = process.env.PRISM_CONFIG_PATH
  ? resolve(process.env.PRISM_CONFIG_PATH)
  : resolve(homedir(), ".prism-mcp", "prism-config.db");

let configClient: Client | null = null;
let initialized = false;

// ─── In-memory settings cache ──────────────────────────────────────
// Preloaded during initConfigStorage() so that hot-path MCP handlers
// (e.g. ReadResourceRequestSchema) can read settings synchronously
// without opening an additional SQLite round-trip and stalling the
// MCP stdio handshake (which causes a black-screen on startup).
let settingsCache: Record<string, string> | null = null; // assigned as Object.create(null) below

function getClient() {
  if (!configClient) {
    // Ensure the directory exists before opening the DB.
    // In Docker/CI (e.g. Glama), ~/.prism-mcp/ doesn't exist yet,
    // and libSQL throws SQLITE_CANTOPEN (error 14) without it.
    const dir = dirname(CONFIG_PATH);
    if (!existsSync(dir)) {
      // Not plain mkdirSync: recursive creation is umask-masked at every level,
      // and this directory holds the entitlement snapshot, so it must be private
      // and enterable regardless of the umask Prism happens to inherit.
      mkdirUsableSync(dir);
    }
    // Every host window's server shares this file, and the library's own waiting time is zero.
    // Five seconds is far beyond any transaction here and turns contention into queueing.
    configClient = openDatabase(CONFIG_PATH, ["busy_timeout = 5000"]);
    // WAL is what ends the starvation: without it every reader blocks the writer, and many windows
    // read this file near-continuously. It is stored in the file. Fire-and-forget: a failure must
    // never block storage init.
    void configClient.execute("PRAGMA journal_mode = WAL").catch(() => {});
  }
  return configClient;
}

export async function initConfigStorage() {
  if (initialized) return;

  try {
    const client = getClient();
    await client.execute(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS prism_managed_skills (
        name TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        generation TEXT NOT NULL,
        owner TEXT NOT NULL DEFAULT 'prism',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS session_context_receipts (
        conversation_hash TEXT NOT NULL,
        project_hash TEXT NOT NULL,
        project TEXT NOT NULL,
        boundaries_version TEXT NOT NULL,
        loaded_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        PRIMARY KEY (conversation_hash, project_hash)
      )
    `);
    await client.execute(`CREATE TABLE IF NOT EXISTS dark_factory_authority (
      pipeline_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, project TEXT NOT NULL,
      user_id TEXT NOT NULL, started_at TEXT NOT NULL, spec_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    // On its own: a failure here must not leave the settings cache empty.
    try {
      await client.execute(`CREATE TABLE IF NOT EXISTS dark_factory_progress (
        pipeline_id TEXT PRIMARY KEY, status TEXT NOT NULL, progress_json TEXT NOT NULL
      )`);
    } catch (err) {
      console.error(`[configStorage] Failed to create the Factory job record table (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }
    await client.execute(`CREATE TABLE IF NOT EXISTS dark_factory_execution_leases (
      pipeline_id TEXT PRIMARY KEY, token TEXT NOT NULL, expires_at INTEGER NOT NULL, reclaimed INTEGER NOT NULL DEFAULT 0
    )`);
    await client.execute(`CREATE TABLE IF NOT EXISTS dark_factory_poll_schedule (
      scope TEXT PRIMARY KEY, token TEXT NOT NULL, expires_at INTEGER NOT NULL,
      next_poll_at INTEGER NOT NULL, idle_ms INTEGER NOT NULL, wake_version INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL DEFAULT '[]'
    )`);

    // Preload all rows into the cache so subsequent reads are zero-cost.
    const rs = await client.execute("SELECT key, value FROM system_settings");
    settingsCache = Object.create(null) as Record<string, string>;
    const cache = settingsCache;
    for (const row of rs.rows) {
      const k = row.key as string;
      if (!PROTO_KEYS.has(k)) cache[k] = row.value as string;
    }
  } catch (err) {
    // Graceful degradation: if the DB can't be opened (e.g. read-only
    // filesystem in a sandboxed container), fall back to an empty cache.
    // getSettingSync() will return defaults; getSetting()/setSetting()
    // will attempt to re-open the DB on first call.
    console.error(`[configStorage] Failed to initialize (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    settingsCache = Object.create(null);
  }

  initialized = true;
}

export interface ManagedPlatformSkill {
  name: string;
  content: string;
  digest: string;
}

export interface ManagedSkillManifestState {
  generation: string;
  tier: string;
  routingVersion: number;
  skills: ManagedPlatformSkill[];
}

/**
 * Atomically applies a complete platform-skill snapshot.
 *
 * Ownership is recorded separately from the existing `skill:*` namespace so
 * a tier downgrade can remove only rows previously written by Prism. Role and
 * user-local skill rows are never inferred to be managed and are never pruned.
 */
export async function applyManagedSkillManifest(state: ManagedSkillManifestState): Promise<void> {
  await initConfigStorage();
  if (state.skills.length === 0) throw new Error("Refusing to apply an empty skill manifest");

  const client = getClient();
  const names = state.skills.map((skill) => skill.name);
  const placeholders = names.map(() => "?").join(", ");
  const statements: Array<{ sql: string; args: Array<string | number> }> = [];

  for (const skill of state.skills) {
    statements.push({
      sql: `
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `,
      args: [`skill:${skill.name}`, skill.content],
    });
  }

  // Delete content only when the ownership table proves Prism wrote it and
  // the complete replacement snapshot no longer contains it.
  statements.push({
    sql: `
      DELETE FROM system_settings
      WHERE key IN (
        SELECT 'skill:' || name FROM prism_managed_skills
        WHERE name NOT IN (${placeholders})
      )
    `,
    args: names,
  });
  statements.push({
    sql: `DELETE FROM prism_managed_skills WHERE name NOT IN (${placeholders})`,
    args: names,
  });

  for (const skill of state.skills) {
    statements.push({
      sql: `
        INSERT INTO prism_managed_skills (name, digest, generation, owner, updated_at)
        VALUES (?, ?, ?, 'prism', CURRENT_TIMESTAMP)
        ON CONFLICT(name) DO UPDATE SET
          digest = excluded.digest,
          generation = excluded.generation,
          owner = 'prism',
          updated_at = CURRENT_TIMESTAMP
      `,
      args: [skill.name, skill.digest, state.generation],
    });
  }

  for (const [key, value] of [
    ["skill_manifest:generation", state.generation],
    ["skill_manifest:tier", state.tier],
    ["skill_manifest:routing_version", String(state.routingVersion)],
    ["skill_manifest:owner", "prism"],
    ["skill_manifest:names", JSON.stringify(names)],
  ] as const) {
    statements.push({
      sql: `
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `,
      args: [key, value],
    });
  }

  // libSQL batch("write") is one transaction: a failed statement rolls back
  // content, ownership, digests, and generation together.
  await client.batch(statements, "write");

  // Refresh only after commit so synchronous readers never observe a future
  // generation paired with stale skill content. A cache read failure must not
  // make callers mistake an already-committed downgrade for a rolled-back DB
  // write and skip native entitlement cleanup. Session loading refreshes again
  // before activation and therefore fails closed until the DB is readable.
  try {
    await refreshConfigStorageCache();
  } catch (error) {
    console.error(`[configStorage] Managed skill manifest committed but cache refresh failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Reload settings written by another Prism process into this process's cache. */
export async function refreshConfigStorageCache(): Promise<void> {
  await initConfigStorage();
  const rs = await getClient().execute("SELECT key, value FROM system_settings");
  const refreshed = Object.create(null) as Record<string, string>;
  for (const row of rs.rows) {
    const key = row.key as string;
    if (!PROTO_KEYS.has(key)) refreshed[key] = row.value as string;
  }
  settingsCache = refreshed;
}

/**
 * Synchronous setting read — served from the in-memory cache.
 * Returns defaultValue if the cache hasn't been populated yet (e.g. very
 * early startup before initConfigStorage() has been called) or if the key
 * doesn't exist. Safe to call from any MCP request handler without triggering
 * a SQLite round-trip.
 */
export function getSettingSync(key: string, defaultValue = ""): string {
  if (!settingsCache) return defaultValue;
  return settingsCache[key] ?? defaultValue;
}

export interface SessionContextReceipt {
  conversationHash: string;
  projectHash: string;
  project: string;
  boundariesVersion: string;
  loadedAt: number;
  lastSeen: number;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function validateSessionContextReceipt(receipt: SessionContextReceipt): void {
  if (!SHA256_HEX_RE.test(receipt.conversationHash) ||
      !SHA256_HEX_RE.test(receipt.projectHash) ||
      !receipt.project.trim() ||
      !receipt.boundariesVersion.trim() ||
      !Number.isFinite(receipt.loadedAt) ||
      !Number.isFinite(receipt.lastSeen)) {
    throw new Error("Invalid session context receipt");
  }
}

/**
 * Persists only hashes of the caller-supplied identifiers. The project name is
 * retained so recovery can verify that a hash lookup did not cross scopes.
 * Expired rows are pruned in the same transaction to keep the local table
 * bounded by active sessions rather than process lifetime.
 */
export async function saveSessionContextReceipt(
  receipt: SessionContextReceipt,
  expiresBefore: number,
): Promise<void> {
  validateSessionContextReceipt(receipt);
  if (!Number.isFinite(expiresBefore)) throw new Error("Invalid session receipt expiry");

  await initConfigStorage();
  const client = getClient();
  await client.batch([
    {
      sql: "DELETE FROM session_context_receipts WHERE last_seen < ?",
      args: [expiresBefore],
    },
    {
      sql: `
        INSERT INTO session_context_receipts (
          conversation_hash,
          project_hash,
          project,
          boundaries_version,
          loaded_at,
          last_seen
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_hash, project_hash) DO UPDATE SET
          project = excluded.project,
          boundaries_version = excluded.boundaries_version,
          loaded_at = excluded.loaded_at,
          last_seen = excluded.last_seen
      `,
      args: [
        receipt.conversationHash,
        receipt.projectHash,
        receipt.project,
        receipt.boundariesVersion,
        receipt.loadedAt,
        receipt.lastSeen,
      ],
    },
  ], "write");
}

export async function getSessionContextReceipt(
  conversationHash: string,
  projectHash: string,
): Promise<SessionContextReceipt | null> {
  if (!SHA256_HEX_RE.test(conversationHash) || !SHA256_HEX_RE.test(projectHash)) {
    return null;
  }

  await initConfigStorage();
  const rs = await getClient().execute({
    sql: `
      SELECT project, boundaries_version, loaded_at, last_seen
      FROM session_context_receipts
      WHERE conversation_hash = ? AND project_hash = ?
      LIMIT 1
    `,
    args: [conversationHash, projectHash],
  });
  if (rs.rows.length === 0) return null;

  const row = rs.rows[0];
  const receipt: SessionContextReceipt = {
    conversationHash,
    projectHash,
    project: String(row.project ?? ""),
    boundariesVersion: String(row.boundaries_version ?? ""),
    loadedAt: Number(row.loaded_at),
    lastSeen: Number(row.last_seen),
  };
  try {
    validateSessionContextReceipt(receipt);
    return receipt;
  } catch {
    return null;
  }
}

export async function getSetting(key: string, defaultValue = "", options: { fresh?: boolean } = {}): Promise<string> {
  await initConfigStorage();
  // Serve from cache when warm (the common case after startup).
  if (!options.fresh && settingsCache && key in settingsCache) {
    return settingsCache[key];
  }
  const client = getClient();
  const rs = await client.execute({
    sql: "SELECT value FROM system_settings WHERE key = ?",
    args: [key],
  });

  if (rs.rows.length > 0) {
    const value = rs.rows[0].value as string;
    // Populate cache entry for future reads.
    if (settingsCache && !PROTO_KEYS.has(key)) settingsCache[key] = value;
    return value;
  }
  return defaultValue;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await initConfigStorage();
  const client = getClient();

  // Retry with exponential backoff for SQLITE_BUSY (concurrent writes).
  // The dashboard and load tests can fire many parallel setting saves.
  const MAX_RETRIES = 5;
  const BASE_DELAY_MS = 20;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      await client.execute({
        sql: `
          INSERT INTO system_settings (key, value, updated_at) 
          VALUES (?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
        `,
        args: [key, value],
      });
      // Keep the cache in sync so getSettingSync() reflects the new value immediately.
      if (settingsCache && typeof key === "string" && !PROTO_KEYS.has(key)) {
        settingsCache[key] = value;
      }
      return; // Success — exit
    } catch (err: any) {
      const isBusy = err?.code === "SQLITE_BUSY" || err?.rawCode === 5;
      if (isBusy && attempt < MAX_RETRIES) {
        // Exponential backoff + jitter
        const delay = BASE_DELAY_MS * Math.pow(2, attempt) + Math.random() * 10;
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err; // Not SQLITE_BUSY or retries exhausted
    }
  }
}

/** One conditional statement: stale previews cannot overwrite newer settings. */
export async function compareAndSetSetting(key: string, value: string, expected: Record<string, string | null>): Promise<boolean> {
  if (!Object.hasOwn(expected, key)) throw new Error("settings_expected_value_required");
  await initConfigStorage();
  const args: (string | null)[] = [key, value];
  const conditions = Object.entries(expected).map(([name, previous]) => {
    if (previous === null) { args.push(name); return "NOT EXISTS (SELECT 1 FROM system_settings WHERE key = ?)"; }
    args.push(name, previous); return "EXISTS (SELECT 1 FROM system_settings WHERE key = ? AND value = ?)";
  });
  const result = await getClient().execute({
    sql: `INSERT INTO system_settings (key, value, updated_at) SELECT ?, ?, CURRENT_TIMESTAMP
      WHERE ${conditions.join(" AND ")}
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, args,
  });
  if (result.rowsAffected !== 1) return false;
  if (settingsCache && !PROTO_KEYS.has(key)) settingsCache[key] = value;
  return true;
}

export async function getAllSettings(): Promise<Record<string, string>> {
  await initConfigStorage();
  // Return a snapshot of the cache (avoids a redundant DB round-trip).
  if (settingsCache) {
    return { ...settingsCache };
  }
  const client = getClient();
  const rs = await client.execute("SELECT key, value FROM system_settings");

  const settings: Record<string, string> = Object.create(null);
  for (const row of rs.rows) {
    const k = row.key as string;
    if (!PROTO_KEYS.has(k)) settings[k] = row.value as string;
  }
  return settings;
}

/** How far a job is, as this computer saw it. It counts over what the server's row says. */
export type FactoryRecord = Pick<PipelineState, 'status' | 'current_step' | 'iteration' | 'eval_revisions' | 'notes' | 'error' | 'contract_payload'>;
export interface FactoryAuthorityPipeline extends Partial<FactoryRecord> {
  id: string; project: string; user_id: string; started_at: string; spec: unknown;
}
export const DEFAULT_FACTORY_LEASE_MS = 30_000;
export const FACTORY_LEASE_RENEW_MS = 10_000;
export const MAX_FACTORY_IDLE_POLL_MS = 5 * 60_000;

/** Discovery scheduling only; this never grants pipeline execution authority. */
export async function claimFactoryPoll(scope: string, baseMs: number, now = Date.now()) {
  if (!scope || !Number.isSafeInteger(baseMs) || baseMs < 1) throw new Error('Invalid Factory polling schedule');
  await initConfigStorage();
  const token = randomUUID();
  const result = await getClient().execute({
    sql: `INSERT INTO dark_factory_poll_schedule (scope,token,expires_at,next_poll_at,idle_ms,wake_version)
      VALUES (?,?,?,0,0,0) ON CONFLICT(scope) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at
      WHERE dark_factory_poll_schedule.expires_at<=? AND dark_factory_poll_schedule.next_poll_at<=?
      RETURNING idle_ms,wake_version`,
    args: [scope, token, now + DEFAULT_FACTORY_LEASE_MS, now, now],
  });
  if (result.rows.length !== 1) return null;
  const previousIdle = Number(result.rows[0].idle_ms);
  const wakeVersion = Number(result.rows[0].wake_version);
  return {
    renew: async (at = Date.now()) => {
      const renewed = await getClient().execute({sql: `UPDATE dark_factory_poll_schedule SET expires_at=? WHERE scope=? AND token=? AND expires_at>?`, args: [at + DEFAULT_FACTORY_LEASE_MS, scope, token, at]});
      return renewed.rowsAffected === 1;
    },
    finish: async (outcome: 'idle' | 'busy' | 'failed', at = Date.now(), candidates: PipelineState[] = []) => {
      // Only a successful, empty scan may lengthen the idle interval.
      const delay = outcome === 'idle' ? Math.min(Math.max(baseMs, MAX_FACTORY_IDLE_POLL_MS), Math.max(baseMs, previousIdle * 2)) : baseMs;
      // A job submitted during discovery must survive this scan's completion.
      await getClient().execute({
        sql: `UPDATE dark_factory_poll_schedule SET token='',expires_at=0,
          next_poll_at=CASE WHEN wake_version=? THEN ? ELSE 0 END,
          idle_ms=CASE WHEN wake_version=? THEN ? ELSE 0 END,
          snapshot_json=CASE WHEN ?='failed' THEN snapshot_json ELSE ? END
          WHERE scope=? AND token=? AND expires_at>?`,
        // Failed scans share the base retry cadence without idle backoff. Active workers use
        // the shared snapshot even when the next discovery scan is not due.
        args: [wakeVersion, now + delay, wakeVersion, outcome === 'idle' ? delay : 0,
          outcome, JSON.stringify(candidates), scope, token, at],
      });
    },
  };
}

/** A discovery hint only; callers must still verify receipts and claim an execution lease. */
export async function readFactoryPollSnapshot(scope: string): Promise<{ candidates: PipelineState[]; scanning: boolean }> {
  await initConfigStorage();
  const result = await getClient().execute({sql: `SELECT snapshot_json,expires_at FROM dark_factory_poll_schedule WHERE scope=?`, args: [scope]});
  if (result.rows.length === 0) return {candidates: [], scanning: false};
  const candidates: unknown = JSON.parse(String(result.rows[0].snapshot_json));
  if (!Array.isArray(candidates) || candidates.some(p => !p || typeof p !== 'object'
    || typeof p.id !== 'string' || typeof p.project !== 'string' || typeof p.user_id !== 'string'
    || typeof p.spec !== 'string' || !Number.isFinite(Date.parse(p.started_at))
    || !Number.isFinite(Date.parse(p.updated_at)) || !['PENDING','RUNNING'].includes(p.status))) {
    throw new Error('Invalid Factory discovery snapshot');
  }
  return {candidates: candidates as PipelineState[], scanning: Number(result.rows[0].expires_at) > Date.now()};
}

export async function wakeFactoryPolling(scope: string): Promise<void> {
  await initConfigStorage();
  await getClient().execute({
    sql: `INSERT INTO dark_factory_poll_schedule (scope,token,expires_at,next_poll_at,idle_ms,wake_version)
      VALUES (?,'',0,0,0,1) ON CONFLICT(scope) DO UPDATE SET next_poll_at=0,idle_ms=0,wake_version=dark_factory_poll_schedule.wake_version+1`,
    args: [scope],
  });
}
function authorityFingerprint(p: FactoryAuthorityPipeline): string {
  const parsed = Date.parse(p.started_at);
  if (!Number.isFinite(parsed)) throw new Error("Invalid Factory pipeline start time");
  const normalized = { id: p.id, project: p.project, user_id: p.user_id, started_at: new Date(parsed).toISOString(), spec: p.spec };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}
/** The stored form of a record. Every key is always there, or the server's value would show through the merge. */
function recordColumns(r: Partial<FactoryRecord>): [string, string] {
  return [r.status ?? 'PENDING', JSON.stringify({
    current_step: r.current_step ?? 'INIT', iteration: r.iteration ?? 0, eval_revisions: r.eval_revisions ?? 0,
    notes: r.notes ?? null, error: r.error ?? null, contract_payload: r.contract_payload ?? null,
  })];
}
const recordQuery = (id: string) => ({ sql: `SELECT status,progress_json FROM dark_factory_progress WHERE pipeline_id=?`, args: [id] });
function recordOf(row: Record<string, unknown> | undefined): FactoryRecord | null {
  return row ? { ...JSON.parse(String(row.progress_json)), status: row.status as FactoryRecord['status'] } : null;
}
export async function readFactoryRecord(id: string): Promise<FactoryRecord | null> {
  await initConfigStorage(); const rs = await getClient().execute(recordQuery(id));
  return recordOf(rs.rows[0]);
}
/** A stop on this computer, in one write: an open record ends as ABORTED, and an ended job loses its lease. */
export async function stopFactoryRecord(id: string, reason: string): Promise<{ record: FactoryRecord | null; endedNow: boolean }> {
  await initConfigStorage();
  const [ended, , read] = await getClient().batch([
    { sql: `UPDATE dark_factory_progress SET status='ABORTED',progress_json=json_set(progress_json,'$.error',?) WHERE pipeline_id=? AND status IN ('PENDING','RUNNING')`, args: [reason, id] },
    { sql: `UPDATE dark_factory_execution_leases SET token='',expires_at=0,reclaimed=0 WHERE pipeline_id=? AND EXISTS (SELECT 1 FROM dark_factory_progress WHERE pipeline_id=? AND status IN ('COMPLETED','FAILED','ABORTED'))`, args: [id, id] },
    recordQuery(id),
  ], 'write');
  return { record: recordOf(read.rows[0]), endedNow: ended.rowsAffected === 1 };
}
export async function registerFactoryAuthority(p: FactoryAuthorityPipeline): Promise<string> {
  await initConfigStorage(); const fingerprint = authorityFingerprint(p);
  await getClient().batch([
    { sql: `INSERT INTO dark_factory_authority (pipeline_id,fingerprint,project,user_id,started_at,spec_json,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(pipeline_id) DO NOTHING`, args: [p.id, fingerprint, p.project, p.user_id, p.started_at, JSON.stringify(p.spec), Date.now()] },
    { sql: `INSERT INTO dark_factory_progress (pipeline_id,status,progress_json) SELECT ?,?,? FROM dark_factory_authority WHERE pipeline_id=? AND fingerprint=? ON CONFLICT(pipeline_id) DO NOTHING`, args: [p.id, ...recordColumns(p), p.id, fingerprint] },
  ], 'write');
  const existing = await getClient().execute({ sql: `SELECT fingerprint FROM dark_factory_authority WHERE pipeline_id=?`, args: [p.id] });
  if (existing.rows[0]?.fingerprint !== fingerprint) throw new Error("Factory authority fingerprint mismatch");
  return fingerprint;
}
export async function isFactoryAuthorized(p: FactoryAuthorityPipeline): Promise<boolean> {
  await initConfigStorage(); const rs = await getClient().execute({ sql: `SELECT fingerprint FROM dark_factory_authority WHERE pipeline_id=?`, args: [p.id] });
  return rs.rows.length === 1 && rs.rows[0].fingerprint === authorityFingerprint(p);
}
export async function claimFactoryLease(p: FactoryAuthorityPipeline, leaseMs = DEFAULT_FACTORY_LEASE_MS): Promise<{ token: string; reclaimed: boolean; isHeld: () => Promise<boolean>; renew: () => Promise<boolean>; record: (next: FactoryRecord) => Promise<boolean>; acknowledgeRecovery: () => Promise<void>; release: () => Promise<void> } | null> {
  await initConfigStorage(); const token = randomUUID(); const now = Date.now(); const expires = now + leaseMs; const client = getClient();
  const result = await client.execute({ sql: `INSERT INTO dark_factory_execution_leases (pipeline_id,token,expires_at,reclaimed) SELECT ?,?,?,0 FROM dark_factory_authority WHERE pipeline_id=? AND fingerprint=? ON CONFLICT(pipeline_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at,reclaimed=CASE WHEN dark_factory_execution_leases.reclaimed=1 OR (dark_factory_execution_leases.token <> '' AND dark_factory_execution_leases.expires_at <= ?) THEN 1 ELSE 0 END WHERE dark_factory_execution_leases.expires_at <= ? RETURNING reclaimed`, args: [p.id, token, expires, p.id, authorityFingerprint(p), now, now] });
  if (!result.rows.length) return null;
  const reclaimed = Number(result.rows[0].reclaimed) === 1;
  return { token, reclaimed, isHeld: async () => { const heldNow = Date.now(); const held = await client.execute({ sql: `SELECT 1 FROM dark_factory_execution_leases WHERE pipeline_id=? AND token=? AND expires_at>? AND EXISTS (SELECT 1 FROM dark_factory_authority WHERE pipeline_id=? AND fingerprint=?)`, args: [p.id, token, heldNow, p.id, authorityFingerprint(p)] }); return held.rows.length === 1; }, renew: async () => { const renewNow = Date.now(); const renewed = await client.execute({ sql: `UPDATE dark_factory_execution_leases SET expires_at=? WHERE pipeline_id=? AND token=? AND expires_at>? AND EXISTS (SELECT 1 FROM dark_factory_authority WHERE pipeline_id=? AND fingerprint=?)`, args: [renewNow + leaseMs, p.id, token, renewNow, p.id, authorityFingerprint(p)] }); return renewed.rowsAffected === 1; }, record: async (next: FactoryRecord) => { const written = await client.execute({ sql: `UPDATE dark_factory_progress SET status=?,progress_json=? WHERE pipeline_id=? AND status IN ('PENDING','RUNNING') AND EXISTS (SELECT 1 FROM dark_factory_execution_leases WHERE pipeline_id=? AND token=? AND expires_at>?)`, args: [...recordColumns(next), p.id, p.id, token, Date.now()] }); return written.rowsAffected === 1; }, acknowledgeRecovery: async () => { await client.execute({sql:`UPDATE dark_factory_execution_leases SET reclaimed=0 WHERE pipeline_id=? AND token=?`,args:[p.id,token]}); }, release: async () => { await client.execute({ sql: `UPDATE dark_factory_execution_leases SET expires_at=0,token='' WHERE pipeline_id=? AND token=?`, args: [p.id, token] }); } };
}

/**
 * Closes the config SQLite client to release the file handle on prism-config.db.
 * Called by the lifecycle module during graceful shutdown.
 */
export function closeConfigStorage() {
  if (configClient) {
    try {
      configClient.close();
    } catch (e) {
      console.error(`[ConfigStorage] Error closing db:`, e);
    } finally {
      configClient = null;
      initialized = false;
      settingsCache = null;
    }
  }
}
