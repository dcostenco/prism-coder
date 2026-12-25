/**
 * The copy between the memory on this computer and a person's own Supabase, in both directions.
 *
 * The upload (`prism sync push`) read the short form of a handoff and sent the summary, decisions,
 * key context and branch as empty. Both directions read the local time, which is UTC without a zone
 * mark, as the time of the zone the computer is in: west of UTC a newer cloud copy was ignored and
 * overwritten, east of UTC an older one replaced a newer local handoff.
 *
 * A copied handoff keeps the time of its original. With the time of the copying, a computer
 * that only looked would count as the newest and send the old text over the newer one.
 *
 * A real memory file; the cloud is one row in this test. Its table keeps the time a write names and
 * does not renew it by itself (supabase/migrations has no trigger for it).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ row: null as Record<string, any> | null, writes: 0 }));

vi.mock("../../src/utils/supabaseApi.js", () => ({
  supabaseGet: async (table: string) => (table === "session_handoffs" && cloud.row ? [cloud.row] : []),
  supabasePost: async (table: string, row: Record<string, any>) => {
    if (table !== "session_handoffs") return [];
    cloud.writes++;
    cloud.row = { updated_at: new Date().toISOString(), version: 1, ...cloud.row, ...row };
    return [cloud.row];
  },
}));

import { PRISM_USER_ID } from "../../src/config.js";
import { pushReconciliation, reconcileHandoffs } from "../../src/storage/reconcile.js";
import { SqliteStorage } from "../../src/storage/sqlite.js";

const project = "garden";
const TEXT = {
  last_summary: "Planted the apple tree", pending_todo: ["Buy a ladder"], active_decisions: ["No poison in the garden"],
  keywords: ["garden"], key_context: "Water every evening", active_branch: "spring",
};
const zone = process.env.TZ;
let folder: string;
let storage: SqliteStorage;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "prism-both-ways-"));
  storage = new SqliteStorage();
  await storage.initialize(true, join(folder, "memory.db"));
  cloud.row = null;
  cloud.writes = 0;
});

afterEach(async () => {
  if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  await storage.close();
  rmSync(folder, { recursive: true, force: true });
});

const saveHere = (summary = TEXT.last_summary, on = storage) => on.saveHandoff({ project, user_id: PRISM_USER_ID, role: "global", ...TEXT, last_summary: summary });
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const saveInCloud = (minutes: number) => {
  cloud.row = { project, user_id: PRISM_USER_ID, role: "global", ...TEXT, last_summary: "Saved in the cloud", version: 3, metadata: {}, updated_at: minutesFromNow(minutes) };
};
const start = (on = storage) => reconcileHandoffs(on, () => on.getHandoffTimestamps());
const upload = (on = storage) => pushReconciliation(on, () => on.getHandoffTimestamps());
const here = async (on = storage) => (await on.loadContext(project, "standard", PRISM_USER_ID, "global")) as Record<string, any>;
/** Moves the last save of a computer into the past. */
const savedMinutesAgo = (minutes: number, on = storage) => (on as any).db.execute({
  sql: "UPDATE session_handoffs SET updated_at = datetime('now', ?)", args: [`-${minutes} minutes`],
});

it("the upload sends every text and list of the handoff", async () => {
  await saveHere();

  expect((await upload()).handoffsPushed).toBe(1);

  expect(cloud.row).toMatchObject({ project, user_id: PRISM_USER_ID, role: "global", ...TEXT });
});

describe.each([["America/New_York", 5], ["UTC", 0], ["Europe/Berlin", -1]])("in the time zone %s", (name, hours) => {
  beforeEach(() => {
    process.env.TZ = name;
    // A zone the test process does not take over would make every case below pass for nothing.
    expect(new Date("2026-01-15T12:00:00Z").getTimezoneOffset()).toBe(hours * 60 || 0);
  });

  it("the start keeps a local handoff that is newer than the cloud copy", async () => {
    await saveHere();
    saveInCloud(-30);
    expect((await start()).synced).toBe(0);
    expect((await here()).last_summary).toBe(TEXT.last_summary);
  });

  it("the start takes over a cloud copy that is newer", async () => {
    await saveHere();
    saveInCloud(30);
    expect((await start()).synced).toBe(1);
    expect((await here()).last_summary).toBe("Saved in the cloud");
  });

  it("the upload leaves a newer cloud copy alone", async () => {
    await saveHere();
    saveInCloud(30);
    expect((await upload()).handoffsPushed).toBe(0);
    expect(cloud.row?.last_summary).toBe("Saved in the cloud");
  });

  it("the upload replaces an older cloud copy, with its time", async () => {
    await saveHere();
    saveInCloud(-30);
    expect((await upload()).handoffsPushed).toBe(1);
    expect(cloud.row?.last_summary).toBe(TEXT.last_summary);
    expect(Math.abs(Date.parse(cloud.row?.updated_at) - Date.now())).toBeLessThan(60_000);
  });

  it("an uploaded handoff is neither sent again nor copied back", async () => {
    await saveHere();
    saveInCloud(-30);
    await upload();
    const { version } = await here();

    expect((await upload()).handoffsPushed).toBe(0);
    expect((await start()).synced).toBe(0);
    expect(cloud.writes).toBe(1);
    expect((await here()).version).toBe(version);
  });

  it("a copy taken over once is neither taken again nor sent back", async () => {
    await saveHere();
    saveInCloud(30);
    cloud.row!.updated_at = cloud.row!.updated_at.replace("Z", "987+00:00"); // Postgres: microseconds
    await start();
    const { version } = await here();

    expect((await start()).synced).toBe(0);
    expect((await upload()).handoffsPushed).toBe(0);
    expect((await here()).version).toBe(version);
  });

  it("a second computer that only looked never puts an older text over a newer one", async () => {
    const second = new SqliteStorage();
    await second.initialize(true, join(folder, "second.db"));
    try {
      await saveHere("First text");
      await savedMinutesAgo(20);
      await upload();
      await saveHere("Second text");
      await savedMinutesAgo(10);

      await start(second); // takes "First text" now, later than the second text was saved
      await upload(second);
      expect((await start()).synced).toBe(0);
      expect((await here()).last_summary).toBe("Second text");

      await upload();
      await start(second);
      expect((await here(second)).last_summary).toBe("Second text");
    } finally {
      await second.close();
    }
  });

  it("a handoff emptied in the cloud by an upload of a released version keeps its texts and open tasks here", async () => {
    await saveHere();
    saveInCloud(30);
    Object.assign(cloud.row!, { last_summary: null, active_decisions: [], key_context: null, active_branch: null, metadata: [] });
    await start();
    expect(await here()).toMatchObject({ last_summary: TEXT.last_summary, pending_todo: TEXT.pending_todo, key_context: TEXT.key_context, active_branch: TEXT.active_branch });
  });

  it("a newer copy from the shipped table, which has no key context and branch, leaves both here", async () => {
    await saveHere();
    saveInCloud(30);
    delete cloud.row!.key_context;
    delete cloud.row!.active_branch;
    await start();
    expect(await here()).toMatchObject({ last_summary: "Saved in the cloud", key_context: TEXT.key_context, active_branch: TEXT.active_branch });
  });
});
