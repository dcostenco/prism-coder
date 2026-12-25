/**
 * `prism sync push`: the upload from the memory on this computer to a person's own Supabase.
 *
 * It printed "already up-to-date" and ended with success when the table refused every handoff
 * (the shipped table has no key_context and no active_branch), when the key was refused and when
 * nobody answered. History entries never left the computer: the memory file refuses a request that
 * names the columns role and event_type.
 *
 * A real memory file and the real command; the cloud is a small server that answers as PostgREST does.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SqliteStorage } from "../../src/storage/sqlite.js";

const PERSON = "gardener", KEY = "service-key-of-the-gardener";
type Row = Record<string, any>;

let folder: string, storage: SqliteStorage, server: http.Server, address: string;
/** What the cloud holds, which columns its table lacks, and what it refuses. */
let cloud: { handoffs: Row[]; history: Row[]; lacks: string[]; refuse: (table: string, row: Row | null) => [number, Row | string] | null };

/** The memory file where the command looks for it. */
const open = async () => {
  storage = new SqliteStorage();
  await storage.initialize(true, join(folder, ".prism-mcp", "data.db"));
};

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "prism-upload-"));
  mkdirSync(join(folder, ".prism-mcp"));
  await open();
  cloud = { handoffs: [], history: [], lacks: ["active_branch", "key_context"], refuse: () => null };
  server = http.createServer((request, response) => {
    let text = "";
    request.on("data", part => { text += part; });
    request.on("end", () => {
      const url = new URL(request.url!, "http://cloud"), table = url.pathname.split("/").pop()!;
      const row = text ? JSON.parse(text) as Row : null, rows = table === "session_handoffs" ? cloud.handoffs : cloud.history;
      const answer = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(typeof body === "string" ? body : JSON.stringify(body)); };
      const refused = cloud.refuse(table, row);
      if (refused) return answer(...refused);
      if (request.method === "GET") {
        const ids = url.searchParams.get("id")?.replace(/^in\.\(|\)$/g, "").split(",");
        const asked = [...url.searchParams].filter(([, value]) => value.startsWith("eq."));
        return answer(200, rows.filter(r => (!ids || ids.includes(r.id)) && asked.every(([column, value]) => String(r[column]) === value.slice(3))));
      }
      const unknown = table === "session_handoffs" ? cloud.lacks.find(column => column in row!) : undefined;
      if (unknown) return answer(400, { code: "PGRST204", details: null, hint: null, message: `Could not find the '${unknown}' column of 'session_handoffs' in the schema cache` });
      const old = rows.findIndex(r => table === "session_handoffs" && r.project === row!.project && r.role === row!.role && r.user_id === row!.user_id);
      if (old >= 0) rows[old] = { ...rows[old], ...row }; else rows.push(table === "session_handoffs" ? { version: 1, ...row } : row!);
      return answer(201, [row]);
    });
  });
  await new Promise<void>(ready => { server.listen(0, "127.0.0.1", ready); });
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await storage.close();
  await new Promise(done => { server.close(done); server.closeAllConnections(); });
  rmSync(folder, { recursive: true, force: true });
});

const saveHandoff = (project: string, more: Row = {}) => storage.saveHandoff({
  project, user_id: PERSON, role: "global", last_summary: `Summary of ${project}`, pending_todo: ["Buy a ladder"], active_decisions: ["No poison"], keywords: ["garden"], ...more,
});
const saveHistory = async (project: string, summary: string, more: Row = {}) =>
  ((await storage.saveLedger({ project, conversation_id: "spring", summary, user_id: PERSON, role: "global", ...more } as any)) as Row[])[0].id as string;
const change = (sql: string, ...args: string[]) => (storage as any).db.execute({ sql, args });

/** The built Prism, in a home of its own. */
const prism = async (args: string[], env: Row = {}) => {
  await storage.close();
  const result = await new Promise<{ code: number; out: string; err: string }>(done => {
    execFile(process.execPath, args, {
      env: {
        PATH: process.env.PATH, HOME: folder, USERPROFILE: folder, SystemRoot: process.env.SystemRoot,
        PRISM_USER_ID: PERSON, SUPABASE_URL: address, SUPABASE_KEY: KEY, ...env,
      } as NodeJS.ProcessEnv,
    }, (error, out, err) => done({ code: error ? Number(error.code) : 0, out, err }));
  });
  await open();
  return { ...result, all: result.out + result.err };
};
const upload = (options: string[] = [], env: Row = {}) => prism([resolve("dist/cli.js"), "sync", "push", ...options], env);
/** What a program reads when it loads the memory of a project; the start of Prism is part of it. `before` happens in the same process. */
const load = async (project: string, role = "global", before = "", env: Row = {}) => (await prism(["--input-type=module", "-e", `
  const { sessionLoadContextHandler } = await import(${JSON.stringify(pathToFileURL(resolve("dist/tools/ledgerHandlers.js")).href)});
  const load = () => sessionLoadContextHandler(${JSON.stringify({ project, role, level: "quick" })});
  ${before}
  const answer = await load();
  console.log(answer.content.map(part => part.text).join("\\n"));
  process.exit(0);
`], { PRISM_STORAGE: "local", ...env })).out;

it("sends the handoff into the shipped table and names what stayed on this computer", async () => {
  await saveHandoff("garden", { key_context: "Water every evening", active_branch: "spring" });
  await saveHandoff("kitchen");

  const { code, out, all } = await upload();

  expect(cloud.handoffs.map(r => [r.project, r.last_summary, r.pending_todo, r.active_decisions])).toEqual([
    ["garden", "Summary of garden", ["Buy a ladder"], ["No poison"]], ["kitchen", "Summary of kitchen", ["Buy a ladder"], ["No poison"]],
  ]);
  expect(code).toBe(0);
  expect(out).toMatch(/2 handoff/);
  const stayed = all.split("\n").filter(line => /key context|branch/i.test(line)).join("\n");
  expect(stayed).toContain("garden");
  expect(stayed).not.toContain("kitchen");
  expect(stayed).toContain("next handoff you save");
});

it.each([[[]], [["key_context"]], [["active_branch"]]])("sends the key context and the branch when only these columns are missing: %j", async lacks => {
  cloud.lacks = lacks;
  await saveHandoff("garden", { key_context: "Water every evening", active_branch: "spring" });

  const { code, all } = await upload();

  expect(code).toBe(0);
  expect(cloud.handoffs[0]).toMatchObject({ last_summary: "Summary of garden" });
  expect(cloud.handoffs[0].key_context).toBe(lacks.includes("key_context") ? undefined : "Water every evening");
  expect(cloud.handoffs[0].active_branch).toBe(lacks.includes("active_branch") ? undefined : "spring");
  expect(/key context/i.test(all)).toBe(lacks.includes("key_context"));
  expect(/branch/i.test(all)).toBe(lacks.includes("active_branch"));
});

it("raises the version in the cloud, so that a program with the old one is told", async () => {
  for (let save = 0; save < 3; save++) await saveHandoff("garden");
  await saveHandoff("kitchen");
  cloud.handoffs = [{ project: "kitchen", user_id: PERSON, role: "global", version: 7, updated_at: "2026-01-01T00:00:00+00:00" }];

  await upload();

  expect(cloud.handoffs.map(r => [r.project, r.version]).sort()).toEqual([["garden", 3], ["kitchen", 8]]);
});

it("does not take the copy it has sent for the work of another program", async () => {
  for (const role of ["global", "dev"]) for (let save = 0; save < 3; save++) await saveHandoff("garden", { role });
  await saveHandoff("garden");
  await upload();

  for (const role of ["global", "dev"]) {
    await saveHandoff("garden", { role });
    expect(await load("garden", role)).toContain("garden");
    expect(await load("garden", role)).not.toContain("SPLIT-BRAIN");
  }

  // Another program saves in the cloud, but this computer has a later save and keeps its own.
  const row = cloud.handoffs.find(r => r.role === "global")!;
  Object.assign(row, { version: row.version + 1, updated_at: new Date(Date.parse(row.updated_at) + 1).toISOString().replace("Z", "456+00:00") });
  await change("UPDATE session_handoffs SET updated_at = datetime('now', '+1 minute')");
  expect(await load("garden")).toContain("SPLIT-BRAIN");
  expect(await load("garden", "dev")).not.toContain("SPLIT-BRAIN");
});

it("keeps the copies of two users of one computer apart", async () => {
  const neighbour = { PRISM_USER_ID: "neighbour" };
  await saveHandoff("garden");
  await saveHandoff("garden", { user_id: "neighbour" });
  await change("UPDATE session_handoffs SET updated_at = '2026-03-04 05:06:07' WHERE user_id = 'neighbour'");
  expect([(await upload()).code, (await upload([], neighbour)).code]).toEqual([0, 0]);
  // With a later save here the times differ, so the start does not note the copy again.
  for (const user_id of [PERSON, "neighbour"]) await saveHandoff("garden", { user_id });
  await change("UPDATE session_handoffs SET updated_at = datetime('now', '+1 minute')");

  for (const env of [{}, neighbour]) {
    expect(await load("garden", "global", "", env)).toContain("garden");
    expect(await load("garden", "global", "", env)).not.toContain("SPLIT-BRAIN");
  }
});

it("notes the copy again when the note is lost", async () => {
  for (let save = 0; save < 3; save++) await saveHandoff("garden");
  cloud.handoffs = [{ project: "garden", user_id: PERSON, role: "global", version: 7, updated_at: "2026-01-01T00:00:00+00:00" }];
  await upload();
  const settings = readdirSync(join(folder, ".prism-mcp")).filter(name => name.startsWith("prism-config.db"));
  expect(settings).toContain("prism-config.db");
  for (const name of settings) rmSync(join(folder, ".prism-mcp", name));

  expect(await load("garden")).not.toContain("SPLIT-BRAIN");
  await saveHandoff("garden");
  expect(await load("garden")).not.toContain("SPLIT-BRAIN");
});

it("a running Prism knows of an upload typed in a terminal", async () => {
  for (let save = 0; save < 3; save++) await saveHandoff("garden");

  const answer = await load("garden", "global", `
    await load();
    const { execFileSync } = await import("node:child_process");
    execFileSync(process.execPath, [${JSON.stringify(resolve("dist/cli.js"))}, "sync", "push"]);
    const { getStorage } = await import(${JSON.stringify(pathToFileURL(resolve("dist/storage/index.js")).href)});
    await (await getStorage()).saveHandoff({ project: "garden", user_id: "${PERSON}", role: "global", last_summary: "Saved after the upload" });
  `);

  expect(cloud.handoffs).toHaveLength(1);
  expect(answer).toContain("garden");
  expect(answer).not.toContain("SPLIT-BRAIN");
});

it("does not warn of a copy the start has taken over", async () => {
  cloud.handoffs = [{ project: "garden", user_id: PERSON, role: "global", version: 7, last_summary: "Saved in the cloud", updated_at: "2026-03-04T05:06:07.123456+00:00" }];

  // Already the load that belongs to the same start.
  const first = await load("garden");
  expect(first).toContain("garden");
  expect(first).not.toContain("SPLIT-BRAIN");
  await saveHandoff("garden");
  expect(await load("garden")).not.toContain("SPLIT-BRAIN");
});

it("does not send without another column the table lacks: that is a failure", async () => {
  cloud.lacks = ["active_decisions"];
  await saveHandoff("garden");

  const { code, all } = await upload();

  expect(cloud.handoffs).toEqual([]);
  expect(code).toBe(1);
  expect(all).toContain("Could not find the 'active_decisions' column");
  expect(all).not.toMatch(/up-to-date/i);
});

it("sends the recent history with its kind, role and real day", async () => {
  await saveHandoff("garden");
  const id = await saveHistory("garden", "Never prune in frost", { role: "dev", event_type: "correction", importance: 5, decisions: ["Wait for March"] });
  await change("UPDATE session_ledger SET created_at = ?, session_date = ? WHERE id = ?", "2026-03-04T05:06:07.000Z", "2026-03-04T05:06:07.000Z", id);
  const plain = await saveHistory("garden", "Planted the apple tree");
  await change("UPDATE session_ledger SET created_at = ?, session_date = NULL WHERE id = ?", "2026-03-03 23:30:00", plain);

  const { code, out } = await upload([], { TZ: "America/New_York" });

  expect(code).toBe(0);
  expect(out).toMatch(/2 ledger entries/);
  expect(cloud.history.find(r => r.id === id)).toMatchObject({
    project: "garden", user_id: PERSON, summary: "Never prune in frost", role: "dev", event_type: "correction", importance: 5, decisions: ["Wait for March"],
    created_at: "2026-03-04T05:06:07.000Z", conversation_id: "spring",
  });
  expect(cloud.history.find(r => r.id === id)!.session_date).toMatch(/^2026-03-04/);
  expect(cloud.history.find(r => r.id === plain)).toMatchObject({ created_at: "2026-03-03T23:30:00.000Z" });
  expect(cloud.history.find(r => r.id === plain)!.session_date).toMatch(/^2026-03-03/);
});

it("sends a history entry that failed with the next run, although the handoff is there already", async () => {
  await saveHandoff("garden");
  await saveHistory("garden", "Planted the apple tree");
  cloud.refuse = (table, row) => (table === "session_ledger" && row ? [503, { message: "Try again later" }] : null);

  const first = await upload();
  expect(first.code).toBe(1);
  expect(first.all).toContain("Try again later");
  expect(first.all).toContain("ledger entries of garden (1)");
  expect(cloud.handoffs).toHaveLength(1);

  cloud.refuse = () => null;
  const second = await upload();
  expect(second.code).toBe(0);
  expect(cloud.history.map(r => r.summary)).toEqual(["Planted the apple tree"]);

  const third = await upload();
  expect(third.code).toBe(0);
  expect(third.out).toMatch(/up-to-date/i);
  expect(third.out).toContain("the last 20 ledger entries of each project with a saved handoff");
  expect(cloud.history).toHaveLength(1);
});

it("says so when it cannot find out which history entries are there", async () => {
  await saveHandoff("garden");
  await saveHistory("garden", "Planted the apple tree");
  cloud.refuse = (table, row) => (table === "session_ledger" && !row ? [500, { message: "The cloud has a headache" }] : null);

  const { code, all } = await upload();

  expect(code).toBe(1);
  expect(all).toContain("Not pushed: ledger entries of garden.");
  expect(all).toContain("The cloud has a headache");
});

it("one refused history entry does not hold back the others", async () => {
  await saveHandoff("garden");
  for (const summary of ["one", "two", "three"]) await saveHistory("garden", summary);
  cloud.refuse = (table, row) => (table === "session_ledger" && row?.summary === "two" ? [400, { message: "Not this one" }] : null);

  const { code, all } = await upload();

  expect(cloud.history.map(r => r.summary).sort()).toEqual(["one", "three"]);
  expect(cloud.handoffs).toHaveLength(1);
  expect(code).toBe(1);
  expect(all).toContain("Not this one");
});

it.each([
  ["the cloud refuses the key", () => { cloud.refuse = () => [401, { message: "Invalid API key" }]; }, "Invalid API key"],
  ["nobody answers", async () => { await new Promise(done => { server.close(done); }); }, "ECONNREFUSED"],
])("says that nothing was sent when %s", async (_name, arrange, reason) => {
  await saveHandoff("garden");
  await arrange();

  const { code, all } = await upload();

  expect(code).toBe(1);
  expect(all).toContain(reason);
  expect(all).not.toMatch(/up-to-date|✅/i);
});

it.each([["a web page", "<html>Please sign in</html>"], ["nothing", ""]])("does not take %s for an answer of the cloud", async (_name, page) => {
  await saveHandoff("garden");
  cloud.refuse = () => [200, page];

  const { code, all } = await upload();

  expect(code).toBe(1);
  expect(all).toContain("SUPABASE_URL");
  expect(all).not.toMatch(/up-to-date|✅/i);
});

it("compares the handoffs of this user only, when two share the memory of a computer", async () => {
  const day = (user: string, project: string, date: string) => change("UPDATE session_handoffs SET updated_at = ? WHERE user_id = ? AND project = ?", `${date} 12:00:00`, user, project);
  for (const project of ["garden", "kitchen"]) for (const user_id of [PERSON, "neighbour"]) await saveHandoff(project, { user_id, last_summary: `${project} of ${user_id}` });
  await day(PERSON, "garden", "2026-03-20"); await day("neighbour", "garden", "2026-03-24");
  await day(PERSON, "kitchen", "2026-03-24"); await day("neighbour", "kitchen", "2026-03-20");
  cloud.handoffs = ["garden", "kitchen"].map(project => ({ project, user_id: PERSON, role: "global", version: 9, last_summary: `${project} in the cloud`, updated_at: "2026-03-22T12:00:00+00:00" }));

  expect((await upload()).code).toBe(0);

  expect(cloud.handoffs.map(r => [r.last_summary, r.updated_at.slice(0, 10)])).toEqual([["garden in the cloud", "2026-03-22"], ["kitchen of gardener", "2026-03-24"]]);
  const here = await storage.loadContext("garden", "standard", PERSON, "global") as Row;
  expect(here.last_summary).toBe("garden in the cloud");
});

it("leaves the extra data of a handoff in the cloud alone", async () => {
  await saveHandoff("garden");
  cloud.handoffs = [{ project: "garden", user_id: PERSON, role: "global", version: 1, metadata: { visual_memory: [{ id: "picture" }] }, updated_at: "2026-01-01T00:00:00+00:00" }];

  await upload();

  expect(cloud.handoffs[0]).toMatchObject({ last_summary: "Summary of garden", metadata: { visual_memory: [{ id: "picture" }] } });
});

it("sends a project with a double colon in its name", async () => {
  await saveHandoff("std::vector", { role: "dev" });
  await saveHistory("std::vector", "Planted the apple tree");

  const { code } = await upload();

  expect(code).toBe(0);
  expect(cloud.handoffs.map(r => [r.project, r.role])).toEqual([["std::vector", "dev"]]);
  expect(cloud.history.map(r => r.project)).toEqual(["std::vector"]);
});

it("an entry that is there already is no failure, a refused one about duplicates is", async () => {
  await saveHandoff("garden");
  await saveHistory("garden", "Removed the duplicate hedge");
  cloud.refuse = (table, row) => (table === "session_ledger" && row ? [409, { code: "23505", message: "duplicate key value violates unique constraint" }] : null);
  expect((await upload()).code).toBe(0);

  cloud.refuse = (table, row) => (table === "session_ledger" && row ? [400, { code: "23514", message: "violates check constraint", details: `Failing row contains (${row.summary})` }] : null);
  const { code, all } = await upload();
  expect(code).toBe(1);
  expect(all).toContain("violates check constraint");
});

it("tells programs the same: --json names the failures and ends with 1", async () => {
  await saveHandoff("garden");
  cloud.refuse = (_table, row) => (row ? [403, { message: "No right to write" }] : null);

  const { code, out } = await upload(["--json"]);

  expect(code).toBe(1);
  expect(JSON.parse(out)).toMatchObject({ handoffsPushed: 0, ledgerEntriesPushed: 0, projects: [], failed: [{ what: "handoff of garden", reason: expect.stringContaining("No right to write") }] });
});

// Node names the value in its message when a line break is in it, without the white space around it.
it.each([`${KEY}\nREST`, `${KEY}\nREST\n`, `\n${KEY}\r\nREST `])("never prints the key, not even when the key itself is what is wrong: %j", async key => {
  await saveHandoff("garden");

  const { code, all } = await upload([], { SUPABASE_KEY: key });

  expect(code).toBe(1);
  expect(all).toContain("invalid header value");
  expect(all).not.toContain(KEY);
  expect(all).not.toContain("REST");
});

it.each([
  ["without a saved handoff", async () => {}],
  ["whose handoff belongs to another user", async () => { await saveHandoff("garden", { user_id: "neighbour" }); }],
])("does not call a computer %s up-to-date", async (_name, arrange) => {
  await arrange();

  const { code, out } = await upload();

  expect(code).toBe(0);
  expect(out).not.toMatch(/up-to-date|✅/i);
  expect(cloud.handoffs).toEqual([]);
});
