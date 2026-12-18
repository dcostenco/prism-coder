import { ollamaCatalogueTag } from "./utils/ollamaCatalogue.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Configuration & Environment Variables
 *
 * This file is loaded once at startup. It reads environment variables,
 * validates required ones, and exports them for use throughout the server.
 *
 * Environment variable guide:
 *   BRAVE_API_KEY          — (required for search) API key for Brave Search Pro, and the only
 *                            thing search needs in fully-local operation. A configured Synalux
 *                            account supplies it portal-side instead, so exactly one of the two
 *                            is needed. Get one at https://brave.com/search/api/
 *   GOOGLE_API_KEY         — (optional) API key for Google AI Studio / Gemini. Enables paper analysis.
 *   BRAVE_ANSWERS_API_KEY  — (optional) API key for Brave Answers (AI grounding). Enables brave_answers tool.
 *   YDC_API_KEY            — (optional) API key for You.com Search. When set, the optional
 *                            youcom_web_search tool is registered as an alternative web search
 *                            provider. Get one at https://you.com/platform/api-keys
 *   SUPABASE_URL           — (optional) Your Supabase project URL. Enables session memory tools.
 *   SUPABASE_KEY           — (optional) Your Supabase anon/service key. Enables session memory tools.
 *   PRISM_USER_ID          — (optional) Unique tenant ID for multi-user Supabase instances.
 *                            Defaults to "default". Set per-user in Claude Desktop config.
 *   VOYAGE_API_KEY         — (optional) Voyage AI API key for embeddings.
 *                            Set embedding_provider=voyage to use. https://dash.voyageai.com
 *
 * No key is enforced at startup. Nothing here calls process.exit, so a missing
 * key never stops the server — it starts with reduced functionality and the
 * affected tools error when they are actually called. Missing keys log a
 * warning, except BRAVE_API_KEY, which warns only under PRISM_DEBUG_LOGGING.
 *
 * Said plainly because the old wording ("the process exits immediately") was
 * describing behaviour no key has ever had, and read as a hard startup
 * dependency on a Brave + Firecrawl pair — see issue #188, filed on exactly
 * that premise.
 */

// ─── Server Identity ──────────────────────────────────────────

function resolveServerVersion(): string {
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const packageJsonPath = resolve(moduleDir, "../package.json");
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
    if (typeof packageJson?.version === "string" && packageJson.version.trim()) {
      return packageJson.version.trim();
    }
  } catch {
    // Fallback below keeps server booting even if package metadata is unavailable.
  }
  return "0.0.0";
}

// REVIEWER NOTE: derive version from package.json so MCP handshake,
// dashboard badge, and package metadata stay in sync.
export const SERVER_CONFIG = {
  name: "prism-mcp",
  version: resolveServerVersion(),
};

// ─── Required: Brave Search API Key ───────────────────────────

export const BRAVE_API_KEY = process.env.BRAVE_API_KEY;
if (!BRAVE_API_KEY && process.env.PRISM_DEBUG_LOGGING === "true") {
  console.error("Warning: BRAVE_API_KEY environment variable is missing. Search tools will return errors when called.");
}

// ─── Optional: Google Gemini API Key ──────────────────────────
// Used by the gemini_research_paper_analysis tool.
// Without this, the tool will still appear but will error when called.

export const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
if (!GOOGLE_API_KEY && process.env.PRISM_DEBUG_LOGGING === "true") {
  console.error("Warning: GOOGLE_API_KEY environment variable is missing. Gemini research features will be unavailable.");
}

// ─── Optional: Brave Answers API Key ──────────────────────────
// Used by the brave_answers tool for AI-grounded answers.
// This is a separate API key from the main Brave Search key.

export const BRAVE_ANSWERS_API_KEY = process.env.BRAVE_ANSWERS_API_KEY;
export const SEMANTIC_SCHOLAR_API_KEY = process.env.SEMANTIC_SCHOLAR_API_KEY;
if (!BRAVE_ANSWERS_API_KEY && process.env.PRISM_DEBUG_LOGGING === "true") {
  console.error("Warning: BRAVE_ANSWERS_API_KEY environment variable is missing. Brave Answers tool will be unavailable.");
}

// ─── Optional: You.com Search API Key ─────────────────────────
// Used by the youcom_web_search tool. When set, registers an optional
// web search tool that uses You.com's search API.
// Get a key at https://you.com/platform/api-keys
// You.com's own docs use YDC_API_KEY: https://you.com/docs/using-the-api/authentication

// Trimmed, and blank means unset: a whitespace-only value would otherwise
// register the tool while every call reports the key as not configured.
export const YDC_API_KEY = process.env.YDC_API_KEY?.trim() || undefined;
if (process.env.PRISM_DEBUG_LOGGING === "true") {
  // Log presence or absence — non-critical, just informational
  console.error(`[Prism] You.com search: ${YDC_API_KEY ? "configured" : "not configured (youcom_web_search tool disabled)"}`);
}

// ─── Optional: Voyage AI Embeddings ──────────────────────────
// Set embedding_provider=voyage to enable. Requires VOYAGE_API_KEY.
export const VOYAGE_API_KEY = process.env.VOYAGE_API_KEY; // embedding_provider=voyage
// ─── v2.0 / v12.1 / v13: Storage Backend Selection ──────────
// Three backends are implemented:
//   "local"    — SQLite, fully offline. Default without an account.
//   "supabase" — direct Supabase REST. Legacy direct-write path. Deprecated.
//   "synalux"  — thin HTTP client of synalux portal. Default for a signed-in account. Mediates project
//                validation, plan gating, and audit. See SynaluxStorage.
//
// Auto-resolution (PRISM_STORAGE=auto, the default) picks in this order:
//   1. PRISM_FORCE_LOCAL=true → "local" (override everything)
//   2. Synalux credentials + portal-confirmed cloud-memory entitlement → "synalux"
//      (portal-confirmed free → "local"; unverifiable entitlement → fail closed)
//   3. SUPABASE_URL + SUPABASE_KEY set → "supabase" (legacy)
//   4. else → "local"

export const PRISM_STORAGE: "local" | "supabase" | "synalux" | "auto" =
  (process.env.PRISM_STORAGE as "local" | "supabase" | "synalux" | "auto") || "auto";

/**
 * Hard override — when true, forces local SQLite regardless of any cloud
 * credentials. Used by installs without an account and HIPAA deployments that must
 * never touch the network for memory operations.
 */
export const PRISM_FORCE_LOCAL = process.env.PRISM_FORCE_LOCAL === "true";
// Logged at debug level — see debug() at bottom of file

// ─── Optional: Supabase (Session Memory Module) ───────────────
// When both SUPABASE_URL and SUPABASE_KEY are set, session memory tools
// are registered. These tools allow AI agents to persist and recover
// context between sessions.

function sanitizeEnv(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  // Treat unresolved template placeholders as unset (e.g. "${SUPABASE_URL}")
  if (!trimmed || trimmed.includes("${")) return undefined;
  return trimmed;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const SUPABASE_URL = sanitizeEnv(process.env.SUPABASE_URL);
export const SUPABASE_KEY = sanitizeEnv(process.env.SUPABASE_KEY);
export const SUPABASE_CONFIGURED =
  !!SUPABASE_URL &&
  !!SUPABASE_KEY &&
  isHttpUrl(SUPABASE_URL);

// ─── Synalux Cloud Backend (thin-client mode) ───────────────
// When PRISM_SYNALUX_BASE_URL + PRISM_SYNALUX_API_KEY are set, the MCP
// becomes a thin HTTP client of the synalux portal. This is the default
// for a signed-in account. Synalux portal owns project validation, tier gating, audit logs,
// and hivemind agent coordination.
// PRISM_SYNALUX_BASE_URL is canonical. SYNALUX_BASE_URL remains a legacy
// compatibility alias so every portal client resolves the same origin.
export const PRISM_SYNALUX_BASE_URL = sanitizeEnv(
  process.env.PRISM_SYNALUX_BASE_URL || process.env.SYNALUX_BASE_URL,
);
export const PRISM_SYNALUX_API_KEY = sanitizeEnv(process.env.PRISM_SYNALUX_API_KEY);
export const SYNALUX_CONFIGURED =
  !!PRISM_SYNALUX_BASE_URL &&
  !!PRISM_SYNALUX_API_KEY &&
  isHttpUrl(PRISM_SYNALUX_BASE_URL);

if (process.env.SUPABASE_URL && !SUPABASE_URL) {
  console.error(
    "Warning: SUPABASE_URL appears unresolved/empty (e.g. template placeholder). Falling back to local storage unless explicitly fixed."
  );
}
if (SUPABASE_URL && !isHttpUrl(SUPABASE_URL)) {
  console.error("Warning: SUPABASE_URL is not a valid http(s) URL. Falling back to local storage.");
}
// Session memory remains core-enabled in both local and Supabase modes.
export const SESSION_MEMORY_ENABLED = true;

// Optional multi-tenant scope ID (used by storage queries and handoffs).
export const PRISM_USER_ID = process.env.PRISM_USER_ID || "default";


// ─── v2.1: Auto-Capture Feature ─────────────────────────────
// REVIEWER NOTE: Automatically captures HTML snapshots of local dev servers
// when handoffs are saved. Prevents UI context loss between sessions.
// Opt-in only — set PRISM_AUTO_CAPTURE=true to enable.

export const PRISM_AUTO_CAPTURE = process.env.PRISM_AUTO_CAPTURE === "true";
export const PRISM_CAPTURE_PORTS = (process.env.PRISM_CAPTURE_PORTS || "3000,3001,5173,8080")
  .split(",")
  .map(p => parseInt(p.trim(), 10))
  .filter(p => !isNaN(p));

// ─── v2.3: Debug Logging ──────────────────────────────────────
// Optionally enable verbose output (stderr) for Prism initialization,
// memory indexing, and background tasks.

export const PRISM_DEBUG_LOGGING = process.env.PRISM_DEBUG_LOGGING === "true";

// ─── v3.0: Agent Hivemind Feature Flag ───────────────────────
// When enabled, registers 3 additional MCP tools for multi-agent
// coordination: agent_register, agent_heartbeat, agent_list_team.
// The role parameter on existing tools (session_save_ledger, etc.)
// is always available regardless of this flag — adding a parameter
// doesn't increase tool count.
// Set PRISM_ENABLE_HIVEMIND=true to unlock the Agent Registry tools.

export const PRISM_ENABLE_HIVEMIND = process.env.PRISM_ENABLE_HIVEMIND === "true";

// ─── v4.1: Auto-Load Projects ────────────────────────────────
// Auto-load is configured exclusively via the Mind Palace dashboard
// ("Auto-Load Projects" checkboxes in Settings). The setting is stored
// in prism-config.db and read at startup via getSettingSync().
//
// The PRISM_AUTOLOAD_PROJECTS env var has been removed — the dashboard
// is the single source of truth. This prevents mismatches between
// env var and dashboard values causing duplicate project loads.

if (PRISM_AUTO_CAPTURE) {
  // Use console.error instead of debugLog here to prevent circular dependency
  if (PRISM_DEBUG_LOGGING) {
    console.error(`[AutoCapture] Enabled for ports: ${PRISM_CAPTURE_PORTS.join(", ")}`);
  }
}

// ─── v5.3: Hivemind Watchdog Thresholds ──────────────────────
// All values have sane defaults. Override via env vars only for
// testing or production tuning. Dashboard UI exposure deferred to v5.4.
export const WATCHDOG_INTERVAL_MS = parseInt(
  process.env.PRISM_WATCHDOG_INTERVAL_MS || "60000", 10
);
export const WATCHDOG_STALE_MIN = parseInt(
  process.env.PRISM_WATCHDOG_STALE_MIN || "5", 10
);
export const WATCHDOG_FROZEN_MIN = parseInt(
  process.env.PRISM_WATCHDOG_FROZEN_MIN || "15", 10
);
export const WATCHDOG_OFFLINE_MIN = parseInt(
  process.env.PRISM_WATCHDOG_OFFLINE_MIN || "30", 10
);
export const WATCHDOG_LOOP_THRESHOLD = parseInt(
  process.env.PRISM_WATCHDOG_LOOP_THRESHOLD || "5", 10
);

// ─── v5.4: Background Purge Scheduler ────────────────────────
// Automated background maintenance: TTL sweep, importance decay,
// compaction, and deep storage purge. Runs independently from
// the Watchdog (different cadence: 12h vs 60s).
export const PRISM_SCHEDULER_ENABLED =
  process.env.PRISM_SCHEDULER_ENABLED !== "false"; // Default: true
export const PRISM_SCHEDULER_INTERVAL_MS = parseInt(
  process.env.PRISM_SCHEDULER_INTERVAL_MS || "43200000", 10  // 12 hours
);

// ─── v5.4: Autonomous Web Scholar ─────────────────────────────
// Background LLM research pipeline: web search or free academic discovery,
// local scrape, LLM synthesis.

export const FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY;
export const PRISM_SCHOLAR_ENABLED = process.env.PRISM_SCHOLAR_ENABLED === "true";

// FIRECRAWL_API_KEY is currently unspent: Web Scholar scrapes with its own
// local scraper, and discovery is now selected by whether a web
// search is possible at all (portal credentials or BRAVE_API_KEY), not by the
// presence of this key. Kept exported so an existing .env does not break.
// The warning below is about the key Scholar actually needs.
if (PRISM_SCHOLAR_ENABLED && !BRAVE_API_KEY && !SYNALUX_CONFIGURED) {
  console.error("Warning: no web search configured (BRAVE_API_KEY or a Synalux portal login). Web Scholar will use the free academic sources.");
}
export const PRISM_SCHOLAR_INTERVAL_MS = parseInt(
  process.env.PRISM_SCHOLAR_INTERVAL_MS || "0", 10  // Default manual-only
);
export const PRISM_SCHOLAR_MAX_ARTICLES_PER_RUN = parseInt(
  process.env.PRISM_SCHOLAR_MAX_ARTICLES_PER_RUN || "3", 10
);
// Wall-clock ceiling for a run's scrape loop. Scrapes are sequential with a
// 15s per-fetch timeout, so without this a raised article count turns into a
// multi-minute stall.
export const PRISM_SCHOLAR_SCRAPE_BUDGET_MS = parseInt(
  process.env.PRISM_SCHOLAR_SCRAPE_BUDGET_MS || "60000", 10
);
export const PRISM_SCHOLAR_TOPICS = (process.env.PRISM_SCHOLAR_TOPICS || "ai,agents")
  .split(",")
  .map(t => t.trim());

// ─── v6.0: Associative Memory Graph ──────────────────────────
// Controls the age threshold for link strength decay.
// Links not traversed in the last N days lose 0.1 strength per sweep.
export const PRISM_LINK_DECAY_DAYS = parseInt(
  process.env.PRISM_LINK_DECAY_DAYS || "30", 10
);

// ─── v6.5: Cognitive Architecture (HDC Policy Gateway) ─────────────
// Master feature flag for HDC-driven cognitive routing APIs.
export const PRISM_HDC_ENABLED = process.env.PRISM_HDC_ENABLED === "true";

// Explainability payload toggle for cognitive routing responses.
export const PRISM_HDC_EXPLAINABILITY_ENABLED =
  process.env.PRISM_HDC_EXPLAINABILITY_ENABLED !== "false"; // default true

const DEFAULT_HDC_FALLBACK_THRESHOLD = 0.85;
const DEFAULT_HDC_CLARIFY_THRESHOLD = 0.95;

const rawHdcFallbackThreshold = parseFloat(
  process.env.PRISM_HDC_POLICY_FALLBACK_THRESHOLD || String(DEFAULT_HDC_FALLBACK_THRESHOLD)
);
const rawHdcClarifyThreshold = parseFloat(
  process.env.PRISM_HDC_POLICY_CLARIFY_THRESHOLD || String(DEFAULT_HDC_CLARIFY_THRESHOLD)
);

const hdcThresholdsValid =
  Number.isFinite(rawHdcFallbackThreshold) &&
  Number.isFinite(rawHdcClarifyThreshold) &&
  rawHdcFallbackThreshold >= 0 &&
  rawHdcFallbackThreshold < rawHdcClarifyThreshold &&
  rawHdcClarifyThreshold <= 1;

if (!hdcThresholdsValid) {
  console.error(
    "Warning: Invalid HDC policy thresholds. Falling back to defaults " +
    `(fallback=${DEFAULT_HDC_FALLBACK_THRESHOLD}, clarify=${DEFAULT_HDC_CLARIFY_THRESHOLD}).`
  );
}

export const PRISM_HDC_POLICY_FALLBACK_THRESHOLD = hdcThresholdsValid
  ? rawHdcFallbackThreshold
  : DEFAULT_HDC_FALLBACK_THRESHOLD;

export const PRISM_HDC_POLICY_CLARIFY_THRESHOLD = hdcThresholdsValid
  ? rawHdcClarifyThreshold
  : DEFAULT_HDC_CLARIFY_THRESHOLD;

// ─── v6.2: Graph Soft-Pruning ───────────────────────────────
// Soft-pruning filters weak links from graph/retrieval reads while preserving
// underlying rows for provenance. This does NOT delete links.
export const PRISM_GRAPH_PRUNING_ENABLED = process.env.PRISM_GRAPH_PRUNING_ENABLED === "true";
export const PRISM_GRAPH_PRUNE_MIN_STRENGTH = parseFloat(
  process.env.PRISM_GRAPH_PRUNE_MIN_STRENGTH || "0.15"
);

// Scheduler-driven prune sweep controls (WS3)
export const PRISM_GRAPH_PRUNE_PROJECT_COOLDOWN_MS = parseInt(
  process.env.PRISM_GRAPH_PRUNE_PROJECT_COOLDOWN_MS || "600000", 10
);
export const PRISM_GRAPH_PRUNE_SWEEP_BUDGET_MS = parseInt(
  process.env.PRISM_GRAPH_PRUNE_SWEEP_BUDGET_MS || "30000", 10
);
export const PRISM_GRAPH_PRUNE_MAX_PROJECTS_PER_SWEEP = parseInt(
  process.env.PRISM_GRAPH_PRUNE_MAX_PROJECTS_PER_SWEEP || "25", 10
);

// ─── v7.0: ACT-R Cognitive Memory Activation ────────────────
// Scientifically-grounded retrieval re-ranking based on the ACT-R
// cognitive architecture. Replaces simple Ebbinghaus decay with
// a composite similarity + activation model.

/** Master switch for ACT-R activation-based re-ranking. */
export const PRISM_ACTR_ENABLED = process.env.PRISM_ACTR_ENABLED !== "false";

/** ACT-R decay parameter d in t^(-d). Higher = faster forgetting. (Paper default: 0.5) */
export const PRISM_ACTR_DECAY = parseFloat(process.env.PRISM_ACTR_DECAY || "0.5");

/** Weight of cosine similarity in composite score. (Default: 0.7 — similarity dominates) */
export const PRISM_ACTR_WEIGHT_SIMILARITY = parseFloat(
  process.env.PRISM_ACTR_WEIGHT_SIMILARITY || "0.7"
);

/** Weight of activation boost in composite score. (Default: 0.3 — activation re-ranks) */
export const PRISM_ACTR_WEIGHT_ACTIVATION = parseFloat(
  process.env.PRISM_ACTR_WEIGHT_ACTIVATION || "0.3"
);

/** Sigmoid midpoint: activation value that maps to 0.5 boost. (Default: -2.0) */
export const PRISM_ACTR_SIGMOID_MIDPOINT = parseFloat(
  process.env.PRISM_ACTR_SIGMOID_MIDPOINT || "-2.0"
);

/** Sigmoid steepness k. Higher = sharper discrimination. (Default: 1.0) */
export const PRISM_ACTR_SIGMOID_STEEPNESS = parseFloat(
  process.env.PRISM_ACTR_SIGMOID_STEEPNESS || "1.0"
);

/** Max access log entries per entry for base-level activation. (Default: 50) */
export const PRISM_ACTR_MAX_ACCESSES_PER_ENTRY = parseInt(
  process.env.PRISM_ACTR_MAX_ACCESSES_PER_ENTRY || "50", 10
);

/** AccessLogBuffer flush interval in milliseconds. (Default: 5000ms) */
export const PRISM_ACTR_BUFFER_FLUSH_MS = parseInt(
  process.env.PRISM_ACTR_BUFFER_FLUSH_MS || "5000", 10
);

/** Days to retain access log entries before pruning. (Default: 90) */
export const PRISM_ACTR_ACCESS_LOG_RETENTION_DAYS = parseInt(
  process.env.PRISM_ACTR_ACCESS_LOG_RETENTION_DAYS || "90", 10
);

// ─── v7.1: Task Router Configuration ─────────────────────────
// Deterministic heuristic-based routing for delegating coding tasks
// between the host cloud model and Prism's local worker. Local-first is the
// default; set PRISM_TASK_ROUTER_ENABLED=false for an explicit operator opt-out.

/** Master switch for the task router tool. */
export const PRISM_TASK_ROUTER_ENABLED_ENV = process.env.PRISM_TASK_ROUTER_ENABLED !== "false";

/** Confidence threshold below which routing defaults to the host model: the operator's environment value, else the served default
 *  (routing-feature task_router.defaults.confidence_threshold), read when a route is decided. */
const TASK_ROUTER_CONFIDENCE_OVERRIDE = process.env.PRISM_TASK_ROUTER_CONFIDENCE_THRESHOLD;
export const PRISM_TASK_ROUTER_CONFIDENCE_THRESHOLD = (): number => parseFloat(
  TASK_ROUTER_CONFIDENCE_OVERRIDE || served<string>("routing-feature", "task_router.defaults.confidence_threshold")
);

/**
 * Operator ceiling for bounded local work (1-10): the environment value, else the served default (routing-safety
 * task_router.defaults.max_local_complexity). The router independently rejects architecture, security, tool-heavy,
 * and other host-only work.
 */
const TASK_ROUTER_MAX_LOCAL_OVERRIDE = process.env.PRISM_TASK_ROUTER_MAX_CLAW_COMPLEXITY;
export const PRISM_TASK_ROUTER_MAX_CLAW_COMPLEXITY = (): number => parseInt(
  TASK_ROUTER_MAX_LOCAL_OVERRIDE || served<string>("routing-safety", "task_router.defaults.max_local_complexity"), 10
);

// ─── v7.2: Verification Harness ──────────────────────────────

/** Master switch for the v7.2.0 enhanced verification harness. */
export const PRISM_VERIFICATION_HARNESS_ENABLED =
  process.env.PRISM_VERIFICATION_HARNESS_ENABLED === "true";

/** Comma-separated list of verification layers to run. */
export const PRISM_VERIFICATION_LAYERS = (
  process.env.PRISM_VERIFICATION_LAYERS || "data,agent,pipeline"
).split(",").map(l => l.trim()).filter(Boolean);

/** Default severity floor for all assertions. Overrides individual assertion severity when higher. */
export const PRISM_VERIFICATION_DEFAULT_SEVERITY =
  (process.env.PRISM_VERIFICATION_DEFAULT_SEVERITY || "warn") as "warn" | "gate" | "abort";

// ─── v7.3: Dark Factory Orchestration ─────────────────────────
// Autonomous pipeline runner: PLAN → EXECUTE → VERIFY → iterate.
// Enabled by default; the persisted preference or an explicit env override can disable it.

/** Compatibility default; startup resolver applies env or persisted dashboard state. */
export const PRISM_DARK_FACTORY_ENABLED =
  true; // Startup resolver applies env override or persisted dashboard setting.

/** Poll interval for the runner loop (ms). Default: 30s. */
export const PRISM_DARK_FACTORY_POLL_MS = parseInt(
  process.env.PRISM_DARK_FACTORY_POLL_MS || "30000", 10
);

/** Default max wall-clock time per pipeline (ms). Default: 15 minutes. */
export const PRISM_DARK_FACTORY_MAX_RUNTIME_MS = parseInt(
  process.env.PRISM_DARK_FACTORY_MAX_RUNTIME_MS || "900000", 10
);

// ─── v9.3: TurboQuant ResidualNorm Tiebreaker ─────────────────
// When two compressed cosine scores are within ε of each other,
// prefer the candidate with lower residualNorm (its compressed
// representation captured more signal energy, making its score
// more trustworthy). Empirically validated: ε=0.005 gives +2pp
// R@1, +1pp R@5 on random d=128 vectors. Set to 0 to disable.
//
// Only affects Tier-2 TurboQuant JS-side search (both SQLite and
// Supabase backends). Tier-1 native vector search is unaffected.

/** Tiebreaker threshold for TurboQuant Tier-2 ranking. 0 = disabled (default). */
const rawTiebreakerEpsilon = parseFloat(
  process.env.PRISM_TURBOQUANT_TIEBREAKER_EPSILON || "0"
);
export const PRISM_TURBOQUANT_TIEBREAKER_EPSILON =
  Number.isFinite(rawTiebreakerEpsilon) && rawTiebreakerEpsilon >= 0
    ? rawTiebreakerEpsilon
    : 0;

// ─── v9.x: Local LLM (prism-coder) Integration ────────────────────────────
// Enables background tasks (compaction, task-router fallback, pipeline ops)
// to use a local Ollama model instead of the cloud LLM provider.
//
// Default model is the 9b tier — fine-tuned on Prism tool schemas.
// Disabled by default so existing deployments are unaffected.
//
// Set PRISM_LOCAL_LLM_ENABLED=true to activate.
// Set PRISM_LOCAL_LLM_MODEL to override the model tag.
// Set PRISM_LOCAL_LLM_URL to override the Ollama endpoint (default: 127.0.0.1:11434).
// Set PRISM_LOCAL_LLM_TIMEOUT_MS to override per-call timeout (default: 60000, max: 300000).
// Set PRISM_STRICT_LOCAL_MODE=true to block cloud fallback when local LLM is enabled (HIPAA).

/** Master switch — enables the local prism-coder LLM for background tasks. */
export const PRISM_LOCAL_LLM_ENABLED =
  process.env.PRISM_LOCAL_LLM_ENABLED === "true"; // Opt-in, default false

const LOCAL_LLM_MODEL_OVERRIDE = (process.env.PRISM_LOCAL_LLM_MODEL || "").trim();
/** Ollama model tag for local LLM calls: the environment override, else the served catalogue's default tag ("" when none is served).
 *  Read at use time: the catalogue is served and loads after this module is imported. */
export const PRISM_LOCAL_LLM_MODEL = (): string => LOCAL_LLM_MODEL_OVERRIDE || (ollamaCatalogueTag("default") ?? "").trim();

/** Numeric loopback avoids queuing local health probes behind getaddrinfo work.
 * Explicit overrides still support custom hostnames and IPv6-only listeners. */
export const PRISM_LOCAL_LLM_URL =
  (process.env.PRISM_LOCAL_LLM_URL || "http://127.0.0.1:11434").trim();

/** Per-call timeout in ms. Prevents stalled background tasks. Capped at 300s. */
export const PRISM_LOCAL_LLM_TIMEOUT_MS = (() => {
  const raw = parseInt(process.env.PRISM_LOCAL_LLM_TIMEOUT_MS || "60000", 10);
  // FIX (integer overflow): values > 2^31-1 cause setTimeout to fire immediately,
  // which silently aborts every local LLM call and forces cloud fallback.
  // Cap at 300s (5 min) — no legitimate compaction call should take longer.
  const MAX_TIMEOUT = 300_000;
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_TIMEOUT) : 60_000;
})();

/**
 * Strict local mode — blocks cloud LLM fallback when local LLM is enabled.
 * Critical for HIPAA deployments where session data must never leave the device.
 * When true: compaction throws instead of falling back to Gemini.
 * When false (default): graceful cloud fallback on local LLM failure.
 */
export const PRISM_STRICT_LOCAL_MODE =
  process.env.PRISM_STRICT_LOCAL_MODE === "true";

/** Redact credentials from a URL for safe logging (strips user:pass@). */
function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "[invalid URL]";
  }
}

if (PRISM_LOCAL_LLM_ENABLED) {
  console.error(
    `[Prism] Local LLM enabled: model=${PRISM_LOCAL_LLM_MODEL() || "(from the served catalogue)"}, ` +
    `url=${redactUrl(PRISM_LOCAL_LLM_URL)}, timeout=${PRISM_LOCAL_LLM_TIMEOUT_MS}ms` +
    (PRISM_STRICT_LOCAL_MODE ? ", STRICT LOCAL MODE (no cloud fallback)" : "")
  );
}

// ─── v11.0: Zero-Search Retrieval (HRR) ───────────────────────
// Dynamic dimension selection based on available system memory.
// Higher dimensions = higher fact capacity but slower unbinding.

import { totalmem } from "node:os";
import { served } from "./utils/thinPolicy.js";

export const PRISM_HRR_DIMENSION = (() => {
  // 1. Manual override via env var
  const envVal = parseInt(process.env.PRISM_HRR_DIMENSION || "0", 10);
  if (envVal > 0) {
    // Ensure power of 2 for FFT
    if ((envVal & (envVal - 1)) !== 0) {
      console.error(`Warning: PRISM_HRR_DIMENSION (${envVal}) is not a power of 2. FFT unbinding may fail.`);
    }
    return envVal;
  }

  // 2. Auto-adjustment based on system RAM
  const totalRamGb = totalmem() / (1024 ** 3);

  if (totalRamGb >= 48) return 8192; // High-end (M4 Max)
  if (totalRamGb >= 32) return 4096; // Mid-high (M3 Pro)
  if (totalRamGb >= 16) return 2048; // Standard (M1/M2/M3)
  return 1024; // Low-memory / Baseline
})();

if (PRISM_DEBUG_LOGGING) {
  console.error(`[Prism] HRR Zero-Search Dimension: ${PRISM_HRR_DIMENSION} (Total RAM: ${(totalmem() / (1024 ** 3)).toFixed(1)}GB)`);
}

// ─── v12.1: Implicit Memory NER ──────────────────────────────
// Automatically extracts entities from raw conversation text.
// Rule-based extraction is always available. LLM extraction requires
// PRISM_LOCAL_LLM_ENABLED=true.

/** Master switch for auto-NER on session_save_ledger calls. */
export const PRISM_NER_AUTO_EXTRACT =
  process.env.PRISM_NER_AUTO_EXTRACT === "true"; // Opt-in

/** Minimum confidence threshold for NER results. Default: 0.6 */
export const PRISM_NER_MIN_CONFIDENCE = parseFloat(
  process.env.PRISM_NER_MIN_CONFIDENCE || "0.6"
);

// ─── v12.1: Onboarding Wizard ────────────────────────────────
// First-run setup experience for new users.

/** If true, show onboarding wizard on first load_context call. Default: true */
export const PRISM_ONBOARDING_ENABLED =
  process.env.PRISM_ONBOARDING_ENABLED !== "false"; // Default: true

// ─── v12.2: API Usage Analytics ──────────────────────────────
// Tracks tool invocations for per-project usage reporting.

/** Master switch for API usage analytics tracking. Default: true */
export const PRISM_ANALYTICS_ENABLED =
  process.env.PRISM_ANALYTICS_ENABLED !== "false"; // Default: true

/** Buffer flush threshold (number of invocations before writing). Default: 25 */
export const PRISM_ANALYTICS_FLUSH_THRESHOLD = parseInt(
  process.env.PRISM_ANALYTICS_FLUSH_THRESHOLD || "25", 10
);

// ─── v12.2: Notification System ──────────────────────────────
// Sends alerts for significant memory events.

/** Webhook URL for notifications. Set to enable webhook channel. */
export const PRISM_NOTIFICATION_WEBHOOK = process.env.PRISM_NOTIFICATION_WEBHOOK;

/** Slack webhook URL for notifications. Set to enable Slack channel. */
export const PRISM_NOTIFICATION_SLACK = process.env.PRISM_NOTIFICATION_SLACK;

/** Minimum severity for notifications: info, warning, critical. Default: warning */
export const PRISM_NOTIFICATION_MIN_SEVERITY =
  (process.env.PRISM_NOTIFICATION_MIN_SEVERITY || "warning") as "info" | "warning" | "critical";

// ─── v12.2: Automated Backup ─────────────────────────────────
// Scheduled SQLite database backups.

/** Backup schedule: hourly, daily, weekly, manual. Default: manual (disabled). */
export const PRISM_BACKUP_SCHEDULE =
  (process.env.PRISM_BACKUP_SCHEDULE || "manual") as "hourly" | "daily" | "weekly" | "manual";

/** Maximum number of backups to retain. Default: 7 */
export const PRISM_BACKUP_MAX = parseInt(
  process.env.PRISM_BACKUP_MAX || "7", 10
);

/** Custom backup directory. Default: ~/.prism/backups/ */
export const PRISM_BACKUP_DIR = process.env.PRISM_BACKUP_DIR || "";

/** Enable automated backup scheduler at startup. */
export const PRISM_BACKUP_ENABLED =
  PRISM_BACKUP_SCHEDULE !== "manual";

if (PRISM_BACKUP_ENABLED && PRISM_DEBUG_LOGGING) {
  console.error(`[Prism] Backup scheduler: ${PRISM_BACKUP_SCHEDULE}, max=${PRISM_BACKUP_MAX}`);
}
