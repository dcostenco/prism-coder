/**
 * Synalux Storage Backend (v13 — thin HTTP client)
 *
 * The paid-tier write path. Forwards every storage operation to the
 * synalux portal at PRISM_SYNALUX_BASE_URL. Auth is a two-step dance:
 * `PRISM_SYNALUX_API_KEY` is a `synalux_sk_*` refresh token that the
 * client exchanges for a 15-minute EdDSA JWT via
 * `POST /api/v1/auth/jwt`. The JWT is what gets sent as Bearer on
 * memory endpoints. The portal owns project validation, tier gating,
 * audit logging, and the direct Supabase write — this client never
 * touches Supabase directly.
 *
 * ═══════════════════════════════════════════════════════════════════
 * MIGRATION POSTURE:
 *   Inherits from SupabaseStorage so methods that don't yet have a
 *   synalux portal endpoint still function. Each method that has been
 *   migrated overrides the parent and routes to the portal instead.
 *   When all methods are migrated, the inheritance can be removed.
 *
 *   Methods migrated to portal:
 *     - saveLedger        → POST /api/v1/prism/memory  action=save_ledger
 *     - adjustImportance  → POST /api/v1/prism/memory  action=adjust_importance
 *     - getGraduatedInsights → POST /api/v1/prism/memory  action=graduated_insights
 *     - decayImportance   → POST /api/v1/prism/memory  action=decay_importance
 *     - logAccess / recordAccesses / updateLastAccessed → action=record_access
 *     - getAccessLog      → POST /api/v1/prism/memory  action=get_access_log
 *     - saveHandoff       → POST /api/v1/prism/memory  action=save_handoff
 *     - saveHistorySnapshot → POST /api/v1/prism/memory  action=save_history_snapshot
 *     - loadContext       → POST /api/v1/prism/memory  action=load_context
 *     - searchKnowledge   → POST /api/v1/prism/memory  action=search
 *     - softDeleteLedger  → POST /api/v1/prism/memory  action=forget_memory (Phase 3 Tier A)
 *     - hardDeleteLedger  → POST /api/v1/prism/memory  action=forget_memory (Phase 3 Tier A)
 *     - searchMemory      → POST /api/v1/prism/memory  action=search_memory
 *     - getHistory        → POST /api/v1/prism/memory  action=memory_history
 *     - patchLedger       → POST /api/v1/prism/memory  action=save_embedding
 *     - getEntriesMissingEmbeddings → POST /api/v1/prism/memory  action=list_missing_embeddings
 *     - listProjects      → POST /api/v1/prism/memory  action=list_projects
 *     - getAnalytics      → GET /api/v1/prism/analytics  view=project
 *     - listPipelines     → GET /api/v1/prism/factory/pipelines
 *     - exportLedger      → POST /api/v1/prism/memory  action=export_memory (paginated)
 *
 *   Methods still falling through to SupabaseStorage (Phase 3 Tier B+):
 *   save_experience direct entrypoint, compactLedger, image ops,
 *   hivemind, etc. Anything in this group requires a direct SUPABASE_URL
 *   and therefore does NOT work on paid-tier installs — that is precisely
 *   how embedding writes failed silently: patchLedger was inherited, threw
 *   against a URL that is not configured, and the caller swallowed it.
 *   Before relying on an inherited method, check it is actually reachable.
 *
 *   NOTE: this list was previously wrong — it named searchMemory and
 *   history as falling through when both had already been overridden.
 *   A stale routing map here sends the next reader down the wrong path,
 *   so amend it in the same commit that moves a method.
 *   See portal/docs/PHASE_3_PORTAL_ENDPOINTS.md for the full catalog.
 * ═══════════════════════════════════════════════════════════════════
 */

import { decorateLaneRequest, laneCallContext, recordLaneBlock } from "../session/laneStatus.js";
import { SupabaseStorage } from "./supabase.js";
import { createHmac } from "node:crypto";
import { debugLog } from "../utils/logger.js";
import { PRISM_SYNALUX_BASE_URL, PRISM_SYNALUX_API_KEY } from "../config.js";
import { isSynaluxSignedOut } from "../utils/synaluxCredentialState.js";
import { KnowledgeSearchRequestSchema, KnowledgeSearchResponseSchema, ProjectAnalyticsResponseSchema, FactoryPipelinesResponseSchema, FactoryPipelineResponseSchema, FactoryHarnessResponseSchema, FactoryRunResponseSchema, FactoryRunsResponseSchema } from "./portalContracts.js";
import type { VerificationHarness, ValidationResult } from '../verification/schema.js';
import type { EmbeddingSupport } from "./interface.js";
import { contextRestoreRequested, assertContextRestoreResult, LinkedLedgerProjectionUnavailableError } from "./interface.js";
import type {
  LedgerEntry,
  HandoffEntry,
  SaveHandoffResult,
  SaveHandoffOptions,
  ContextResult,
  KnowledgeSearchResult,
  SemanticSearchResult,
  SpreadingActivationOptions,
  HistorySnapshot,
  HealthStats,
  MemoryLink,
  AnalyticsData,
  PipelineState,
  PipelineStatus,
} from "./interface.js";

/**
 * Resolve the knowledge_search scope without baking a policy default here.
 * Precedence: caller-supplied value > PRISM_KNOWLEDGE_SCOPE env > undefined
 * (lets the portal apply its own default). Unrecognised env values are
 * ignored rather than coerced, so misconfiguration fails open to portal default.
 */
type KnowledgeScope = "user" | "workspace";
function resolveKnowledgeScope(callerScope: unknown): KnowledgeScope | undefined {
  if (callerScope === "user" || callerScope === "workspace") {
    return callerScope;
  }
  const envScope = process.env.PRISM_KNOWLEDGE_SCOPE;
  if (envScope === "user" || envScope === "workspace") {
    return envScope;
  }
  return undefined;
}

interface PortalResponse {
  status: "success" | "error";
  error?: string;
  [key: string]: unknown;
}

interface JwtExchangeResponse {
  status: "success" | "error";
  jwt?: string;
  expires_in?: number;
  error?: string;
}

/** Refresh JWT this many ms before expiry to avoid edge-case 401s. */
const JWT_REFRESH_LEEWAY_MS = 60_000;
const ACCESS_BATCH_LIMIT = 50;
const ACCESS_ID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const ACCESS_MESSAGES = {
  invalid: "Invalid memory access batch",
  write: "Invalid memory access response",
  read: "Invalid memory access history response",
  failed: "[SynaluxStorage] Memory access recording failed",
};

function accessIds(ids: string[]): string[] {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !ACCESS_ID_RE.test(id))) {
    throw new Error(ACCESS_MESSAGES.invalid);
  }
  return [...new Set(ids.map(id => id.toLowerCase()))];
}

function buildContextLoadKey(project: string, level: string, userId: string, role?: string): string {
  // An omitted role is left off the request and an empty one is sent, so they are different requests.
  return JSON.stringify({ project, level, userId, role: role ?? null });
}

export class SynaluxStorage extends SupabaseStorage {
  readonly supportsLedgerCompaction = false;

  /**
   * Cloud memory keeps ledger vectors (save_embedding) but not handoff vectors
   * (patchHandoff is inherited and writes nowhere), and the local SDM index never
   * sees its vectors. Embeddings are metered by the Portal.
   */
  readonly embeddingSupport: EmbeddingSupport = { handoffVectors: false, localSdm: false, serverMetered: true };

  /** Explicitly publish one project decision/handoff note to the current workspace. */
  async shareProjectMemory(input: {
    project: string;
    summary: string;
    decisions?: string[];
    keywords?: string[];
    files_changed?: string[];
    conversation_id?: string;
    role?: string;
    event_type?: "project_decision" | "project_handoff";
  }): Promise<{ id: string; visibility: "workspace" }> {
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "share_project_memory",
      project: input.project, summary: input.summary, decisions: input.decisions,
      keywords: input.keywords, files_changed: input.files_changed,
      conversation_id: input.conversation_id, role: input.role, event_type: input.event_type,
    }) as { entry?: { id?: unknown }; visibility?: unknown };
    const id = result.entry?.id;
    if (typeof id !== "string" || result.visibility !== "workspace") {
      throw new Error("[SynaluxStorage] Invalid project memory share response");
    }
    return { id, visibility: "workspace" };
  }

  logAccess(entryId: string, contextHash?: string): void {
    void this.recordAccesses([entryId], contextHash).catch(() => console.error(ACCESS_MESSAGES.failed));
  }

  async getCandidateLinks(entryIds: string[]): Promise<Array<{ source_id: string; target_id: string; strength: number }>> {
    const ids = accessIds(entryIds);
    if (ids.length === 0) return [];
    if (ids.length > ACCESS_BATCH_LIMIT) throw new Error(ACCESS_MESSAGES.invalid);
    const response = await this.portalPost("/api/v1/prism/memory", { action: "get_candidate_links", entry_ids: ids });
    if (!Array.isArray(response.links) || response.links.length > ids.length * 20
      || response.links.some(row => !row || !ids.includes(row.source_id) || !ids.includes(row.target_id)
        || !Number.isFinite(row.strength) || row.strength < 0 || row.strength > 1)) throw new Error(ACCESS_MESSAGES.read);
    return response.links;
  }

  async recordAccesses(entryIds: string[], contextHash?: string): Promise<void> {
    await this.writeAccesses(entryIds, contextHash, true);
  }

  async updateLastAccessed(entryIds: string[]): Promise<void> {
    await this.writeAccesses(entryIds, undefined, false);
  }

  private async writeAccesses(entryIds: string[], contextHash: string | undefined, recordHistory: boolean): Promise<void> {
    const ids = accessIds(entryIds);
    if (contextHash !== undefined && !/^[a-f0-9]{1,64}$/.test(contextHash)) throw new Error(ACCESS_MESSAGES.invalid);
    for (let offset = 0; offset < ids.length; offset += ACCESS_BATCH_LIMIT) {
      const batch = ids.slice(offset, offset + ACCESS_BATCH_LIMIT);
      const response = await this.portalPost("/api/v1/prism/memory", {
        action: "record_access", entry_ids: batch, context_hash: contextHash ?? null, record_history: recordHistory,
      });
      if (!Number.isInteger(response.recorded) || Number(response.recorded) < 0 || Number(response.recorded) > batch.length) {
        throw new Error(ACCESS_MESSAGES.write);
      }
    }
  }

  async getAccessLog(entryIds: string[], maxPerEntry = ACCESS_BATCH_LIMIT): Promise<Map<string, Date[]>> {
    const ids = accessIds(entryIds);
    if (!Number.isInteger(maxPerEntry) || maxPerEntry < 1 || maxPerEntry > ACCESS_BATCH_LIMIT) throw new Error(ACCESS_MESSAGES.invalid);
    const result = new Map<string, Date[]>();
    for (let offset = 0; offset < ids.length; offset += ACCESS_BATCH_LIMIT) {
      const batch = ids.slice(offset, offset + ACCESS_BATCH_LIMIT);
      const response = await this.portalPost("/api/v1/prism/memory", { action: "get_access_log", entry_ids: batch, max_per_entry: maxPerEntry });
      if (!Array.isArray(response.accesses) || response.accesses.length > batch.length * maxPerEntry) throw new Error(ACCESS_MESSAGES.read);
      for (const row of response.accesses) {
        if (!row || !batch.includes(row.entry_id) || typeof row.accessed_at !== "string") throw new Error(ACCESS_MESSAGES.read);
        const timestamp = new Date(row.accessed_at);
        if (!Number.isFinite(timestamp.getTime())) throw new Error(ACCESS_MESSAGES.read);
        const history = result.get(row.entry_id) ?? [];
        if (history.length >= maxPerEntry) throw new Error(ACCESS_MESSAGES.read);
        history.push(timestamp);
        result.set(row.entry_id, history);
      }
    }
    return result;
  }
  private readonly baseUrl: string;
  private readonly refreshToken: string;
  private cachedJwt: string | null = null;
  private cachedJwtExpiresAt = 0;
  private inflightExchange: Promise<string> | null = null;
  // The shared request and the raw lane fields of its answer, for callers that join it.
  private readonly inflightContextLoads = new Map<string, { request: Promise<ContextResult>; lane: { lane_status?: unknown; lane_block?: unknown } }>();
  private readonly closeController = new AbortController();
  private closed = false;
  private factoryReady = false;

  get factoryPollScope(): string {
    // Credential-keyed local namespace, never an authentication verifier or expiring JWT.
    return createHmac('sha256', this.refreshToken).update(this.baseUrl).digest('hex');
  }

  constructor() {
    super();
    const url = process.env.PRISM_SYNALUX_BASE_URL || PRISM_SYNALUX_BASE_URL;
    const key = process.env.PRISM_SYNALUX_API_KEY || PRISM_SYNALUX_API_KEY;
    if (!url || !key) {
      throw new Error(
        "[SynaluxStorage] PRISM_SYNALUX_BASE_URL and PRISM_SYNALUX_API_KEY must be set. " +
        "Set them, or use PRISM_STORAGE=local for offline mode."
      );
    }
    if (!key.startsWith("synalux_sk_")) {
      throw new Error(
        "[SynaluxStorage] PRISM_SYNALUX_API_KEY must be a synalux_sk_* refresh token. " +
        "Generate one in the synalux portal dashboard."
      );
    }
    this.baseUrl = url.replace(/\/+$/, "");
    this.refreshToken = key;
  }

  async initialize(_isLocal: boolean = false): Promise<void> {
    debugLog(`[SynaluxStorage] Initializing (portal=${this.baseUrl})`);
    try {
      const capabilities = await this.portalPost('/api/v1/prism/factory/verification', { action: 'capabilities' });
      this.factoryReady = capabilities.status === 'success' && capabilities.execution_ready === true;
    } catch { this.factoryReady = false; }
  }

  isFactoryReady(): boolean { return !this.closed && !isSynaluxSignedOut() && this.factoryReady; }

  async close(): Promise<void> {
    this.closed = true;
    this.factoryReady = false;
    this.cachedJwt = null;
    this.cachedJwtExpiresAt = 0;
    this.closeController.abort();
    debugLog("[SynaluxStorage] Closed");
  }

  private assertUsable(): void {
    if (this.closed || isSynaluxSignedOut()) {
      throw new Error("[SynaluxStorage] Synalux account is signed out");
    }
  }

  private requestSignal(timeoutMs: number): AbortSignal {
    return AbortSignal.any([this.closeController.signal, AbortSignal.timeout(timeoutMs)]);
  }

  /**
   * Returns a valid JWT, exchanging the refresh token if the cached
   * JWT is missing or near expiry. Concurrent callers share a single
   * inflight exchange so we don't trip the portal's 5s rate limit.
   */
  private async ensureJwt(): Promise<string> {
    this.assertUsable();
    const now = Date.now();
    if (this.cachedJwt && now < this.cachedJwtExpiresAt - JWT_REFRESH_LEEWAY_MS) {
      return this.cachedJwt;
    }
    if (this.inflightExchange) {
      return this.inflightExchange;
    }

    this.inflightExchange = (async () => {
      this.assertUsable();
      const url = `${this.baseUrl}/api/v1/auth/jwt`;
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          redirect: "error",
          headers: {
            "Authorization": `Bearer ${this.refreshToken}`,
            "X-Prism-Client": "prism-mcp-thin-client",
          },
          signal: this.requestSignal(10_000),
        });
      } catch (err) {
        throw new Error(
          `[SynaluxStorage] JWT exchange network error: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      let data: JwtExchangeResponse;
      try {
        data = await res.json() as JwtExchangeResponse;
      } catch {
        throw new Error(`[SynaluxStorage] JWT exchange returned non-JSON (HTTP ${res.status})`);
      }

      if (!res.ok || data.status !== "success" || !data.jwt) {
        throw new Error(
          `[SynaluxStorage] JWT exchange failed: ${data.error || `HTTP ${res.status}`}`
        );
      }

      this.assertUsable();
      this.cachedJwt = data.jwt;
      this.cachedJwtExpiresAt = Date.now() + (data.expires_in ?? 900) * 1000;
      debugLog(`[SynaluxStorage] JWT refreshed (expires in ${data.expires_in ?? 900}s)`);
      return data.jwt;
    })();

    try {
      return await this.inflightExchange;
    } finally {
      this.inflightExchange = null;
    }
  }

  /**
   * POST to a synalux portal endpoint with JWT bearer auth. Refreshes
   * the JWT once and retries on 401 to handle the rare race where the
   * cached JWT was just invalidated (e.g. token revoked, leeway too
   * tight). Returns parsed JSON or throws on non-2xx / malformed.
   */
  private async portalPost(path: string, requestBody: Record<string, unknown>): Promise<PortalResponse> {
    // Lane status (drift-fix D-2a): the four lane actions carry this call's conversation and host; loads also carry the program.
    const body = decorateLaneRequest(requestBody);
    const url = `${this.baseUrl}${path}`;
    const send = async (jwt: string): Promise<Response> => {
      this.assertUsable();
      try {
        return await fetch(url, {
          method: "POST",
          // A redirect must never forward the request body to another endpoint.
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${jwt}`,
            "X-Prism-Client": "prism-mcp-thin-client",
          },
          body: JSON.stringify(body),
          signal: this.requestSignal(30_000),
        });
      } catch (err) {
        throw new Error(
          `[SynaluxStorage] Network error calling ${url}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };

    let jwt = await this.ensureJwt();
    let res = await send(jwt);
    this.assertUsable();

    if (res.status === 401) {
      this.cachedJwt = null;
      this.cachedJwtExpiresAt = 0;
      jwt = await this.ensureJwt();
      res = await send(jwt);
      this.assertUsable();
    }

    let data: PortalResponse;
    try {
      data = await res.json() as PortalResponse;
    } catch {
      throw new Error(
        `[SynaluxStorage] Invalid JSON from ${url} (status ${res.status})`
      );
    }
    this.assertUsable();

    if (!res.ok || data.status === "error") {
      const msg = data?.error || `HTTP ${res.status}`;
      throw new Error(`[SynaluxStorage] ${path} failed: ${msg}`);
    }

    recordLaneBlock(body.project, body.action, data);
    return data;
  }

  /** GET through the same short-lived JWT boundary as portalPost. */
  private async portalGet(path: string): Promise<Record<string, unknown>> {
    const url = `${this.baseUrl}${path}`;
    const send = async (jwt: string): Promise<Response> => {
      this.assertUsable();
      try {
        return await fetch(url, {
          headers: {
            "Authorization": `Bearer ${jwt}`,
            "X-Prism-Client": "prism-mcp-thin-client",
          },
          signal: this.requestSignal(30_000),
          redirect: "error",
        });
      } catch (err) {
        throw new Error(
          `[SynaluxStorage] Network error calling ${url}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };

    let jwt = await this.ensureJwt();
    let res = await send(jwt);
    this.assertUsable();
    if (res.status === 401) {
      this.cachedJwt = null;
      this.cachedJwtExpiresAt = 0;
      jwt = await this.ensureJwt();
      res = await send(jwt);
      this.assertUsable();
    }
    let data: Record<string, unknown>;
    try {
      data = await res.json() as Record<string, unknown>;
    } catch {
      throw new Error(`[SynaluxStorage] Invalid JSON from ${url} (status ${res.status})`);
    }
    this.assertUsable();
    if (!res.ok || data.status === "error") {
      throw new Error(`[SynaluxStorage] ${path} failed: ${data.error || `HTTP ${res.status}`}`);
    }
    return data;
  }

  // ─── Ledger ──────────────────────────────────────────────────

  async saveLedger(entry: LedgerEntry): Promise<unknown> {
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "save_ledger",
      project: entry.project,
      summary: entry.summary,
      conversation_id: entry.conversation_id,
      decisions: entry.decisions,
      todos: entry.todos,
      files_changed: entry.files_changed,
      keywords: entry.keywords,
      role: entry.role,
      event_type: entry.event_type,
      confidence_score: entry.confidence_score,
      importance: entry.importance,
    });
    return result.entry ?? result;
  }

  // Portal derives the owner and workspace from the authenticated account.
  async adjustImportance(id: string, delta: number, _userId: string): Promise<void> {
    if (delta !== 1 && delta !== -1) {
      throw new Error("Importance vote delta must be 1 or -1");
    }
    const entryId = id.toLowerCase();
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "adjust_importance", id: entryId, delta,
    });
    const entry = result.entry as { id?: unknown; importance?: unknown } | undefined;
    if (!entry || entry.id !== entryId || typeof entry.importance !== "number"
      || !Number.isInteger(entry.importance) || entry.importance < 0) {
      throw new Error("Importance vote contract drift: updated entry is required");
    }
  }

  async getGraduatedInsights(project: string, _userId: string, minImportance = 7): Promise<LedgerEntry[]> {
    const entries: LedgerEntry[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let total: number | undefined;
    while (true) {
      const result = await this.portalPost("/api/v1/prism/memory", {
        action: "graduated_insights", project, min_importance: minImportance, offset,
      });
      const page = result.page as { total?: number; has_more?: boolean; next_offset?: number | null } | undefined;
      if (!Array.isArray(result.insights) || !page || !Number.isSafeInteger(page.total)
        || (page.total as number) < 0 || typeof page.has_more !== "boolean"
        || (total !== undefined && total !== page.total)) {
        throw new Error("Graduated insight contract drift or list changed; retry");
      }
      total = page.total;
      for (const row of result.insights as LedgerEntry[]) {
        if (!row || typeof row.id !== "string" || seen.has(row.id) || row.project !== project.trim()
          || typeof row.summary !== "string" || !Number.isInteger(row.importance)
          || (row.importance as number) < minImportance) {
          throw new Error("Invalid graduated insight response");
        }
        seen.add(row.id); entries.push(row);
      }
      if (!page.has_more) {
        if (entries.length !== total) throw new Error("Graduated insight read is incomplete");
        return entries;
      }
      if (!Number.isSafeInteger(page.next_offset) || page.next_offset !== entries.length || entries.length <= offset) {
        throw new Error("Graduated insight pagination did not advance");
      }
      offset = page.next_offset as number;
    }
  }

  async decayImportance(project: string, _userId: string, decayDays: number): Promise<void> {
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "decay_importance", project, days: decayDays,
    });
    if (!Number.isSafeInteger(result.decayed) || (result.decayed as number) < 0) {
      throw new Error("Importance decay contract drift: updated count is required");
    }
  }

  // ─── Handoff ─────────────────────────────────────────────────

  async saveHandoff(handoff: HandoffEntry, expectedVersion?: number | null, options?: SaveHandoffOptions): Promise<SaveHandoffResult> {
    const restoreContext = contextRestoreRequested(handoff, expectedVersion, options);
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: restoreContext ? "restore_handoff" : "save_handoff",
      project: handoff.project,
      last_summary: handoff.last_summary,
      key_context: restoreContext ? handoff.key_context ?? null : handoff.key_context,
      open_todos: handoff.pending_todo,
      active_decisions: handoff.active_decisions,
      keywords: handoff.keywords,
      active_branch: restoreContext ? handoff.active_branch ?? null : handoff.active_branch,
      role: handoff.role,
      expected_version: expectedVersion ?? undefined,
    });
    const candidate = Object.prototype.hasOwnProperty.call(result, "result")
      ? result.result
      : Object.prototype.hasOwnProperty.call(result, "handoff")
        ? result.handoff
        : result;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("[SynaluxStorage] Invalid save_handoff response: missing result");
    }

    const value = candidate as Record<string, unknown>;
    if (restoreContext) assertContextRestoreResult(value, expectedVersion as number);
    if (value.status === "conflict" && Number.isSafeInteger(value.current_version)) {
      return {
        status: "conflict",
        current_version: value.current_version as number,
      };
    }
    if ((value.status === "created" || value.status === "updated")
      && Number.isSafeInteger(value.version)) {
      return {
        status: value.status,
        version: value.version as number,
        ...(value.history_saved === true ? { history_saved: true } : {}),
      };
    }
    // Older portal RPC wrappers returned only the new version. Preserve that
    // rolling-upgrade contract without accepting an unversioned success.
    if (value.status === undefined && Number.isSafeInteger(value.version)) {
      return {
        status: "updated",
        version: value.version as number,
      };
    }
    throw new Error("[SynaluxStorage] Invalid save_handoff response: malformed OCC result");
  }

  async saveHistorySnapshot(handoff: HandoffEntry, branch: string = "main"): Promise<void> {
    await this.portalPost("/api/v1/prism/memory", {
      action: "save_history_snapshot",
      project: handoff.project,
      version: handoff.version,
      snapshot: handoff,
      branch,
    });
  }

  // ─── Context ─────────────────────────────────────────────────

  async loadContext(project: string, level: string, userId: string, role?: string): Promise<ContextResult> {
    // Calls share one request only when they would send the same request (the key holds every field the request and
    // its lane decoration carry): with lane status on, two conversations
    // (or two programs) loading the same project each get their own request and lane block; with it off (or no lane
    // context), nothing conversation-specific is sent, so they share.
    const lane = laneCallContext.getStore();
    // The key is what decorateLaneRequest will send: no context or a disabled one adds nothing; an enabled one adds
    // the conversation, program and host (prism-mcp when the client gave none).
    const decorated = !!lane && lane.enabled !== false;
    const key = JSON.stringify([buildContextLoadKey(project, level, userId, role), decorated,
      decorated ? lane!.conversationId ?? null : null, decorated ? lane!.program ?? null : null,
      decorated ? lane!.host ?? "prism-mcp" : null]);
    const existing = this.inflightContextLoads.get(key);
    if (existing) {
      // A caller that joins records the same block into its OWN call context (the first caller's was recorded by portalPost).
      const context = await existing.request;
      recordLaneBlock(project, "load_context", existing.lane);
      return context;
    }

    const lane0: { lane_status?: unknown; lane_block?: unknown } = {};
    const request = (async (): Promise<ContextResult> => {
      const result = await this.portalPost("/api/v1/prism/memory", {
        action: "load_context",
        project,
        level,
        user_id: userId,
        role,
      });
      // Kept before the normalization below drops the lane fields.
      lane0.lane_status = (result as Record<string, unknown>).lane_status;
      lane0.lane_block = (result as Record<string, unknown>).lane_block;
      // Current portals return the canonical flat `context`. Older deployed
      // portals returned `{ handoff, recent_sessions }`; normalize that envelope
      // here so the formatter can still see last_summary, TODOs, version, and
      // session history during a rolling portal/client upgrade.
      if (result.context === null) return null;
      if (result.context && typeof result.context === "object" && !Array.isArray(result.context)) {
        return result.context as Record<string, unknown>;
      }
      if (result.handoff === null) return null;
      if (result.handoff && typeof result.handoff === "object" && !Array.isArray(result.handoff)) {
        return {
          ...(result.handoff as Record<string, unknown>),
          recent_sessions: Array.isArray(result.recent_sessions) ? result.recent_sessions : [],
        };
      }
      return result as ContextResult;
    })();
    const entry = { request, lane: lane0 };
    this.inflightContextLoads.set(key, entry);

    try {
      return await request;
    } finally {
      if (this.inflightContextLoads.get(key) === entry) {
        this.inflightContextLoads.delete(key);
      }
    }
  }

  // ─── Forget memory (GDPR surgical deletion) ──────────────────
  // Phase 3 Tier A: route both soft and hard delete through the
  // portal's forget_memory action. The portal scopes deletes to the
  // caller's user_id server-side (defense-in-depth: even if the
  // client is compromised, it can only delete its own entries).

  async softDeleteLedger(id: string, _userId: string, reason?: string): Promise<void> {
    await this.portalPost("/api/v1/prism/memory", {
      action: "forget_memory",
      memory_id: id,
      hard_delete: false,
      reason: reason ?? null,
    });
  }

  async hardDeleteLedger(id: string, _userId: string): Promise<void> {
    await this.portalPost("/api/v1/prism/memory", {
      action: "forget_memory",
      memory_id: id,
      hard_delete: true,
    });
  }

  // ─── Semantic search (pgvector) ──────────────────────────────
  // Phase 3 Tier B.2: routes through the `search_memory` action.
  // The portal expects query_embedding as a number[]; the storage
  // interface passes it as a JSON-stringified array, so we parse
  // before sending. Activation (spreading-activation graph traversal)
  // is currently not supported through the portal — that's done
  // client-side after results return; the portal just runs the
  // pgvector cosine-similarity match.

  async searchMemory(params: {
    queryEmbedding: string;
    queryText?: string;
    project?: string | null;
    limit: number;
    similarityThreshold: number;
    userId: string;
    role?: string | null;
    activation?: SpreadingActivationOptions;
  }): Promise<SemanticSearchResult[]> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(params.queryEmbedding);
    } catch {
      throw new Error("[SynaluxStorage] queryEmbedding must be a JSON-stringified number[]");
    }
    if (!Array.isArray(parsed)) {
      throw new Error("[SynaluxStorage] queryEmbedding must parse to an array");
    }

    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "search_memory",
      project: params.project ?? undefined,
      // Enables the portal's hybrid lexical+semantic fusion (see interface).
      query: params.queryText || undefined,
      query_embedding: parsed,
      similarity_threshold: params.similarityThreshold,
      limit: params.limit,
      role: params.role ?? undefined,
    });
    return (Array.isArray(result.results) ? result.results : []) as SemanticSearchResult[];
  }

  // ─── Knowledge search (keyword + category) ───────────────────
  // Phase 3 Tier B: routes through `knowledge_search` (full schema)
  // instead of the project-only `search` action. The portal returns
  // full ledger fields, supports keywords[] intersection via Postgres
  // array overlap, and accepts optional project / category / role
  // filters. Falls back to plain text search when only queryText is
  // supplied.

  async searchKnowledge(params: {
    project?: string | null;
    keywords?: string[];
    category?: string | null;
    queryText?: string | null;
    limit?: number;
    role?: string | null;
    [key: string]: unknown;
  }): Promise<KnowledgeSearchResult | null> {
    const wireBody = KnowledgeSearchRequestSchema.parse({
      action: "knowledge_search",
      project: params.project ?? undefined,
      keywords: params.keywords ?? [],
      category: params.category ?? undefined,
      query: params.queryText ?? undefined,
      limit: params.limit ?? 10,
      role: params.role ?? undefined,
      // Scope precedence: explicit caller param > PRISM_KNOWLEDGE_SCOPE env
      // > undefined (portal decides). No hardcoded default here.
      scope: resolveKnowledgeScope(params.scope),
    });
    const result = await this.portalPost("/api/v1/prism/memory", wireBody as Record<string, unknown>);

    // Validate the RESPONSE against the shared contract, not just the request.
    // Before this, only the outgoing shape was checked — so a portal-side
    // field rename would have gone unnoticed on both sides, which is exactly
    // the 2026-05-24 class of incident this file exists to prevent.
    // safeParse (not parse) on purpose: drift must be loud, but it must not
    // take knowledge_search offline. The build-time contract test is what
    // fails hard; at runtime we log and degrade to lenient extraction.
    const validated = KnowledgeSearchResponseSchema.safeParse(result);
    if (!validated.success) {
      console.error(
        "[synalux] knowledge_search response failed contract validation — " +
        "portal and client may have drifted: " +
        JSON.stringify(validated.error.issues.map(i => ({ path: i.path, code: i.code }))),
      );
    }

    const count = typeof result.count === "number" ? result.count : 0;
    const results = Array.isArray(result.results) ? result.results : [];
    const matchMode = validated.success ? validated.data.match_mode : undefined;
    return { count, results, match_mode: matchMode } as KnowledgeSearchResult;
  }

  /**
   * Persist embedding data for an already-saved entry.
   *
   * MUST be overridden here. SupabaseStorage.patchLedger writes straight to
   * Supabase via supabasePatch, which needs a direct SUPABASE_URL — not
   * configured for paid-tier installs. Inheriting it meant every embedding
   * write threw, and session_save_ledger's fire-and-forget catch swallowed
   * the error while still reporting "Embedding generation queued". The
   * result was 0 of 8,560 rows carrying an embedding and semantic search
   * silently returning nothing.
   *
   * Only the vector is sent. embedding_compressed / embedding_format /
   * embedding_turbo_radius are local-SQLite columns that do not exist on the
   * portal schema; forwarding them would fail the whole write for fields the
   * server has nowhere to put.
   */
  async patchLedger(id: string, data: Record<string, unknown>): Promise<void> {
    const raw = data.embedding;
    if (raw === undefined || raw === null) return;

    // ledgerHandlers JSON-stringifies the vector before patching; accept both.
    let vector: unknown = raw;
    if (typeof raw === "string") {
      try {
        vector = JSON.parse(raw);
      } catch {
        throw new Error("patchLedger: embedding string is not valid JSON");
      }
    }
    if (!Array.isArray(vector)) {
      throw new Error("patchLedger: embedding must be an array");
    }

    await this.portalPost("/api/v1/prism/memory", {
      action: "save_embedding",
      memory_id: id,
      embedding: vector,
      ...(data.only_if_missing === true ? { only_if_missing: true } : {}),
    });
  }

  /**
   * Rows semantic search cannot find, read through the portal.
   *
   * The backfill tool used to reach these via inherited getLedgerEntries —
   * a direct Supabase read paid-tier installs cannot make (NXDOMAIN), so the
   * repair tool could never see what needed repairing. The portal endpoint
   * ignores cursorId (it always returns the oldest missing rows, and rows
   * gain embeddings as the backfill proceeds, so the frontier advances by
   * itself); it is accepted here to satisfy the shared signature.
   */
  async getEntriesMissingEmbeddings(params: {
    project?: string;
    limit: number;
    cursorId?: string;
  }): Promise<Array<{ id: string; summary: string; decisions?: string[]; project: string }>> {
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "list_missing_embeddings",
      limit: params.limit,
      ...(params.project ? { project: params.project } : {}),
    });
    const entries = Array.isArray(result.entries) ? result.entries : [];
    return entries as Array<{ id: string; summary: string; decisions?: string[]; project: string }>;
  }

  /**
   * Read the bounded, authenticated ledger projection used by the dashboard
   * graph. This is deliberately separate from getLedgerEntries: the latter
   * has many PostgREST callers that are not representable by the portal API.
   */
  async getDashboardGraphEntries(params: {
    project?: string;
    createdAfter?: string;
    minImportance?: number;
    keywords?: string[];
    limit: number;
  }): Promise<unknown[]> {
    if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 200) {
      throw new Error("Invalid dashboard graph limit");
    }
    if (params.project !== undefined && (!params.project.trim() || params.project.length > 100)) {
      throw new Error("Invalid dashboard graph project");
    }
    if (params.createdAfter !== undefined
      && (Number.isNaN(new Date(params.createdAfter).getTime())
        || new Date(params.createdAfter).toISOString() !== params.createdAfter)) {
      throw new Error("Invalid dashboard graph timestamp");
    }
    if (params.minImportance !== undefined
      && (!Number.isInteger(params.minImportance)
        || params.minImportance < -2147483648 || params.minImportance > 2147483647)) {
      throw new Error("Invalid dashboard graph importance");
    }
    if (params.keywords !== undefined
      && (params.keywords.length === 0 || params.keywords.length > 50
        || params.keywords.some((keyword) => !keyword || keyword.length > 200))) {
      throw new Error("Invalid dashboard graph keywords");
    }

    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "dashboard_ledger",
      ...(params.project !== undefined ? { project: params.project.trim() } : {}),
      ...(params.createdAfter !== undefined ? { created_after: params.createdAfter } : {}),
      ...(params.minImportance !== undefined ? { min_importance: params.minImportance } : {}),
      ...(params.keywords !== undefined ? { keywords: params.keywords } : {}),
      limit: params.limit,
    });
    if (!Array.isArray(result.ledger)) {
      throw new Error("Dashboard graph contract drift: ledger[] is required");
    }
    return result.ledger;
  }

  async getDashboardMemoryGraph(params: {
    project: string;
    createdAfter?: string;
    minImportance?: number;
    includeEmbeddings?: boolean;
    limit: number;
  }): Promise<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; truncated: boolean }> {
    const project = params.project.trim();
    if (!project || project.length > 100) throw new Error("Invalid dashboard memory graph project");
    if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
      throw new Error("Invalid dashboard memory graph limit");
    }
    if (params.createdAfter !== undefined
      && (Number.isNaN(new Date(params.createdAfter).getTime())
        || new Date(params.createdAfter).toISOString() !== params.createdAfter)) {
      throw new Error("Invalid dashboard memory graph timestamp");
    }
    if (params.minImportance !== undefined
      && (!Number.isInteger(params.minImportance)
        || params.minImportance < -2147483648 || params.minImportance > 2147483647)) {
      throw new Error("Invalid dashboard memory graph importance");
    }
    const query = new URLSearchParams({ project, limit: String(params.limit) });
    if (params.createdAfter !== undefined) query.set("created_after", params.createdAfter);
    if (params.minImportance !== undefined) query.set("min_importance", String(params.minImportance));
    if (params.includeEmbeddings === true) query.set("include_embeddings", "true");
    const result = await this.portalGet(`/api/v1/prism/graph?${query.toString()}`);
    if (!Array.isArray(result.nodes) || !Array.isArray(result.edges)) {
      throw new Error("Dashboard memory graph contract drift: nodes[] and edges[] are required");
    }
    return {
      nodes: result.nodes as Array<Record<string, unknown>>,
      edges: result.edges as Array<Record<string, unknown>>,
      truncated: result.truncated === true,
    };
  }

  async getGraphSynthesisEntries(params: {
    project: string;
    limit: number;
    randomize: boolean;
  }): Promise<unknown[]> {
    if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 200) {
      throw new Error("Invalid graph synthesis limit");
    }
    const graph = await this.getDashboardMemoryGraph({
      project: params.project,
      limit: params.randomize ? 200 : params.limit,
      includeEmbeddings: true,
    });
    const entries = graph.nodes.map(entry => ({
      ...entry,
      ...(Array.isArray(entry.embedding) ? { embedding: JSON.stringify(entry.embedding) } : {}),
    }));
    if (params.randomize) {
      for (let index = entries.length - 1; index > 0; index--) {
        const swap = Math.floor(Math.random() * (index + 1));
        [entries[index], entries[swap]] = [entries[swap], entries[index]];
      }
    }
    return entries.slice(0, params.limit);
  }

  async createLinks(links: MemoryLink[], _userId: string): Promise<void> {
    if (links.length === 0) return;
    const edges = links.map(link => {
      let metadata: unknown = undefined;
      if (link.metadata) {
        try { metadata = JSON.parse(link.metadata); }
        catch { throw new Error("createLinks: metadata must be valid JSON"); }
      }
      return {
        source_id: link.source_id,
        target_id: link.target_id,
        link_type: link.link_type,
        strength: Math.max(0, Math.min(1, link.strength)),
        ...(metadata !== undefined ? { metadata } : {}),
      };
    });
    await this.portalPost("/api/v1/prism/graph/edge", { edges });
  }

  async createLink(link: MemoryLink, userId: string): Promise<void> {
    await this.createLinks([link], userId);
  }

  async getLinksFrom(sourceId: string, _userId: string, minStrength = 0, limit = 25): Promise<MemoryLink[]> {
    const query = new URLSearchParams({
      source_id: sourceId,
      min_strength: String(minStrength),
      limit: String(limit),
    });
    const result = await this.portalGet(`/api/v1/prism/graph/edge?${query.toString()}`);
    if (!Array.isArray(result.links)) {
      throw new Error("Graph links contract drift: links[] is required");
    }
    return result.links.map((row: any) => ({
      source_id: row.source_id,
      target_id: row.target_id,
      link_type: row.link_type,
      strength: row.strength,
      metadata: row.metadata ? JSON.stringify(row.metadata) : undefined,
      created_at: row.created_at,
      last_traversed_at: row.last_traversed_at,
    })) as MemoryLink[];
  }

  async getLinkedLedgerSummaries(sourceId: string, limit: number): Promise<Array<{ id: string; summary: string }>> {
    const query = new URLSearchParams({
      source_id: sourceId,
      limit: String(limit),
      include_target_summaries: "true",
    });
    const result = await this.portalGet(`/api/v1/prism/graph/edge?${query.toString()}`);
    const summaries = result.target_summaries;
    if (summaries === undefined) {
      throw new LinkedLedgerProjectionUnavailableError("Portal graph response does not contain the requested linked summaries.");
    }
    if (!Array.isArray(summaries) || summaries.length > limit
      || summaries.some(row => typeof row?.id !== "string" || typeof row?.summary !== "string")) {
      throw new Error("Portal graph response does not contain the requested linked summaries.");
    }
    return summaries;
  }

  // ─── Project inventory + export ──────────────────────────────
  // Both portal actions shipped in Phase 3 but the client was never
  // wired: listProjects and the export path fell through to
  // SupabaseStorage and threw "Supabase not configured" on every
  // paid-tier install (2026-08-18 audit).

  async listProjects(): Promise<string[]> {
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "list_projects",
    });
    // Strict on drift: a 200 without a projects ARRAY is a contract change,
    // not "no projects" — the portal returns projects:[] for genuinely none.
    // Coercing drift to [] would make callers report empty inventories while
    // claiming success. (R1 adversarial review 2026-08-18.)
    if (!Array.isArray(result.projects)) {
      throw new Error("[SynaluxStorage] list_projects: portal response missing projects[] — contract drift");
    }
    return result.projects
      .map((p: any) => (typeof p === "string" ? p : p?.project))
      .filter((name: unknown): name is string => typeof name === "string" && name.length > 0);
  }

  async exportLedger(project: string): Promise<unknown[]> {
    // action=export_memory is paginated (EXPORT_PAGE_SIZE=1000). Follow
    // next_offset until has_more is false, capped at 10 pages to match the
    // local path's 10k-row OOM guard.
    //
    // Strict on drift (R1 adversarial review 2026-08-18): this feeds a
    // BACKUP. A 200 missing ledger[] or page{} must throw, not degrade —
    // coercing either would write an empty or silently-truncated export
    // file that reports ✅ success, which is worse than any error.
    const rows: unknown[] = [];
    let offset = 0;
    for (let page = 0; page < 10; page++) {
      const result = await this.portalPost("/api/v1/prism/memory", {
        action: "export_memory",
        project,
        offset,
        limit: 1000,
      });
      if (!Array.isArray(result.ledger)) {
        throw new Error("[SynaluxStorage] export_memory: portal response missing ledger[] — contract drift");
      }
      const pageInfo = result.page as { has_more?: boolean; next_offset?: number | null } | undefined;
      if (typeof pageInfo?.has_more !== "boolean") {
        throw new Error("[SynaluxStorage] export_memory: portal response missing page.has_more — refusing a possibly-truncated export");
      }
      rows.push(...result.ledger);
      if (!pageInfo.has_more || typeof pageInfo.next_offset !== "number") break;
      offset = pageInfo.next_offset;
    }
    return rows;
  }

  /** Read the requested dashboard window without the backup's 10k-row cap. */
  async getDashboardLedger(project: string, order: "created_at.asc" | "created_at.desc", limit: number): Promise<unknown[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid dashboard ledger limit");
    let offset = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await this.portalPost("/api/v1/prism/memory", {
        action: "export_memory", project, offset, limit,
      });
      const page = result.page as { total?: number } | undefined;
      const total = page?.total;
      if (!Array.isArray(result.ledger) || typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
        throw new Error("Dashboard export contract drift: ledger and total are required");
      }
      const target = order === "created_at.desc" ? Math.max(0, total - limit) : 0;
      if (offset !== target) { offset = target; continue; }
      const rows = result.ledger as Array<Record<string, unknown>>;
      const direction = order === "created_at.asc" ? 1 : -1;
      return [...rows].sort((a, b) => direction * (String(a.created_at).localeCompare(String(b.created_at))
        || String(a.id).localeCompare(String(b.id))));
    }
    throw new Error("Dashboard ledger changed during read; retry");
  }

  // ─── Time Travel ─────────────────────────────────────────────
  // Phase 3 Tier B: route memory_history through portal instead of
  // falling through to SupabaseStorage (which requires a direct
  // SUPABASE_URL that is no longer configured for paid-tier installs).

  async getHistory(project: string, _userId: string, limit: number = 10): Promise<HistorySnapshot[]> {
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "memory_history",
      project,
      limit,
    });
    const versions = Array.isArray(result.versions) ? result.versions : [];
    return versions.map((v: any, i: number) => ({
      id: `${project}-v${v.version ?? i}`,
      project,
      user_id: _userId,
      version: typeof v.version === "number" ? v.version : i + 1,
      snapshot: v.snapshot ?? {},
      branch: v.branch ?? "main",
      created_at: v.created_at ?? new Date().toISOString(),
    })) as HistorySnapshot[];
  }

  /**
   * Paid-tier CRDT base reads must use the portal-scoped history endpoint.
   * The inherited direct-Supabase implementation has no workspace/role
   * principal and can return null on a direct-DB error, which makes a
   * completed handoff look like an empty base during conflict recovery.
   */
  async getHandoffAtVersion(
    project: string,
    version: number,
    _userId: string = "default",
    role: string = "global",
  ): Promise<Record<string, unknown> | null> {
    if (!Number.isSafeInteger(version) || version < 1) return null;
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "memory_history",
      project,
      target_version: version,
      role,
    });
    if (!Array.isArray(result.versions) || result.versions.length > 1) throw new Error("Invalid scoped handoff history response");
    const match = result.versions[0] as { version?: unknown; snapshot?: Record<string, unknown> } | undefined;
    if (!match) return null;
    const snapshot = match.snapshot;
    const snapshotRoleMatches = role === "global"
      ? (snapshot?.role == null || snapshot?.role === "global")
      : snapshot?.role === role;
    if (match.version !== version || !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)
        || snapshot.project !== project || !snapshotRoleMatches || snapshot.version !== version) {
      throw new Error("Handoff history identity mismatch");
    }
    // The server's authenticated principal is authoritative; a caller's local
    // compatibility user ID must not relabel a remote author's snapshot.
    return snapshot;
  }

  // ─── Factory read path ────────────────────────────────────────
  async getPipeline(id: string, _userId: string): Promise<PipelineState | null> {
    const result = FactoryPipelineResponseSchema.safeParse(await this.portalGet(`/api/v1/prism/factory/pipeline?id=${encodeURIComponent(id)}`));
    if (!result.success || (result.data.pipeline && result.data.pipeline.id !== id)) throw new Error('[SynaluxStorage] Invalid Factory pipeline response');
    return result.data.pipeline as PipelineState | null;
  }

  async saveVerificationHarness(harness: VerificationHarness, _userId: string): Promise<void> {
    const result = FactoryHarnessResponseSchema.safeParse(await this.portalPost('/api/v1/prism/factory/verification', { action: 'save_harness', harness }));
    if (!result.success || !result.data.harness || result.data.harness.rubric_hash !== harness.rubric_hash
        || result.data.harness.min_pass_rate !== harness.min_pass_rate
        || (!result.data.reused && (result.data.harness.project !== harness.project || result.data.harness.conversation_id !== harness.conversation_id))) throw new Error('[SynaluxStorage] Invalid verification harness save response');
  }

  async getVerificationHarness(rubric_hash: string, _userId: string): Promise<VerificationHarness | null> {
    const result = FactoryHarnessResponseSchema.safeParse(await this.portalPost('/api/v1/prism/factory/verification', { action: 'get_harness', rubric_hash }));
    if (!result.success || (result.data.harness && result.data.harness.rubric_hash !== rubric_hash)) throw new Error('[SynaluxStorage] Invalid verification harness response');
    return result.data.harness as VerificationHarness | null;
  }

  async saveVerificationRun(run: ValidationResult, _userId: string): Promise<void> {
    const result = FactoryRunResponseSchema.safeParse(await this.portalPost('/api/v1/prism/factory/verification', { action: 'save_run', run }));
    if (!result.success || !result.data.run || result.data.run.id !== run.id || result.data.run.rubric_hash !== run.rubric_hash
        || result.data.run.project !== run.project || result.data.run.conversation_id !== run.conversation_id || result.data.run.result_json !== run.result_json) throw new Error('[SynaluxStorage] Invalid verification run save response');
  }

  async getVerificationRun(id: string, _userId: string): Promise<ValidationResult | null> {
    const result = FactoryRunResponseSchema.safeParse(await this.portalPost('/api/v1/prism/factory/verification', { action: 'get_run', id }));
    if (!result.success || (result.data.run && result.data.run.id !== id)) throw new Error('[SynaluxStorage] Invalid verification run response');
    return result.data.run as ValidationResult | null;
  }

  async listVerificationRuns(project: string, _userId: string): Promise<ValidationResult[]> {
    const result = FactoryRunsResponseSchema.safeParse(await this.portalPost('/api/v1/prism/factory/verification', { action: 'list_runs', project }));
    if (!result.success || result.data.runs.some(run => run.project !== project)) throw new Error('[SynaluxStorage] Invalid verification runs response');
    return result.data.runs as ValidationResult[];
  }

  async savePipeline(state: PipelineState): Promise<void> {
    const { user_id: _userId, ...pipeline } = state;
    const create = state.status === 'PENDING' && state.current_step === 'INIT' && state.iteration === 0 && state.started_at === state.updated_at;
    const result = FactoryPipelineResponseSchema.safeParse(await this.portalPost('/api/v1/prism/factory/pipeline', {
      operation: create ? 'create' : 'update', pipeline,
      ...(create ? {} : { expected_updated_at: state.updated_at }),
    }));
    if (!result.success || !result.data.pipeline || result.data.pipeline.id !== state.id || result.data.pipeline.project !== state.project
        || result.data.pipeline.status !== state.status || result.data.pipeline.current_step !== state.current_step
        || result.data.pipeline.iteration !== state.iteration || result.data.pipeline.spec !== state.spec
        || Date.parse(result.data.pipeline.updated_at) <= Date.parse(state.updated_at)) throw new Error('[SynaluxStorage] Invalid Factory save response');
    state.updated_at = result.data.pipeline.updated_at;
    state.user_id = result.data.pipeline.user_id;
  }

  async listPipelines(project?: string, status?: PipelineStatus, _userId?: string): Promise<PipelineState[]> {
    const query = new URLSearchParams();
    if (project !== undefined) query.set('project', project);
    if (status !== undefined) query.set('status', status);
    const result = FactoryPipelinesResponseSchema.safeParse(
      await this.portalGet('/api/v1/prism/factory/pipelines' + (query.size ? '?' + query : '')),
    );
    if (!result.success || result.data.pipelines.some(row =>
      (project !== undefined && row.project !== project) || (status !== undefined && row.status !== status))) {
      throw new Error('Factory pipelines unavailable');
    }
    return result.data.pipelines;
  }

  // ─── Health Check ─────────────────────────────────────────────
  async getAnalytics(project: string, _userId: string): Promise<AnalyticsData> {
    const query = new URLSearchParams({ view: 'project', project });
    const result = ProjectAnalyticsResponseSchema.safeParse(await this.portalGet('/api/v1/prism/analytics?' + query));
    if (!result.success || result.data.project !== project) {
      throw new Error('Project analytics unavailable');
    }
    return result.data.analytics;
  }
  // Phase 3 Tier B: route health_check through portal. The portal
  // returns summary counts only (no per-entry duplicate scan), so
  // activeLedgerSummaries is returned empty — the hygiene handler
  // skips duplicate detection gracefully when the array is empty.

  async getHealthStats(_userId: string): Promise<HealthStats> {
    try {
      const result = await this.portalPost("/api/v1/prism/memory", {
        action: "health_check",
        project: "prism-mcp",
      });
      const inventory = result.inventory as Record<string, number> | undefined;
      if (!inventory || !['ledger_entries', 'active_projects', 'ledger_missing_embeddings'].every(field =>
        Number.isSafeInteger(inventory[field]) && inventory[field] >= 0)
        || inventory.ledger_missing_embeddings > inventory.ledger_entries) {
        throw new Error('Health inventory unavailable');
      }
      const totalActiveEntries = typeof inventory?.ledger_entries === "number" ? inventory.ledger_entries : 0;
      const totalHandoffs = typeof inventory?.active_projects === "number" ? inventory.active_projects : 0;
      // Hardcoding 0 here certified a 100%-missing-embeddings outage as
      // "HEALTHY — all clean". Use the portal's real count; if the portal
      // predates the field, report -1 so healthCheck can say "unknown"
      // instead of lying in either direction.
      const missingEmbeddings = typeof inventory?.ledger_missing_embeddings === "number"
        ? inventory.ledger_missing_embeddings
        : -1;
      return {
        missingEmbeddings,
        activeLedgerSummaries: [],
        orphanedHandoffs: [],
        staleRollups: 0,
        totalActiveEntries,
        totalHandoffs,
        totalRollups: 0,
        totalCrdtMerges: 0,
      };
    } catch (e) {
      debugLog("[SynaluxStorage] getHealthStats failed: " + (e instanceof Error ? e.message : String(e)));
      return {
        // Portal unreachable: coverage is UNKNOWN, not zero. -1 makes the
        // health check say so rather than certify blind.
        missingEmbeddings: -1,
        activeLedgerSummaries: [],
        orphanedHandoffs: [],
        staleRollups: 0,
        totalActiveEntries: 0,
        totalHandoffs: 0,
        totalRollups: 0,
        totalCrdtMerges: 0,
      };
    }
  }

  /**
   * Checks recent ledger entries against the session goal on the Synalux portal, which owns the detection.
   * The conversation id and host are added to the request by decorateLaneRequest (program goes only on loads).
   */
  async detectDrift(
    project: string,
    goal: string,
    windowHours?: number,
    minDirectionalRatio?: number,
    extraParams?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = { action: "detect_drift", project, goal };
    if (typeof windowHours === "number") body.window_hours = windowHours;
    if (typeof minDirectionalRatio === "number") body.min_directional_ratio = minDirectionalRatio;
    if (extraParams) Object.assign(body, extraParams);
    const lane = laneCallContext.getStore();
    const conversationId = lane?.enabled === false ? undefined : lane?.conversationId;
    if (conversationId) body.goal_revision_protocol = 2;
    const result = await this.portalPost("/api/v1/prism/memory", body);
    // Portals before revision support omit the field. A supported reply binds
    // the verdict to a revision, even when no goal has been approved yet.
    if (conversationId && Object.hasOwn(result, "goal_revision")) {
      const current = await this.getDriftGoalState(project, conversationId);
      if (current.revision !== result.goal_revision) {
        throw new Error("The approved conversation goal changed while checking drift. Run the check again.");
      }
    }
    return result as Record<string, unknown>;
  }

  async getDriftGoalState(project: string, conversationId: string): Promise<{ revision: string | null; checkedAt: string | null }> {
    const current = await this.portalPost("/api/v1/prism/memory", {
      action: "get_drift_goal_revision", project, conversation_id: conversationId,
    });
    if (current.status !== "success" || current.action !== "get_drift_goal_revision" ||
      current.project !== project || current.conversation_id !== conversationId ||
      (current.goal_revision !== null && typeof current.goal_revision !== "string")) {
      throw new Error("Portal returned invalid conversation goal state.");
    }
    return {
      revision: current.goal_revision,
      checkedAt: typeof current.checked_at === "string" ? current.checked_at : null,
    };
  }

  /**
   * Writes a program's lane patches to the portal's register (drift-fix D-2a). The portal answers the
   * read-back: version, lane_status, lane_block and lane_paths. An older portal answers 400.
   */
  async setProgramRegister(project: string, program: string, lanes: unknown[], conversationId?: string): Promise<Record<string, unknown>> {
    const result = await this.portalPost("/api/v1/prism/memory", {
      action: "set_program_register", project, program, lanes, host: "prism-mcp",
      ...(conversationId ? { conversation_id: conversationId } : {}),
    });
    return result as Record<string, unknown>;
  }

  /**
   * Fetch skill content from Synalux portal (paid-tier single source of truth).
   * Returns a map of { skillName → SKILL.md content } for all names that exist.
   * Missing skills are absent from the map — caller falls back to local SQLite.
   *
   * Uses a public GET (no auth required) since skill content is not sensitive
   * and the route is portal-side at /api/v1/skills/content.
   */
  async fetchSkillContent(names: string[]): Promise<Record<string, string>> {
    if (names.length === 0) return {};
    const url = `${this.baseUrl}/api/v1/skills/content?names=${encodeURIComponent(names.join(","))}`;
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return {};
      const body = await res.json() as { skills?: Record<string, string> };
      return typeof body.skills === "object" && body.skills !== null ? body.skills : {};
    } catch {
      return {};
    }
  }
}
