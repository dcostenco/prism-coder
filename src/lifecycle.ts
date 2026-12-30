/**
 * Server Lifecycle Management
 * Handles singleton PID locking, graceful shutdown, and SQLite handle cleanup.
 *
 * CRITICAL: All logging MUST use console.error() (stderr).
 * Using console.log() (stdout) will corrupt the MCP JSON-RPC stream.
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execFileSync } from "child_process";
import { closeConfigStorage } from "./storage/configStorage.js";
import { getStorage } from "./storage/index.js";
import { shutdownTelemetry } from "./utils/telemetry.js";
import { BackgroundTaskRegistry } from "./utils/backgroundTasks.js";

const PRISM_DIR = path.join(os.homedir(), ".prism-mcp");

/**
 * Instance-aware PID file.
 * Set PRISM_INSTANCE env var to run multiple Prism MCP servers
 * side-by-side (e.g. "athena-public" and "prism-mcp").
 * Each instance gets its own PID file to prevent lock conflicts.
 */
const INSTANCE_NAME = process.env.PRISM_INSTANCE || "default";
const PID_FILE = path.join(PRISM_DIR, `server-${INSTANCE_NAME}.pid`);

function log(msg: string) {
  console.error(`[Prism Lifecycle] ${msg}`);
}

// The registry lives in its own small module so request code can register a task without importing the server lifecycle.
export { BackgroundTaskRegistry };

function readOwnerPid(): number {
  const raw = fs.readFileSync(PID_FILE, "utf8").trim();
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1 || String(pid) !== raw) {
    throw new Error("Invalid Prism PID file");
  }
  return pid;
}

// Only positive evidence permits takeover. A restricted host may be unable
// to signal a peer or run ps while that peer is still serving another client.
function inspectOwner(pid: number): "dead" | "orphan" | "preserve" {
  if (pid === process.pid) return "preserve";
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "preserve";
  }
  if (process.platform === "win32") return "preserve";

  try {
    // SECURITY: Use execFileSync (no shell) to prevent command injection.
    // The PID comes from a file that could be tampered with by another process.
    const ppid = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    return ppid === "1" ? "orphan" : "preserve";
  } catch {
    return "preserve";
  }
}

/**
 * Ensures valid server execution state.
 * 
 * LOGIC:
 * 1. If --no-lock is passed, skip everything (testing mode).
 * 2. If PID file exists:
 *    - If process is dead: Overwrite lock.
 *    - If process is alive AND is an orphan (PPID=1): Kill it (Zombie), then overwrite.
 *    - If process is alive AND has a parent: Log warning, allow coexistence (don't kill).
 */
export function acquireLock() {
  if (process.argv.includes("--no-lock")) {
    log("Lock acquisition skipped (--no-lock flag)");
    return;
  }

  if (!fs.existsSync(PRISM_DIR)) {
    fs.mkdirSync(PRISM_DIR, { recursive: true });
  }

  if (fs.existsSync(PID_FILE)) {
    try {
      const oldPid = readOwnerPid();
      const owner = inspectOwner(oldPid);
      if (owner === "preserve" && fs.existsSync(PID_FILE)) {
        log("Existing PID ownership retained. Coexisting...");
        return;
      }
      if (owner === "orphan") {
        log(`Found orphan process (PID ${oldPid}, PPID=1). Terminating...`);
        try {
          process.kill(oldPid, "SIGTERM");
          setTimeout(() => {
            if (inspectOwner(oldPid) === "orphan") {
              try { process.kill(oldPid, "SIGKILL"); } catch {}
            }
          }, 100);
        } catch (error) {
          // It may have exited between the parent check and the signal.
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log(`Warning: Failed to process existing PID file: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
  }

  // Claim the lock for this process — use 'wx' for atomic exclusive creation (prevents TOCTOU)
  try {
    fs.writeFileSync(PID_FILE, process.pid.toString(), { encoding: "utf8", flag: "wx" });
    log(`Acquired singleton lock (PID ${process.pid})`);
  } catch (wxErr: any) {
    if (wxErr.code === "EEXIST") {
      // File was created between our check and write — re-read and verify
      try {
        const racePid = readOwnerPid();
        const raceOwner = inspectOwner(racePid);
        if (readOwnerPid() === racePid && raceOwner !== "preserve") {
          fs.writeFileSync(PID_FILE, process.pid.toString(), "utf8");
          log(`Acquired singleton lock (PID ${process.pid}) — stale PID ${racePid} replaced`);
        } else {
          log(`Existing PID ownership retained. Coexisting...`);
          return;
        }
      } catch (innerErr) {
        // A retiring owner can remove its file while ps runs. Retry once,
        // using exclusive creation so a new owner always wins.
        if ((innerErr as NodeJS.ErrnoException).code === "ENOENT") {
          try {
            fs.writeFileSync(PID_FILE, String(process.pid), { flag: "wx" });
          } catch (retryError) {
            if ((retryError as NodeJS.ErrnoException).code !== "EEXIST") {
              log(`Failed to reclaim PID file: ${String(retryError)}`);
            }
          }
          return;
        }
        log(`Warning: Failed to handle PID race: ${innerErr instanceof Error ? innerErr.message : String(innerErr)}`);
      }
    } else {
      log(`Warning: Failed to write PID file: ${wxErr instanceof Error ? wxErr.message : String(wxErr)}`);
    }
  }
}

/**
 * Registers handlers to close SQLite file handles cleanly when the server stops.
 */
export function registerShutdownHandlers(): (reason: string) => void {
  let shuttingDown = false;

  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Shutting down gracefully (${reason})...`);

    try {
      // 0. Stop the Dark Factory background runner first (prevents new DB writes)
      try {
        const { stopDarkFactoryRunner } = await import("./darkfactory/runner.js");
        stopDarkFactoryRunner();
      } catch {
        // Runner may not be initialized — safe to ignore
      }

      // 0.5 Await pending background tasks (max 5s timeout)
      await BackgroundTaskRegistry.awaitAll(5000);

      // 0.5. Flush OTel span buffer FIRST — before any DBs are closed.
      //    BatchSpanProcessor holds spans in memory (up to 5s). If we close
      //    DBs first, spans that reference DB operations lose their context.
      //    shutdownTelemetry() is a no-op when otel_enabled=false.
      await shutdownTelemetry();

      const storage = await getStorage();


      // 1. Flush pending SDM matrices to disk
      try {
        const { getAllActiveSdmProjects, getSdmEngine } = await import("./sdm/sdmEngine.js");
        const sdmProjects = getAllActiveSdmProjects();
        if (sdmProjects.length > 0) {
          log(`Flushing SDM state for ${sdmProjects.length} active projects...`);
          for (const project of sdmProjects) {
            try {
              const sdm = getSdmEngine(project);
              // Ensure we aren't saving an empty state unnecessarily if possible, 
              // but UPSERT handles it cleanly regardless.
              const state = sdm.exportState();
              await storage.saveSdmState(project, state);
            } catch (err) {
              log(`Failed to flush SDM state for "${project}": ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      } catch (err) {
        log(`Failed to load SDM engine during shutdown: ${err instanceof Error ? err.message : String(err)}`);
      }

      // 2. Close system settings DB
      closeConfigStorage();

      // 3. Close main ledger DB
      if (storage && typeof storage.close === "function") {
        await storage.close();
      }

      // 3. Remove PID lockfile (only if WE own it)
      if (fs.existsSync(PID_FILE)) {
        try {
          const storedPid = readOwnerPid();
          if (storedPid === process.pid) {
            fs.unlinkSync(PID_FILE);
          }
        } catch {
          // Ignore read errors during shutdown
        }
      }
    } catch (err) {
      log(`Error during shutdown cleanup: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      process.exit(0);
    }
  };

  // OS Signals
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));

  // MCP Client Disconnect (CRITICAL)
  process.stdin.on("close", () => {
    shutdown("CLIENT_DISCONNECTED_STDIN_CLOSED");
  });

  return (reason: string) => {
    void shutdown(reason);
  };
}
