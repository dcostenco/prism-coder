/**
 * Global Test Setup — Prism MCP Test Framework
 *
 * ═══════════════════════════════════════════════════════════════════
 * PURPOSE:
 *   This file runs ONCE before any test suite executes. It ensures:
 *   1. Environment variables are configured for test mode
 *   2. Temp directories for test SQLite databases exist
 *   3. Console output is directed to stderr (MCP safety)
 *
 * CRITICAL MCP SAFETY NOTE:
 *   The MCP server communicates via stdout. If any test accidentally
 *   writes to stdout, it could corrupt the JSON-RPC stream in a
 *   real server context. We set PRISM_STORAGE=local to keep tests
 *   isolated from any cloud Supabase backend.
 * ═══════════════════════════════════════════════════════════════════
 */

import { mkdirSync, rmSync } from "fs";
import { vi } from "vitest";
import { join } from "path";
import { config } from "dotenv";

// Load .env from project root so tests can access API keys (GOOGLE_API_KEY, etc.)
// Must happen before any other Prism module imports resolve config.ts
config();

// Unset Synalux cloud credentials AFTER dotenv loads them — tests must
// never hit the live portal. This ensures SYNALUX_CONFIGURED=false in
// config.ts and getEntitlements() falls back to FREE_ENTITLEMENTS.
// (Without this, tests pass in CI but fail locally when .env has a key.)
delete process.env.PRISM_SYNALUX_API_KEY;
delete process.env.PRISM_SYNALUX_BASE_URL;

/**
 * TEMP_DIR is where test SQLite databases are created.
 * Each test suite gets its own unique DB file within this directory
 * to avoid cross-contamination between parallel test runs.
 */
export const TEMP_DIR = join(process.cwd(), "tests", ".tmp");

// ─── Environment Setup ───────────────────────────────────────────
// No test may read the real home directory (an installed oMLX server, settings, caches):
// everything that asks the OS for the home directory gets an empty per-process folder.
// A test that needs files in a home sets its own HOME.
// The real home is kept in PRISM_TEST_REAL_HOME for the few tests that probe the machine's
// own tools (for example the Python browser runtime); only the first file of a process
// records it, so later files never mistake the empty home for the real one.
{
  process.env.PRISM_TEST_REAL_HOME ??= process.env.HOME ?? "";
  const home = join(TEMP_DIR, `home-${process.pid}`);
  // Emptied on every use: a reused process ID must never land on a leftover.
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
}

// Nor may a test inherit the oMLX server key, endpoint or model of the machine running it.
for (const name of ["OMLX_API_KEY", "OMLX_BASE_URL", "OMLX_MODEL"]) delete process.env[name];

// Force local storage mode so tests never hit Supabase
process.env.PRISM_STORAGE = "local";

// Use a test-specific data directory so real user data is never touched
process.env.PRISM_DATA_DIR = TEMP_DIR;
process.env.PRISM_CONFIG_PATH = join(TEMP_DIR, `prism-config-${process.pid}.db`);

// Disable the dashboard server during tests to avoid port conflicts
process.env.PRISM_DASHBOARD_PORT = "0";

// Disable Hivemind by default — individual test suites enable it as needed
process.env.PRISM_ENABLE_HIVEMIND = "false";

// Unit tests opt into skill synchronization explicitly with injected fetch and
// filesystem dependencies. Never let unrelated handler tests call production.
process.env.PRISM_SKILL_SYNC_DISABLED = "true";

// ─── Directory Setup ─────────────────────────────────────────────
// Ensure the temp directory exists before any test uses it
mkdirSync(TEMP_DIR, { recursive: true });

// oMLX coding needs a selected safety classifier (unset refuses). Tests start with the
// installer's catalogue choice saved, written straight to this process's settings file. The
// catalogue module is loaded only to read the ID and then dropped from the module registry,
// so a test that mocks a dependency of the installer still sees its own mock. A test about
// the unset case clears or replaces the value itself.
{
  const { createClient } = await import("@libsql/client");
  // The installer's classifier choice, from the model catalogue the tests use (synthetic on every run: tests/fixtures/testPolicyPins.ts).
  const { readFileSync } = await import("node:fs");
  const catalogue = JSON.parse(readFileSync((await import("./fixtures/fixtureOverrides.js")).modelCatalogueUrl(), "utf8")) as { omlx: { models: Array<{ id: string; role: string }> } };
  const OMLX_CLASSIFIER_CATALOGUE = catalogue.omlx.models.filter(model => model.role === "classifier");
  const client = createClient({ url: `file:${process.env.PRISM_CONFIG_PATH}` });
  await client.execute("CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)");
  await client.execute({ sql: "INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: ["omlx_classifier_model_v1", OMLX_CLASSIFIER_CATALOGUE[0].id] });
  client.close();
  vi.resetModules();
}

// Pure model tests inject transport; they must not compete for the host's
// physical device lease. Explicit-port child-process tests exercise real leases.
const { _setOrdinaryLeaseForTest } = await import("../src/utils/omlxProvider.js");
_setOrdinaryLeaseForTest(async () => async () => {});

// A mocked model call must never fall through to the user's real daemons.
// Tests with explicit fetch mocks or their own ephemeral HTTP ports still work.
const nativeTestFetch = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      && ["11434", "8000"].includes(url.port)) {
    throw new Error("Live local model HTTP is forbidden in unit tests; inject transport");
  }
  return nativeTestFetch(input, init);
}) as typeof fetch;

// No test may bind the machine-wide device lease port: a test that did would collide with every other test file, and with the
// owner's real local models. Explicit-port tests use their own ports; unit tests inject the lease (it survives a module reset).
{
  const net = await import("node:net");
  const LEASE_PORT = 19438;
  const nativeListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: import("node:net").Server, ...args: unknown[]) {
    const first = args[0] as unknown;
    const port = typeof first === "number" || typeof first === "string" ? first : typeof first === "object" && first !== null ? (first as { port?: unknown }).port : undefined;
    if (port === LEASE_PORT || port === String(LEASE_PORT)) {
      throw new Error("A test must not bind the machine-wide device lease port " + LEASE_PORT + "; inject the lease (_setOrdinaryLeaseForTest) or use its own port");
    }
    return (nativeListen as (...a: unknown[]) => unknown).apply(this, args) as ReturnType<typeof nativeListen>;
  } as typeof net.Server.prototype.listen;
}

// ─── Clinical-floor policy ────────────────────────────────────────
// The shipped state is "a clinical-floor policy is loaded" (the artifact is pinned per release and held on disk). A synthetic
// policy of made-up tokens stands in for it, so tests of other behaviour meet the same state a production device does and
// clinical-territory text in them is not handed to the host (G1). A test of the absent state calls unloadFloor().
// PRISM_TEST_POLICY_STATE=absent runs a suite in the shipped state before any policy exists (nothing loaded): clinical-territory tests then
// meet G1, so a few of them are expected to differ; the rest must not. (A test-runner switch only; the product has none.)
if (process.env.PRISM_TEST_POLICY_STATE !== "absent") {
  // The floor's acceptance runs in the decision module: the synthetic module is loaded and imported first.
  const { loadDefaultThinPolicies, importDecisionModuleForTest } = await import("./fixtures/thinPolicySynthetic.js");
  loadDefaultThinPolicies();
  await importDecisionModuleForTest();
  const { loadSyntheticFloor } = await import("./fixtures/clinicalFloorSynthetic.js");
  if (!loadSyntheticFloor().loaded) throw new Error("the synthetic clinical-floor policy did not load");
}

// ─── Thin-client policy (layer1-rules, safety-gate, behaviour-protocol) ───────────
// The same shipped state: the served safety kinds are loaded. Synthetic artifacts of made-up tokens stand in for Synalux's.
// PRISM_TEST_POLICY_STATE=absent leaves them unloaded too.
if (process.env.PRISM_TEST_POLICY_STATE !== "absent") {
  const { loadDefaultThinPolicies } = await import("./fixtures/thinPolicySynthetic.js");
  const loaded = loadDefaultThinPolicies();
  for (const [kind, ok] of Object.entries(loaded)) if (!ok) throw new Error(`the ${kind} test policy did not load`);
  // The routing feature (memory only, an entitled account's): held before every test, once the test file has loaded with its own mocks.
  const { beforeEach } = await import("vitest");
  const { loadRoutingFeature } = await import("./fixtures/thinPolicySynthetic.js");
  // A test file whose own mocks keep the loader from importing (an incomplete os mock) does not use the feature: nothing to hold there.
  beforeEach(async () => { await loadRoutingFeature().catch(() => false); });
  // The decision module is imported from its verified envelope before a test runs (the snapshot reads only an imported module).
  const { importDecisionModuleForTest } = await import("./fixtures/thinPolicySynthetic.js");
  beforeEach(async () => { await importDecisionModuleForTest().catch(() => false); });
}
