/**
 * Cross-Backend Handoff & Ledger Reconciliation (v9.2.4)
 *
 * Fixes the split-brain data inconsistency where writes made via
 * Claude Desktop (Supabase) are invisible to Antigravity (local SQLite).
 *
 * SYNCS TWO LAYERS:
 *   1. session_handoffs — latest project state (TODOs, summary, decisions)
 *   2. session_ledger   — recent session history (used by standard/deep loads)
 *
 * WHEN THIS RUNS:
 *   - Automatically during getStorage() initialization when:
 *     1. The active backend is "local" (SQLite), AND
 *     2. Supabase credentials are available (env or dashboard config)
 *
 * PERFORMANCE:
 *   - 2 Supabase REST calls per synced project:
 *     - session_handoffs: 1-5 rows (~1KB) → instant
 *     - session_ledger: last 20 entries per stale project (~50KB) → fast
 *   - Local SQLite: bulk timestamp check + targeted ID lookups + N upserts
 *   - Total: ~300-800ms (dominated by network, not DB)
 *   - Safe for databases with millions of entries — scoped queries only
 *
 * DESIGN:
 *   - Read-only on Supabase (never writes to remote)
 *   - Last-writer-wins by updated_at/created_at timestamp
 *   - Non-blocking: wrapped in try/catch, errors downgraded to debug log
 *   - Idempotent: safe to run on every boot (ledger uses ID dedup)
 *   - 5-second timeout on Supabase calls to prevent startup freeze
 */

import { supabaseGet } from "../utils/supabaseApi.js";
import { debugLog, sanitizeForLog } from "../utils/logger.js";
import { PRISM_USER_ID } from "../config.js";
import { getSetting, setSetting } from "./configStorage.js";
import type { StorageBackend } from "./interface.js";

/** Timeout for each Supabase REST call (ms). Prevents startup freeze. */
const RECONCILE_TIMEOUT_MS = 5_000;

export interface ReconcileResult {
  checked: number;
  synced: number;
  projects: string[];
  ledgerEntriesSynced: number;
}

/**
 * Safely parse a JSON array field from Supabase.
 * Handles: arrays (pass-through), JSON strings (parse), garbage (empty array).
 * Never throws.
 */
function safeParseArray(val: unknown): string[] {
  if (Array.isArray(val)) return val;
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The memory file writes the time of a handoff in UTC without a zone mark ("2026-12-24 19:40:05").
 * JavaScript reads such a text as the time of the computer's own zone. Ledger entries carry the mark.
 */
function utcTime(value: string): Date {
  return new Date(value.endsWith("Z") ? value : `${value.replace(" ", "T")}Z`);
}

/** The other way round: a time of the cloud as the memory file writes it, to the millisecond. */
function fileTime(value: string): string {
  return new Date(value).toISOString().replace("T", " ").replace("Z", "");
}

/** A value the cloud does not have is not a wish to clear the local one: the shipped table has no key_context and no active_branch. */
function listOrMissing(value: unknown): string[] | null {
  return value === null || value === undefined ? null : safeParseArray(value);
}

/** Where this computer notes the time of the user's cloud copy it has sent or taken over last. With any other time, somebody else has saved there. */
export const cloudCopyKey = (project: string, role: string) => `cloud_copy:${PRISM_USER_ID}::${project}::${role}`;

/** A failure must not stop the copy: the next start with the same time on both sides notes it again. */
async function noteCloudCopy(project: string, role: string, time: string): Promise<void> {
  const key = cloudCopyKey(project, role);
  await getSetting(key).then(noted => (noted === time ? undefined : setSetting(key, time)))
    .catch(err => debugLog(`[Reconcile] Could not note the cloud copy of "${project}": ${err instanceof Error ? err.message : String(err)}`));
}

/**
 * Wrap a promise with a timeout. Rejects with AbortError if exceeded.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`[Reconcile] Timeout after ${ms}ms: ${label}`)),
      ms,
    );
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * Pull newer handoffs AND recent ledger entries from Supabase into local SQLite.
 *
 * @param localStorage - The initialized SqliteStorage instance
 * @param getLocalTimestamps - Function to bulk-read local handoff timestamps
 * @returns Summary of what was synced
 */
export async function reconcileHandoffs(
  localStorage: StorageBackend,
  getLocalTimestamps?: () => Promise<Map<string, string>>,
): Promise<ReconcileResult> {
  const result: ReconcileResult = { checked: 0, synced: 0, projects: [], ledgerEntriesSynced: 0 };

  try {
    // ═══════════════════════════════════════════════════════════
    // LAYER 1: Handoff Reconciliation (session_handoffs)
    // ═══════════════════════════════════════════════════════════

    // Step 1: Fetch all handoffs from Supabase (single REST call, ~1-5 rows)
    // Timeout prevents startup freeze if Supabase is slow/unreachable.
    const remoteHandoffs = await withTimeout(
      supabaseGet("session_handoffs", {
        user_id: `eq.${PRISM_USER_ID}`,
        select: "*",
      }),
      RECONCILE_TIMEOUT_MS,
      "fetch handoffs",
    ) as Record<string, unknown>[];

    if (!Array.isArray(remoteHandoffs) || remoteHandoffs.length === 0) {
      debugLog("[Reconcile] No remote handoffs found — nothing to sync");
      return result;
    }

    result.checked = remoteHandoffs.length;

    // Step 2: Get all local handoff timestamps in one query (not per-project)
    let localTimestamps: Map<string, string>;
    if (getLocalTimestamps) {
      localTimestamps = await getLocalTimestamps();
    } else {
      // Fallback: empty map means all remotes will be synced
      localTimestamps = new Map();
    }

    // Step 3: Compare and sync only stale handoffs
    // Use a Set to deduplicate projects with multiple roles (FIX #6)
    const syncedProjectsSet = new Set<string>();

    for (const remote of remoteHandoffs) {
      const project = remote.project as string;
      const role = (remote.role as string) || "global";
      const key = `${project}::${role}`;
      const remoteUpdatedAt = remote.updated_at as string;
      const localUpdatedAt = localTimestamps.get(key);

      // Sync if: local doesn't exist, or remote is newer
      const needsSync = !localUpdatedAt
        || (remoteUpdatedAt && new Date(remoteUpdatedAt) > utcTime(localUpdatedAt));

      if (needsSync) {
        // FIX #4: safeParseArray prevents JSON.parse crash from aborting all projects
        await localStorage.saveHandoff({
          project,
          user_id: PRISM_USER_ID,
          role,
          last_summary: (remote.last_summary as string) ?? null,
          pending_todo: listOrMissing(remote.pending_todo),
          active_decisions: listOrMissing(remote.active_decisions),
          keywords: listOrMissing(remote.keywords),
          key_context: (remote.key_context as string) ?? null,
          active_branch: (remote.active_branch as string) ?? null,
          metadata: typeof remote.metadata === "object" && remote.metadata !== null ? remote.metadata as Record<string, unknown> : {},
          // With the time of the copying, a computer that only looked would count as the newest.
        }, null, remoteUpdatedAt ? { savedAt: fileTime(remoteUpdatedAt) } : undefined);

        result.synced++;
        result.projects.push(project);
        syncedProjectsSet.add(project);  // FIX #6: dedup multi-role projects
        debugLog(
          `[Reconcile] Synced handoff "${project}" (role: ${role}) — ` +
          `remote: ${remoteUpdatedAt}, local: ${localUpdatedAt || "missing"}`
        );
      }
      // Taken over just now, or the same time on both sides: exactly this copy is known here.
      if (remoteUpdatedAt && (needsSync || new Date(remoteUpdatedAt).getTime() === utcTime(localUpdatedAt!).getTime())) {
        await noteCloudCopy(project, role, remoteUpdatedAt);
      }
    }

    // ═══════════════════════════════════════════════════════════
    // LAYER 2: Recent Ledger Reconciliation (session_ledger)
    //
    // For any project whose handoff was stale, also pull recent
    // ledger entries so that standard/deep context loads include
    // session history written via Supabase.
    //
    // We only pull the last 20 entries per project (not the full
    // history) — this covers standard/deep context needs without
    // doing a bulk data migration.
    // ═══════════════════════════════════════════════════════════

    if (syncedProjectsSet.size > 0) {
      result.ledgerEntriesSynced = await reconcileLedger(
        localStorage,
        [...syncedProjectsSet],  // FIX #6: deduplicated list
      );
    }

    if (result.synced > 0) {
      // FIX #7: Use debugLog instead of console.error for non-error output
      debugLog(
        `[Prism Reconcile] Synced ${result.synced} handoff(s)` +
        `${result.ledgerEntriesSynced > 0 ? ` + ${result.ledgerEntriesSynced} ledger entries` : ""}` +
        ` from Supabase → SQLite: ${result.projects.join(", ")}`
      );
    } else {
      debugLog("[Reconcile] All local data is up-to-date with Supabase");
    }
  } catch (err) {
    // Non-fatal: log and continue. Supabase may be unreachable (offline mode).
    debugLog(
      `[Reconcile] Failed to reconcile (non-fatal): ` +
      `${err instanceof Error ? err.message : String(err)}`
    );
  }

  return result;
}

/**
 * Pull recent ledger entries from Supabase for the given projects.
 *
 * Uses targeted ID lookup for dedup: only queries the specific IDs
 * returned from Supabase, not the entire local ledger. (FIX #2)
 *
 * @param localStorage - The initialized StorageBackend (SQLite)
 * @param projects - Deduplicated list of projects with stale handoffs
 * @returns Number of ledger entries synced
 */
async function reconcileLedger(
  localStorage: StorageBackend,
  projects: string[],
): Promise<number> {
  let totalSynced = 0;

  for (const project of projects) {
    try {
      // Fetch the 20 most recent ledger entries for this project
      // Timeout prevents hang if Supabase is slow (FIX #3)
      const remoteLedger = await withTimeout(
        supabaseGet("session_ledger", {
          user_id: `eq.${PRISM_USER_ID}`,
          project: `eq.${project}`,
          archived_at: "is.null",
          deleted_at: "is.null",
          select: "id,project,conversation_id,summary,user_id,role,todos,files_changed,decisions,keywords,event_type,importance,created_at,session_date",
          order: "created_at.desc",
          limit: "20",
        }),
        RECONCILE_TIMEOUT_MS,
        `fetch ledger for ${project}`,
      ) as Record<string, unknown>[];

      if (!Array.isArray(remoteLedger) || remoteLedger.length === 0) {
        continue;
      }

      // FIX #2: Only query the specific IDs we need to check — not the entire ledger.
      // This is O(remote_count) not O(total_ledger_entries).
      const remoteIds = remoteLedger.map(e => e.id as string);
      const existingEntries = await localStorage.getLedgerEntries({
        ids: remoteIds,
        select: "id",
      });
      const existingIds = new Set(
        (Array.isArray(existingEntries) ? existingEntries : [])
          .map((e: any) => e.id as string)
      );

      // Insert only entries that don't exist locally
      for (const entry of remoteLedger) {
        if (existingIds.has(entry.id as string)) {
          continue; // Already exists locally
        }

        try {
          await localStorage.saveLedger({
            id: entry.id as string,
            project: entry.project as string,
            conversation_id: (entry.conversation_id as string) || "reconciled",
            summary: entry.summary as string,
            user_id: PRISM_USER_ID,
            role: (entry.role as string) || "global",
            todos: safeParseArray(entry.todos),
            files_changed: safeParseArray(entry.files_changed),
            decisions: safeParseArray(entry.decisions),
            keywords: safeParseArray(entry.keywords),
            event_type: (entry.event_type as string) || "session",
            importance: (entry.importance as number) || 0,
          });
          totalSynced++;
        } catch (insertErr) {
          // Skip entries that fail (e.g., UNIQUE constraint = already exists)
          const msg = insertErr instanceof Error ? insertErr.message : String(insertErr);
          if (!msg.includes("UNIQUE") && !msg.includes("constraint")) {
            debugLog(`[Reconcile] Failed to insert ledger entry ${entry.id}: ${msg}`);
          }
        }
      }

      debugLog(
        `[Reconcile] Ledger sync for "${project}": ${remoteLedger.length} remote, ` +
        `${existingIds.size} already local, ${totalSynced} new`
      );
    } catch (err) {
      debugLog(
        `[Reconcile] Ledger sync failed for "${project}" (non-fatal): ` +
        `${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return totalSynced;
}

// ═══════════════════════════════════════════════════════════════
// M4: PUSH RECONCILIATION (Local SQLite → Supabase)
//
// Closes the architectural gap where work saved locally (via
// `prism save --storage local` or Antigravity's session saver)
// was invisible to Claude Desktop reading from Supabase.
//
// Design:
//   - Read-only on local SQLite (never modifies local data)
//   - Upserts newer handoffs to Supabase
//   - Pushes recent ledger entries that don't exist in Supabase, looked up on every run:
//     an entry that failed goes with the next run, although its handoff has arrived
//   - 5-second timeout per Supabase call
//   - Never throws: what did not arrive is in `failed`, with the reason
// ═══════════════════════════════════════════════════════════════

export interface PushReconcileResult {
  handoffsPushed: number;
  ledgerEntriesPushed: number;
  projects: string[];
  /** Saved handoffs on this computer. 0: there was nothing to compare. */
  checked: number;
  /** What did not arrive, and why. */
  failed: { what: string; reason: string }[];
  /** Fields that stayed on this computer because the table has no column for them. */
  notStored: { project: string; fields: string[] }[];
}

/** supabase/migrations never gave session_handoffs these two columns, and PostgREST refuses a whole row for one it does not know. */
const MAY_BE_MISSING = ["key_context", "active_branch"];

/** "project::role" in its two parts; a project may have "::" in its own name. */
const projectAndRole = (key: string) => [key.slice(0, key.lastIndexOf("::")), key.slice(key.lastIndexOf("::") + 2)];

/** The reason as a person can use it: with the cloud's own sentence, and never with the key. */
function reasonOf(err: unknown): string {
  const { message = String(err), body, cause } = err as { message?: string; body?: string; cause?: { code?: string } };
  const key = process.env.SUPABASE_KEY?.trim(); // Node trims it too before it names it
  const withoutKey = (text: string) => (key ? text.replaceAll(key, "[key]") : text);
  let said = cause?.code;
  try { said = JSON.parse(body ?? "").message ?? said; } catch { /* not every answer is JSON */ }
  // The key first: with a line break in it, half of it would stay in the first line.
  return sanitizeForLog(withoutKey([withoutKey(message).split("\n")[0], said].filter(Boolean).join(": ")));
}

/**
 * Push newer local handoffs and ledger entries to Supabase.
 *
 * @param localStorage - The initialized SQLite storage instance
 * @param getLocalTimestamps - Function to bulk-read local handoff timestamps
 */
export async function pushReconciliation(
  localStorage: StorageBackend,
  getLocalTimestamps?: () => Promise<Map<string, string>>,
): Promise<PushReconcileResult> {
  const result: PushReconcileResult = { handoffsPushed: 0, ledgerEntriesPushed: 0, projects: [], checked: 0, failed: [], notStored: [] };

  try {
    // Step 1: Get all local handoffs
    let localTimestamps: Map<string, string>;
    if (getLocalTimestamps) {
      localTimestamps = await getLocalTimestamps();
    } else {
      debugLog("[Push Reconcile] No getLocalTimestamps provided — nothing to push");
      return result;
    }

    result.checked = localTimestamps.size;
    if (localTimestamps.size === 0) {
      debugLog("[Push Reconcile] No local handoffs — nothing to push");
      return result;
    }

    // Step 2: Fetch all remote handoff timestamps for comparison
    const remoteHandoffs = await withTimeout(
      supabaseGet("session_handoffs", {
        user_id: `eq.${PRISM_USER_ID}`,
        select: "project,role,updated_at,version",
      }),
      RECONCILE_TIMEOUT_MS,
      "fetch remote handoff timestamps",
    ) as Record<string, unknown>[];
    if (!Array.isArray(remoteHandoffs)) throw new Error("The address in SUPABASE_URL answers, but not as Supabase does");

    const remoteTimestamps = new Map<string, string>();
    const remoteVersions = new Map<string, number>();
    for (const r of remoteHandoffs) {
      const key = `${r.project}::${(r.role as string) || "global"}`;
      remoteTimestamps.set(key, r.updated_at as string);
      remoteVersions.set(key, Number(r.version) || 0);
    }

    // Step 3: Find local handoffs that are newer than remote
    const missingColumns = new Set<string>();
    for (const [key, localUpdatedAt] of localTimestamps) {
      const remoteUpdatedAt = remoteTimestamps.get(key);
      const localIsNewer = !remoteUpdatedAt
        || (localUpdatedAt && utcTime(localUpdatedAt) > new Date(remoteUpdatedAt));

      if (localIsNewer) {
        const [project, role] = projectAndRole(key);

        // Load the full handoff from local storage. The level "quick" has no summary, decisions, key context or branch.
        const ctx = await localStorage.loadContext(project, "standard", PRISM_USER_ID, role || "global");
        if (!ctx) continue;

        // Upsert to Supabase
        try {
          const { supabasePost } = await import("../utils/supabaseApi.js");
          const row: Record<string, unknown> = {
            project,
            user_id: PRISM_USER_ID,
            role: role || "global",
            last_summary: (ctx as any).last_summary ?? null,
            pending_todo: (ctx as any).pending_todo ?? [],
            active_decisions: (ctx as any).active_decisions ?? [],
            keywords: (ctx as any).keywords ?? [],
            key_context: (ctx as any).key_context ?? null,
            active_branch: (ctx as any).active_branch ?? null,
            // No metadata: the memory file gives it back empty, and the row in the cloud keeps its own.
            // Higher than before, so that a program saving in the cloud with the old version is told.
            version: Math.max(Number((ctx as any).version) || 1, (remoteVersions.get(key) ?? 0) + 1),
            // The table does not renew its time by itself: without it the new text would count as old.
            updated_at: utcTime(localUpdatedAt).toISOString(),
          };
          const send = async (): Promise<void> => {
            const known = Object.fromEntries(Object.entries(row).filter(([column]) => !missingColumns.has(column)));
            try {
              await withTimeout(
                supabasePost("session_handoffs", known, {
                  on_conflict: "project,user_id,role",
                }, {
                  "Prefer": "return=representation,resolution=merge-duplicates",
                }),
                RECONCILE_TIMEOUT_MS,
                `push handoff ${project}`,
              );
            } catch (err) {
              const missing = (err as { code?: string }).code === "PGRST204"
                && MAY_BE_MISSING.find(column => column in known && String(err).includes(`'${column}'`));
              if (!missing) throw err;
              missingColumns.add(missing);
              await send();
            }
          };
          await send();
          await noteCloudCopy(project, role || "global", row.updated_at as string);
          const fields = [...missingColumns].filter(column => row[column]);
          if (fields.length > 0) result.notStored.push({ project, fields });
          result.handoffsPushed++;
          result.projects.push(project);
          debugLog(`[Push Reconcile] Pushed handoff "${project}" (role: ${role || "global"}) to Supabase`);
        } catch (pushErr) {
          result.failed.push({ what: `handoff of ${project}`, reason: reasonOf(pushErr) });
          debugLog(
            `[Push Reconcile] Failed to push handoff "${project}": ` +
            `${pushErr instanceof Error ? pushErr.message : String(pushErr)}`
          );
        }
      }
    }

    // Step 4: Push recent ledger entries, whether or not the handoff was due
    const { supabasePost, supabaseGet: sbGet } = await import("../utils/supabaseApi.js");

    for (const project of new Set([...localTimestamps.keys()].map(key => projectAndRole(key)[0]))) {
      const refused = new Map<string, number>();
      try {
        // Get local recent entries
        const localEntries = await localStorage.getLedgerEntries({
          project: `eq.${project}`,
          user_id: `eq.${PRISM_USER_ID}`,
          archived_at: "is.null",
          deleted_at: "is.null",
          order: "created_at.desc",
          limit: "20",
          select: "*", // the memory file refuses a list that names role or event_type
        }) as Record<string, unknown>[];

        if (!Array.isArray(localEntries) || localEntries.length === 0) continue;

        // Check which IDs already exist in Supabase
        const localIds = localEntries.map(e => e.id as string);
        const remoteExisting = await withTimeout(
          sbGet("session_ledger", {
            id: `in.(${localIds.join(",")})`,
            select: "id",
          }),
          RECONCILE_TIMEOUT_MS,
          `check remote ledger for ${project}`,
        ) as Record<string, unknown>[];

        const existingRemoteIds = new Set(
          (Array.isArray(remoteExisting) ? remoteExisting : []).map((e: any) => e.id)
        );

        // Push entries that don't exist remotely
        for (const entry of localEntries) {
          if (existingRemoteIds.has(entry.id as string)) continue;

          try {
            const createdAt = utcTime(entry.created_at as string).toISOString();
            await supabasePost("session_ledger", {
              id: entry.id,
              project: entry.project,
              conversation_id: entry.conversation_id || "pushed",
              summary: entry.summary,
              user_id: PRISM_USER_ID,
              role: (entry.role as string) || "global",
              todos: safeParseArray(entry.todos),
              files_changed: safeParseArray(entry.files_changed),
              decisions: safeParseArray(entry.decisions),
              keywords: safeParseArray(entry.keywords),
              event_type: (entry.event_type as string) || "session",
              importance: (entry.importance as number) || 0,
              created_at: createdAt,
              session_date: entry.session_date || createdAt,
            });
            result.ledgerEntriesPushed++;
          } catch (insertErr) {
            const msg = insertErr instanceof Error ? insertErr.message : String(insertErr);
            // Skip duplicate key violations silently
            if ((insertErr as { code?: string }).code !== "23505") {
              refused.set(reasonOf(insertErr), (refused.get(reasonOf(insertErr)) ?? 0) + 1);
              debugLog(`[Push Reconcile] Failed to push ledger entry ${entry.id}: ${msg}`);
            }
          }
        }
        for (const [reason, count] of refused) result.failed.push({ what: `ledger entries of ${project} (${count})`, reason });
      } catch (err) {
        result.failed.push({ what: `ledger entries of ${project}`, reason: reasonOf(err) });
        debugLog(
          `[Push Reconcile] Ledger push failed for "${project}": ` +
          `${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (result.handoffsPushed > 0 || result.ledgerEntriesPushed > 0) {
      debugLog(
        `[Push Reconcile] Pushed ${result.handoffsPushed} handoff(s)` +
        `${result.ledgerEntriesPushed > 0 ? ` + ${result.ledgerEntriesPushed} ledger entries` : ""}` +
        ` from SQLite → Supabase: ${result.projects.join(", ")}`
      );
    } else if (result.failed.length === 0) {
      debugLog("[Push Reconcile] Supabase already up-to-date with local data");
    }
  } catch (err) {
    result.failed.push({ what: "the upload", reason: reasonOf(err) });
    debugLog(
      `[Push Reconcile] Failed (non-fatal): ` +
      `${err instanceof Error ? err.message : String(err)}`
    );
  }

  return result;
}
