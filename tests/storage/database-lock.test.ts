import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, type Client } from "@libsql/client";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { SqliteStorage } from "../../src/storage/sqlite.js";
let dir: string, file: string, other: Client | undefined;
const configPath = process.env.PRISM_CONFIG_PATH;
beforeEach(() => {
  vi.resetModules();
  file = join(dir = mkdtempSync(join(tmpdir(), "prism-db-lock-")), "test.db");
});
afterEach(() => {
  other?.close();
  if (configPath === undefined) delete process.env.PRISM_CONFIG_PATH; else process.env.PRISM_CONFIG_PATH = configPath;
  delete process.env.PRISM_ANALYTICS_DB_PATH;
  rmSync(dir, { recursive: true, force: true });
});
/** What another program sees of the file. */
async function anotherProgram() {
  other = createClient({ url: `file:${file}` });
  await other.execute("PRAGMA busy_timeout = 200");
  return other;
}
const texts = async (db: Client, sql: string) => (await db.execute(sql)).rows.map(row => String(row[0]));
const canWrite = (db: Client) => db.execute("BEGIN IMMEDIATE").then(() => db.execute("ROLLBACK")).then(() => true, () => false);
/** Another program holds the write lock for `ms`. On its own thread, because a waiting write stops this one. */
async function holdFor(ms: number) {
  const worker = new Worker(`
    const { workerData: { client, file, ms }, parentPort } = require("node:worker_threads");
    const db = require(client).createClient({ url: "file:" + file });
    (async () => {
      await db.execute("PRAGMA busy_timeout = 2000");
      await db.execute("BEGIN IMMEDIATE");
      parentPort.postMessage("locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      await db.execute("COMMIT"); db.close();
    })();`, { eval: true, workerData: { client: createRequire(import.meta.url).resolve("@libsql/client"), file, ms } });
  const released = once(worker, "exit");
  await once(worker, "message");
  return { released };
}
/** The memory store on a new file, and its connection. */
async function memory() {
  const storage = new SqliteStorage();
  await storage.initialize(undefined, file);
  return { storage, db: (storage as unknown as { db: Client }).db };
}
const add = (value: string) => `INSERT INTO t (v) VALUES ('${value}')`;
async function table() {
  const opened = await memory();
  await opened.db.execute("CREATE TABLE t (v TEXT UNIQUE)");
  return opened;
}

describe("two programs on one database file", () => {
  it("memory, first start: every entry reported as saved is in the file after a 20 ms overlap", async () => {
    const { storage } = await memory();
    const save = (summary: string) => storage.saveLedger({ project: "garden", summary, user_id: "default", conversation_id: "c" })
      .then(() => summary, () => "failed");
    const said = [await save("entry 1")];
    const { released } = await holdFor(20);
    said.push(await save("entry 2"));
    await released;
    said.push(await save("entry 3"), await save("entry 4"));
    const reader = await anotherProgram();
    expect(await texts(reader, "SELECT summary FROM session_ledger ORDER BY summary")).toEqual(said.filter(text => text !== "failed"));
    expect(await canWrite(reader)).toBe(true);
    expect(said).toContain("entry 2");
    await storage.close();
  });
  it("memory, first start: the waiting time and the foreign key check are on", async () => {
    const { storage, db } = await memory();
    expect(await texts(db, "PRAGMA busy_timeout")).toEqual(["5000"]);
    expect(await texts(db, "PRAGMA foreign_keys")).toEqual(["1"]);
    await storage.close();
  });
  it("settings: a lock longer than the waiting time never ends as saved without the value", async () => {
    process.env.PRISM_CONFIG_PATH = file;
    const settings = await import("../../src/storage/configStorage.js");
    await settings.setSetting("probe", "before");
    const { released } = await holdFor(6_000);
    const said = await settings.setSetting("probe", "after").then(() => "saved", () => "failed");
    await released;
    const reader = await anotherProgram();
    const [value] = await texts(reader, "SELECT value FROM system_settings WHERE key = 'probe'");
    expect(said === "failed" || value === "after", `reported ${said}, the file holds "${value}"`).toBe(true);
    expect(await canWrite(reader)).toBe(true);
    settings.closeConfigStorage();
  }, 40_000);
  it("usage statistics: a short lock is waited out and the file stays free", async () => {
    process.env.PRISM_ANALYTICS_DB_PATH = file;
    const analytics = await import("../../src/utils/analytics.js");
    const call = () => { analytics.recordInvocation("tool", "garden", {}, "ok", 1, true); return analytics.flushBuffer(); };
    expect(await call()).toBe(1);
    const { released } = await holdFor(200);
    expect(await call()).toBe(1);
    await released;
    const reader = await anotherProgram();
    expect(await texts(reader, "SELECT count(*) FROM api_analytics")).toEqual(["2"]);
    expect(await canWrite(reader)).toBe(true);
    analytics._resetDb();
  });
  it("only openDatabase opens a local database file", () => {
    const src = new URL("../../src/", import.meta.url);
    const found = (readdirSync(src, { recursive: true }) as string[])
      .filter(name => name.endsWith(".ts") && readFileSync(new URL(name, src), "utf8").split("\n")
        .some(line => /["'](?:(?:@libsql\/client|libsql)(?:\/\w+)?|better-sqlite3|sqlite3|node:sqlite)["']/.test(line) && !/^\s*import type\b/.test(line)))
      .map(name => name.replace(/\\/g, "/")).sort();
    // Known and left as they are: backup.ts asks for a library that is not installed, runner.ts only reads (sqlite3 -readonly).
    expect(found).toEqual(["storage/openDatabase.ts", "utils/backup.ts", "verification/runner.ts"]);
  });
});

describe("openDatabase after a locked file", () => {
  async function shortWait() {
    const { openDatabase } = await import("../../src/storage/openDatabase.js");
    const db = openDatabase(file, ["busy_timeout = 100"]);
    await db.execute("PRAGMA journal_mode = WAL");
    await db.execute("CREATE TABLE t (v TEXT)");
    return { db, reader: await anotherProgram() };
  }
  const writes: Record<string, (db: Client) => Promise<unknown>> = {
    execute: db => db.execute(add("refused")), batch: db => db.batch([add("refused")], "write"),
    executeMultiple: db => db.executeMultiple(add("refused")), migrate: db => db.migrate([add("refused")]),
    transaction: db => db.transaction(),
  };
  it.each(Object.keys(writes))("%s fails, and what is written next is in the file", async name => {
    const { db, reader } = await shortWait();
    await reader.execute("BEGIN IMMEDIATE");
    await expect(writes[name](db)).rejects.toMatchObject({ code: expect.stringMatching(/^SQLITE_BUSY/) });
    await reader.execute("COMMIT");
    await db.execute(add("later"));
    expect(await texts(reader, "SELECT v FROM t")).toEqual(["later"]);
    expect(await canWrite(reader)).toBe(true);
    expect(await texts(db, "PRAGMA busy_timeout")).toEqual(["100"]);
    db.close();
  });
  it("a client that is closed beside a refused write stays closed", async () => {
    const { db, reader } = await shortWait();
    await reader.execute("BEGIN IMMEDIATE");
    const refused = db.execute(add("refused")).catch(error => error.code);
    db.close();
    expect(await refused).toBe("SQLITE_BUSY");
    await reader.execute("COMMIT");
    expect(db.closed).toBe(true);
    await expect(db.execute(add("later"))).rejects.toThrow(/closed/);
  });
  // Windows does not let a folder with an open file in it be moved.
  it.skipIf(process.platform === "win32")("a file that cannot be reopened at the moment of the lock is reopened by a later call", async () => {
    const { db, reader } = await shortWait();
    await reader.execute("BEGIN IMMEDIATE");
    renameSync(dir, `${dir}-away`);
    const refused = await db.execute(add("refused")).catch(error => error.code);
    await db.execute(add("still away")).catch(() => {});
    renameSync(`${dir}-away`, dir);
    await reader.execute("COMMIT");
    const later = await db.execute(add("later")).then(() => "written", error => error.message);
    expect([refused, later]).toEqual(["SQLITE_BUSY", "written"]);
    expect(await texts(reader, "SELECT v FROM t")).toEqual(["later"]);
    expect(await canWrite(reader)).toBe(true);
    db.close();
  });
  it("a second write started in the same moment does not run on the broken connection", async () => {
    const { db, reader } = await shortWait();
    await reader.execute("BEGIN IMMEDIATE");
    // The lock ends when the first write has failed, before the second one runs.
    const first = db.execute(add("first")).catch(async error => { await reader.execute("COMMIT"); return error.code; });
    const second = db.execute(add("second"));
    expect(await first).toBe("SQLITE_BUSY");
    await second;
    await db.execute(add("third"));
    expect(await texts(reader, "SELECT v FROM t ORDER BY v")).toEqual(["second", "third"]);
    expect(await canWrite(reader)).toBe(true);
    db.close();
  });
});
describe("guards: as before the change", () => {
  it("after a refused duplicate the next write is in the file", async () => {
    const { storage, db } = await table();
    await db.execute(add("one"));
    await expect(db.execute(add("one"))).rejects.toThrow(/UNIQUE/);
    await db.execute(add("two"));
    expect(await texts(await anotherProgram(), "SELECT v FROM t ORDER BY v")).toEqual(["one", "two"]);
    await storage.close();
  });
  it("a transaction is written on commit and not on rollback", async () => {
    const { storage, db } = await table();
    for (const [value, end] of [["dropped", "rollback"], ["kept", "commit"]] as const) {
      const tx = await db.transaction();
      await tx.execute(add(value));
      await tx[end]();
    }
    expect(await texts(await anotherProgram(), "SELECT v FROM t")).toEqual(["kept"]);
    await storage.close();
    await expect(db.execute("SELECT 1")).rejects.toThrow(/closed/);
  });
  it("a save followed at once by close() is in the file", async () => {
    const { storage, db } = await table();
    void db.execute(add("last"));
    db.close();
    expect(await texts(await anotherProgram(), "SELECT v FROM t")).toEqual(["last"]);
    await storage.close();
  });
  it("close() closes the connection and leaves the file free", async () => {
    const { storage, db } = await table();
    await storage.close();
    expect(db.closed).toBe(true);
    expect(await canWrite(await anotherProgram())).toBe(true);
  });
});
