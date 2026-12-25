/**
 * What a handoff save leaves out stays as it is; an empty list clears the open tasks.
 *
 * With the memory on this computer, a save that named only its summary emptied the open
 * tasks, the decisions, the branch and the key context. With any memory, a save that met
 * the save of another session did the same to the open tasks: the merge took everything
 * the save did not mention for removed.
 *
 * Real save, load, checkout and image handlers and a real memory file. Replaced: the text
 * model, the network, the background work after a save, the picture description, and the
 * gate that asks for a load first.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ storage: null as any }));

vi.mock("../../src/storage/index.js", () => ({ getStorage: async () => holder.storage, activeStorageBackend: "local" }));
vi.mock("../../src/server.js", () => ({ notifyResourceUpdate: vi.fn() }));
vi.mock("../../src/utils/llm/factory.js", () => {
  const provider = () => ({ generateText: async () => "Briefing", generateEmbedding: async () => new Array(768).fill(0.01) });
  return { getLLMProvider: provider, getEmbeddingProvider: provider };
});
vi.mock("../../src/sync/factory.js", () => ({ getSyncBus: async () => ({ broadcastUpdate: async () => {} }) }));
vi.mock("../../src/utils/factMerger.js", () => ({ consolidateFacts: async (_old: string, now: string) => now }));
vi.mock("../../src/utils/imageCaptioner.js", () => ({ fireCaptionAsync: () => {} }));
vi.mock("../../src/session/sessionContext.js", async (original) => ({
  ...(await original<typeof import("../../src/session/sessionContext.js")>()),
  requireContextLoadedForProject: async () => null,
}));

import { PRISM_USER_ID } from "../../src/config.js";
import { SqliteStorage } from "../../src/storage/sqlite.js";
import { memoryCheckoutHandler, sessionSaveHandoffHandler, sessionSaveImageHandler } from "../../src/tools/ledgerHandlers.js";

const project = "garden";
const FULL = {
  last_summary: "Planted the apple tree",
  pending_todo: ["Buy a ladder"],
  active_decisions: ["No poison in the garden"],
  key_context: "Water every evening",
  active_branch: "spring",
};
let folder: string;
let storage: SqliteStorage;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "prism-left-out-"));
  storage = new SqliteStorage();
  await storage.initialize(true, join(folder, "memory.db"));
  holder.storage = storage;
  vi.stubGlobal("fetch", async () => { throw new TypeError("no network in this test"); });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await storage.close();
  rmSync(folder, { recursive: true, force: true });
});

/** Writes a complete handoff with its history entry; the tool itself has no field for decisions. */
async function store(fields: Partial<typeof FULL>, expected?: number): Promise<number> {
  const entry = { project, user_id: PRISM_USER_ID, role: "global", keywords: ["garden"], ...fields };
  const { version } = await storage.saveHandoff(entry, expected ?? null);
  await storage.saveHistorySnapshot({ ...entry, version });
  return version!;
}

async function save(fields: Record<string, unknown>) {
  const reply = await sessionSaveHandoffHandler({ project, ...fields });
  const text = reply.content[0]?.text ?? "";
  expect(reply.isError, text).not.toBe(true);
  return text;
}

async function stored(): Promise<Record<string, any>> {
  const context = await storage.loadContext(project, "standard", PRISM_USER_ID, "global") as Record<string, any>;
  const { last_summary, pending_todo, active_decisions, key_context, active_branch, version } = context;
  return { last_summary, pending_todo, active_decisions, key_context, active_branch, version };
}

describe("a save nobody else got in the way of", () => {
  it.each([["with the version of its load", true], ["without a version", false]])("keeps what it leaves out, %s", async (_name, named) => {
    const version = await store(FULL);

    await save({ last_summary: "Sowed the lawn", ...(named ? { expected_version: version } : {}) });

    expect(await stored()).toEqual({ ...FULL, last_summary: "Sowed the lawn", version: version + 1 });
  });

  it("keeps the summary when it names only the open tasks", async () => {
    const version = await store(FULL);

    await save({ open_todos: ["Order compost"], expected_version: version });

    expect(await stored()).toEqual({ ...FULL, pending_todo: ["Order compost"], version: version + 1 });
    expect((await storage.loadContext(project, "quick", PRISM_USER_ID, "global"))?.keywords).toEqual(["garden"]);
  });

  it("clears the open tasks with an empty list, and nothing else", async () => {
    const version = await store(FULL);

    await save({ last_summary: "All done", open_todos: [], expected_version: version });

    expect(await stored()).toEqual({ ...FULL, last_summary: "All done", pending_todo: [], version: version + 1 });
  });

  it("counts an empty summary or key context as left out: some programs fill in every field", async () => {
    const version = await store(FULL);

    await save({ last_summary: "", key_context: "", open_todos: ["Order compost"], expected_version: version });

    expect(await stored()).toEqual({ ...FULL, pending_todo: ["Order compost"], version: version + 1 });
  });
});

describe("a save after another session has saved", () => {
  it("keeps what it leaves out, and what the other session added or changed", async () => {
    const mine = await store(FULL);
    await store({ ...FULL, last_summary: "Built a fence", pending_todo: ["Buy a ladder", "Paint the fence"], active_decisions: ["No poison in the garden", "Fence stays green"], key_context: "Water twice a day", active_branch: "summer" }, mine);

    const reply = await save({ last_summary: "Sowed the lawn", expected_version: mine });

    expect(reply).toContain("Auto-merged");
    expect(await stored()).toEqual({
      last_summary: "Sowed the lawn",
      pending_todo: ["Buy a ladder", "Paint the fence"],
      active_decisions: ["No poison in the garden", "Fence stays green"],
      key_context: "Water twice a day",
      active_branch: "summer",
      version: mine + 2,
    });
  });

  it("keeps the summary and the keywords of the other session when it names only the open tasks", async () => {
    const mine = await store(FULL);
    await store({ ...FULL, last_summary: "Built a fence" }, mine);

    await save({ open_todos: ["Buy a ladder", "Order compost"], expected_version: mine });

    expect(await stored()).toMatchObject({ last_summary: "Built a fence", pending_todo: ["Buy a ladder", "Order compost"] });
    expect((await storage.loadContext(project, "quick", PRISM_USER_ID, "global"))?.keywords).toEqual(["garden"]);
  });

  it("removes what it finished and keeps what the other session added", async () => {
    const mine = await store(FULL);
    await store({ ...FULL, pending_todo: ["Buy a ladder", "Paint the fence"] }, mine);

    await save({ last_summary: "Bought the ladder", open_todos: [], expected_version: mine });

    expect(await stored()).toEqual({ ...FULL, last_summary: "Bought the ladder", pending_todo: ["Paint the fence"], version: mine + 2 });
  });

  it("keeps a task finished by the other session finished", async () => {
    const mine = await store(FULL);
    await store({ ...FULL, pending_todo: [] }, mine);

    await save({ last_summary: "Sowed the lawn", expected_version: mine });

    expect((await stored()).pending_todo).toEqual([]);
  });
});

describe("the history", () => {
  it("holds what is stored, not only what the save named", async () => {
    const version = await store(FULL);

    await save({ last_summary: "Sowed the lawn", expected_version: version });

    const [entry] = await storage.getHistory(project, PRISM_USER_ID, 1);
    expect(entry).toMatchObject({ version: version + 1, branch: "spring", snapshot: { ...FULL, last_summary: "Sowed the lawn" } });
  });

  it("never gets an empty branch name, also not from later saves that leave the branch out", async () => {
    const written = vi.spyOn(storage, "saveHistorySnapshot");
    const cleared = await store({ ...FULL, active_branch: "" });
    await store({ ...FULL, active_branch: "", last_summary: "Built a fence" }, cleared);
    written.mockClear();

    await save({ last_summary: "Sowed the lawn", active_branch: "" });
    await save({ last_summary: "Pruned the roses", expected_version: cleared });

    // The Synalux server refuses an empty name, and the version is then missing in its history.
    expect(written.mock.calls.map(([, branch]) => branch)).toEqual(["main", "main"]);
    expect((await storage.getHistory(project, PRISM_USER_ID, 2)).map((entry) => entry.branch)).toEqual(["main", "main"]);
  });

  it("brings back a state exactly, with the fields that were empty in it", async () => {
    const bare = await store({ last_summary: "Bought the garden" });
    await store(FULL, bare);

    const reply = await memoryCheckoutHandler({ project, target_version: bare });

    expect(reply.isError).not.toBe(true);
    expect(await stored()).toEqual({
      last_summary: `[REVERTED TO v${bare}] Bought the garden`, pending_todo: [], active_decisions: [], key_context: null, active_branch: null, version: bare + 2,
    });
  });

  it("stores an empty list where an earlier state has none", async () => {
    const version = await store(FULL);

    await storage.saveHandoff({ project, user_id: PRISM_USER_ID, role: "global", last_summary: "Bought the garden" }, version, { restoreContextFields: true });

    const { rows } = await (storage as any).db.execute({ sql: "SELECT pending_todo, active_decisions, keywords FROM session_handoffs WHERE project = ?", args: [project] });
    expect({ ...rows[0] }).toEqual({ pending_todo: "[]", active_decisions: "[]", keywords: "[]" });
  });
});

it("saving an image changes no text of the handoff", async () => {
  const version = await store(FULL);
  const picture = join(folder, "tree.png");
  writeFileSync(picture, Buffer.from("iVBORw0KGgo=", "base64"));

  const reply = await sessionSaveImageHandler({ project, file_path: picture, description: "The apple tree" });

  expect(reply.isError, reply.content[0]?.text).not.toBe(true);
  expect(await stored()).toEqual({ ...FULL, version: version + 1 });
});
