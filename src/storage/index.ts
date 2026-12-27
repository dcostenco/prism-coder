import {
  PRISM_STORAGE as ENV_PRISM_STORAGE,
  SUPABASE_CONFIGURED,
  SYNALUX_CONFIGURED,
  PRISM_FORCE_LOCAL,
} from "../config.js";
import { debugLog } from "../utils/logger.js";
import { SupabaseStorage } from "./supabase.js";
import type { StorageBackend } from "./interface.js";
import { getSetting } from "./configStorage.js";
import { upgradeInsecureCloudUrl } from "../utils/secureUrl.js";
import { isSynaluxSignedOut, setSynaluxSignedOut } from "../utils/synaluxCredentialState.js";
import { getSynaluxJwt, isUsableSynaluxApiKey } from "../utils/synaluxJwt.js";

export function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    // Plain http is accepted ONLY for loopback, where the traffic never leaves
    // the machine — the local Supabase stack runs on 127.0.0.1:54321.
    //
    // Every caller of this function is gating a CLOUD backend, so accepting
    // http for a remote host meant session content — summaries, decisions,
    // filenames — could be sent unencrypted. The privacy policy states this
    // traffic travels over TLS; before this change that was true only because
    // the default base URL happens to be https, not because anything enforced
    // it. A published claim should be guaranteed by the code, not by a default
    // the user can silently override.
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Upgrade a remote http:// cloud URL to https:// rather than rejecting it.
 *
 * Rejecting was the first fix for the plaintext gap, and it closed the hole
 * but reported it badly: a user who set an http base URL got "credentials are
 * missing or invalid", which says nothing about the protocol being the
 * problem. Upgrading keeps the guarantee — session content never leaves over
 * plaintext — while letting a working configuration keep working.
 *
 * Loopback is left alone: http on 127.0.0.1 never crosses a network, and the
 * local Supabase stack serves plain http on 54321.
 *
 * The upgrade is announced, not silent. If the host genuinely has no TLS
 * listener the connection fails afterwards, and the log line is what explains
 * why.
 */
export { upgradeInsecureCloudUrl } from "../utils/secureUrl.js";

/**
 * Probe for synalux credentials: env vars first, then config DB.
 * Returns true if usable credentials are now in process.env.
 */
export async function ensureSynaluxCredentials(): Promise<boolean> {
  const signedOut = (await getSetting("PRISM_SYNALUX_SIGNED_OUT", "")) === "true";
  setSynaluxSignedOut(signedOut);
  if (signedOut) {
    delete process.env.PRISM_SYNALUX_API_KEY;
    return false;
  }
  // Re-check process.env directly: SYNALUX_CONFIGURED is captured at module
  // load, so credentials injected later by another caller would be invisible
  // to it. Mirrors ensureSupabaseCredentials below.
  const rawEnvUrl = process.env.PRISM_SYNALUX_BASE_URL?.trim() || process.env.SYNALUX_BASE_URL?.trim();
  const envUrl = rawEnvUrl ? upgradeInsecureCloudUrl(rawEnvUrl) : rawEnvUrl;
  const envKey = process.env.PRISM_SYNALUX_API_KEY?.trim();
  if (envUrl && envKey && isValidHttpUrl(envUrl)) {
    const storedKey = (await getSetting("PRISM_SYNALUX_API_KEY", ""))?.trim();
    if (
      isUsableSynaluxApiKey(storedKey) &&
      storedKey !== envKey
    ) {
      // Validate the launcher credential before SynaluxStorage captures it.
      // getSynaluxJwt keeps a valid explicit env key authoritative and promotes
      // the persisted key only after the env key receives 401/403 and the
      // persisted key succeeds.
      const validatedJwt = await getSynaluxJwt();
      if (!validatedJwt) {
        // A launcher can retain a revoked credential while the dashboard has
        // already saved the replacement. Do not let SynaluxStorage capture
        // the launcher key when the validation/recovery request is currently
        // unavailable: its refresh token is immutable, so publishing that
        // singleton would keep project access broken even after recovery.
        throw new Error(
          "[Prism Storage] Could not validate the active Synalux account credential. " +
          "Refusing to initialize cloud storage with an unverified credential because that could " +
          "strand project access or split session history. Retry when Synalux is reachable.",
        );
      }
    }
    return true;
  }
  if (SYNALUX_CONFIGURED) return true;
  const rawUrl = (await getSetting("PRISM_SYNALUX_BASE_URL"))?.trim() ||
    (await getSetting("SYNALUX_BASE_URL"))?.trim();
  const url = rawUrl ? upgradeInsecureCloudUrl(rawUrl) : rawUrl;
  const key = (await getSetting("PRISM_SYNALUX_API_KEY"))?.trim();
  if (url && key && isValidHttpUrl(url)) {
    process.env.PRISM_SYNALUX_BASE_URL = url;
    process.env.PRISM_SYNALUX_API_KEY = key;
    debugLog("[Prism Storage] Synalux credentials loaded from dashboard config");
    return true;
  }
  return false;
}

/**
 * Probe for direct-Supabase credentials: env vars first, then config DB.
 * Returns true if usable credentials are now in process.env.
 */
async function ensureSupabaseCredentials(): Promise<boolean> {
  if (SUPABASE_CONFIGURED) return true;
  const rawEnvUrl = process.env.SUPABASE_URL?.trim();
  const envUrl = rawEnvUrl ? upgradeInsecureCloudUrl(rawEnvUrl) : rawEnvUrl;
  const envKey = process.env.SUPABASE_KEY?.trim();
  if (envUrl && envKey && isValidHttpUrl(envUrl)) return true;
  const rawUrl = (await getSetting("SUPABASE_URL"))?.trim();
  const url = rawUrl ? upgradeInsecureCloudUrl(rawUrl) : rawUrl;
  const key = (await getSetting("SUPABASE_KEY"))?.trim();
  if (url && key && isValidHttpUrl(url)) {
    process.env.SUPABASE_URL = url;
    process.env.SUPABASE_KEY = key;
    debugLog("[Prism Storage] Supabase credentials loaded from dashboard config");
    return true;
  }
  return false;
}

let storageInstance: StorageBackend | null = null;
let storageOpened = false;
/** Whether the storage was opened once, by the start or by any later try. */
export function storageHasOpened(): boolean { return storageOpened; }
let storageInitialization: Promise<StorageBackend> | null = null;
let localStorageInitialization: Promise<StorageBackend> | null = null;
let storageClosing: Promise<void> | null = null;
export let activeStorageBackend: string = "local";

/** Open the device's SQLite store without consulting or reconciling a hosted backend. */
export async function getLocalStorage(): Promise<StorageBackend> {
  if (storageClosing) throw new Error("Prism storage is closing");
  return initializeLocalStorage();
}

function initializeLocalStorage(): Promise<StorageBackend> {
  if (!localStorageInitialization) {
    localStorageInitialization = (async () => {
      const { SqliteStorage } = await import("./sqlite.js");
      return initializeBackend(new SqliteStorage(), true);
    })().catch(error => {
      localStorageInitialization = null;
      throw error;
    });
  }
  return localStorageInitialization;
}

async function initializeBackend(instance: StorageBackend, local: boolean): Promise<StorageBackend> {
  try {
    await instance.initialize(local);
  } catch (error) {
    try { await instance.close(); } catch (cleanupError) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; storage cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        { cause: error },
      );
    }
    throw error;
  }
  return instance;
}

export async function getStorage(): Promise<StorageBackend> {
  if (storageClosing) throw new Error("Prism storage is closing");
  if (storageInitialization) return storageInitialization;
  if (storageInstance) return storageInstance;
  storageInitialization = initializeStorage();
  try {
    return await storageInitialization;
  } finally {
    storageInitialization = null;
  }
}

async function initializeStorage(): Promise<StorageBackend> {
  if (storageInstance) return storageInstance;

  const envStorage = process.env.PRISM_STORAGE as "supabase" | "synalux" | "local" | "auto" | undefined;
  let requested = (envStorage || await getSetting("PRISM_STORAGE", ENV_PRISM_STORAGE)) as "supabase" | "synalux" | "local" | "auto";

  if (PRISM_FORCE_LOCAL) {
    requested = "local";
    debugLog("[Prism Storage] PRISM_FORCE_LOCAL=true — forcing local SQLite");
  }

  // ─── Resolve "auto" → synalux > supabase > local ─────────────
  // Synalux is eligible only when the portal is the entitlement source;
  // direct Supabase remains an independent legacy backend.
  if (requested === "auto") {
    if (await ensureSynaluxCredentials()) {
      const { getEntitlements } = await import("../utils/entitlements.js");
      const entitlements = await getEntitlements();
      const memoryEntitled = entitlements.features?.session_memory_unlimited;

      if (entitlements.source !== "portal" || typeof memoryEntitled !== "boolean") {
        throw new Error(
          "[Prism Storage] Could not verify the Synalux cloud-memory entitlement. " +
          "Refusing to fall back to another backend because that could split session history. " +
          "Retry when Synalux is reachable or set PRISM_STORAGE=local explicitly.",
        );
      }
      requested = memoryEntitled ? "synalux" : "local";
    } else if (await ensureSupabaseCredentials()) {
      requested = "supabase";
    } else {
      requested = "local";
    }
    debugLog(`[Prism Storage] Auto-resolved: ${requested}`);
  }

  // ─── Validate explicit backend has credentials ────────────────
  // An explicitly requested cloud backend with missing credentials must fail
  // loud. Silently serving local SQLite splits session history: the caller
  // keeps working against a stale local copy while believing it is on the
  // cloud, and console.error goes to stderr, which MCP hosts discard. "auto"
  // already refuses to fall back for this exact reason (see above); naming a
  // backend outright is a stronger statement of intent, so it must not be
  // weaker about protecting history.
  //
  // A base URL present without its API key (for example a `prism connect` run
  // from a shell that never exported the key strips it) would otherwise
  // downgrade every subsequent session to local storage. The local copy would
  // keep serving stale context while the cloud held current history, and
  // nothing in-band would surface the downgrade.
  //
  // This throw is deliberately NOT matched by isRecoverableStartupStorageError
  // (startupRecovery.ts): a missing credential is a configuration fault, not a
  // transient one, so startup must not paper over it with last-good context.
  if (requested === "synalux" && !(await ensureSynaluxCredentials())) {
    if (isSynaluxSignedOut()) {
      // Sign-out is an explicit request to stop using the account. Keep the
      // configured cloud preference intact for a later sign-in, but serve the
      // unauthenticated Free dashboard from local SQLite in the meantime.
      requested = "local";
      debugLog("[Prism Storage] Synalux account signed out — using local SQLite");
    } else {
      throw new Error(
        "[Prism Storage] PRISM_STORAGE=synalux but Synalux credentials are missing or invalid " +
        "(need PRISM_SYNALUX_BASE_URL and PRISM_SYNALUX_API_KEY). " +
        "Refusing to fall back to local storage because that silently splits session history. " +
        "Set PRISM_STORAGE=local explicitly if local-only storage is intended.",
      );
    }
  }
  if (requested === "supabase" && !(await ensureSupabaseCredentials())) {
    throw new Error(
      "[Prism Storage] PRISM_STORAGE=supabase but Supabase credentials are missing or invalid " +
      "(need SUPABASE_URL and SUPABASE_KEY). " +
      "Refusing to fall back to local storage because that silently splits session history. " +
      "Set PRISM_STORAGE=local explicitly if local-only storage is intended.",
    );
  }

  // ─── Initialize ───────────────────────────────────────────────
  activeStorageBackend = requested;
  debugLog(`[Prism Storage] Initializing backend: ${activeStorageBackend}`);

  let instance: StorageBackend;
  if (activeStorageBackend === "synalux") {
    const { SynaluxStorage } = await import("./synalux.js");
    instance = await initializeBackend(new SynaluxStorage(), false);
  } else if (activeStorageBackend === "supabase") {
    instance = await initializeBackend(new SupabaseStorage(), false);
  } else if (activeStorageBackend === "local") {
    instance = await initializeLocalStorage();
  } else {
    throw new Error(`Unknown PRISM_STORAGE value: "${activeStorageBackend}".`);
  }

  // ─── Cross-backend reconciliation (local + Supabase available) ─
  // v9.2.4: when running on local SQLite but Supabase credentials exist, pull
  // newer handoffs from Supabase into SQLite. Fixes the split-brain where one
  // client (e.g. Claude Desktop) writes to Supabase but another (e.g.
  // Antigravity) reads from SQLite and sees stale data.
  if (activeStorageBackend === "local" && !PRISM_FORCE_LOCAL && await ensureSupabaseCredentials()) {
    try {
      const { reconcileHandoffs } = await import("./reconcile.js");
      const { SqliteStorage } = await import("./sqlite.js");
      const sqliteInstance = instance as InstanceType<typeof SqliteStorage>;
      await reconcileHandoffs(instance, () => sqliteInstance.getHandoffTimestamps());
    } catch (err) {
      debugLog(`[Prism Storage] Reconciliation skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  storageInstance = instance;
  storageOpened = true;
  return instance;
}

export function closeStorage(): Promise<void> {
  if (!storageClosing) {
    storageClosing = closeStorageHandles().finally(() => { storageClosing = null; });
  }
  return storageClosing;
}

async function closeStorageHandles(): Promise<void> {
  if (storageInitialization) await storageInitialization.catch(() => {});
  const local = await localStorageInitialization?.catch(() => null);
  const closing = new Set([storageInstance, local].filter(instance => instance != null));
  if (!closing.size) return;
  // Clear the slot in `finally`: if close() throws, the previous code left a
  // DEAD instance installed as the singleton, and every later getStorage()
  // handed that broken connection to callers. An empty slot is strictly
  // safer — the next getStorage() re-opens cleanly. The error still
  // propagates, so a caller like restoreFromBackup can abort before swapping
  // the database file.
  try {
    const results = await Promise.allSettled([...closing].map(instance => instance.close()));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  } finally {
    storageInstance = null;
    storageInitialization = null;
    localStorageInitialization = null;
    // A cloud account's recorded embedding failures never carry over to the next store.
    const { resetEmbeddingHealth } = await import("../utils/embeddingHealth.js");
    resetEmbeddingHealth();
  }
}

/**
 * Test-only: inject a pre-initialized storage instance into the singleton slot.
 *
 * CONTRACT: the CALLER owns the lifecycle of what it injects. This function
 * deliberately does NOT close the instance it replaces — callers pair the
 * injection with their own cleanup (see createTestDb().cleanup), so closing
 * here would double-close a storage the test still owns.
 *
 * Worth knowing when auditing handle leaks: an instance dropped without
 * close() keeps its sqlite lock, and on Windows that lock blocks unlink of
 * the database file until the process exits (libsql close() does not release
 * it either — tursodatabase/libsql-js#228 — so closing is hygiene, not a
 * guarantee).
 */
export function _setStorageForTesting(instance: StorageBackend | null): void {
  storageInstance = instance;
  storageInitialization = null;
}

export type { StorageBackend } from "./interface.js";
export type {
  LedgerEntry,
  HandoffEntry,
  SaveHandoffResult,
  ContextResult,
  KnowledgeSearchResult,
  SemanticSearchResult,
  PipelineState,
  PipelineStatus,
} from "./interface.js";
