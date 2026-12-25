/**
 * Loading a project may keep a morning briefing. That must not change the handoff.
 *
 * The briefing used to be stored with a full handoff save. That raised the version
 * after the reply had already named the old one, so the save the reply asks for
 * ("Pass expected_version: 2") was refused, again after every reload. It also wrote
 * back only what the load had read: a quick load reads no summary, decisions, key
 * context or branch, so it emptied them; and a load for one role wrote into the
 * handoff of the global role.
 *
 * Real load and save handlers and a real memory file. Replaced: the text model, the
 * network, the background work after a save, and the gate that asks for a load first.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ storage: null as any, briefings: 0, whileWriting: null as null | (() => Promise<unknown>) }));

vi.mock("../../src/storage/index.js", () => ({ getStorage: async () => holder.storage, activeStorageBackend: "local" }));
vi.mock("../../src/server.js", () => ({ notifyResourceUpdate: vi.fn() }));
vi.mock("../../src/utils/llm/factory.js", () => {
  const provider = () => ({
    generateText: async () => {
      await holder.whileWriting?.();
      return `Briefing ${++holder.briefings}`;
    },
    generateEmbedding: async () => new Array(768).fill(0.01),
  });
  return { getLLMProvider: provider, getEmbeddingProvider: provider };
});
vi.mock("../../src/sync/factory.js", () => ({ getSyncBus: async () => ({ broadcastUpdate: async () => {} }) }));
vi.mock("../../src/utils/factMerger.js", () => ({ consolidateFacts: async (_old: string, now: string) => now }));
vi.mock("../../src/session/sessionContext.js", async (original) => ({
  ...(await original<typeof import("../../src/session/sessionContext.js")>()),
  requireContextLoadedForProject: async () => null,
}));

import { PRISM_USER_ID } from "../../src/config.js";
import { SqliteStorage } from "../../src/storage/sqlite.js";
import { sessionLoadContextHandler, sessionSaveHandoffHandler } from "../../src/tools/ledgerHandlers.js";

const project = "garden";
let folder: string;
let storage: SqliteStorage;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "prism-briefing-"));
  storage = new SqliteStorage();
  await storage.initialize(true, join(folder, "memory.db"));
  holder.storage = storage;
  holder.briefings = 0;
  holder.whileWriting = null;
  // A load asks the portal which skills belong to the project. No test may do that.
  vi.stubGlobal("fetch", async () => { throw new TypeError("no network in this test"); });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await storage.close();
  rmSync(folder, { recursive: true, force: true });
});

/** The background write of the briefing has ended when the row stops changing. */
async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

async function load(options: { level?: "quick" | "standard" | "deep"; role?: string } = {}) {
  const reply = await sessionLoadContextHandler({
    project, level: options.level ?? "standard", ...(options.role ? { role: options.role } : {}),
    toolAction: "Load", toolSummary: "garden",
  });
  await settled();
  const text = reply.content[0]?.text ?? "";
  return { text, version: Number(/Pass expected_version: (\d+)/.exec(text)?.[1]) };
}

async function save(summary: string, expected_version?: number, role?: string) {
  const reply = await sessionSaveHandoffHandler({
    project, last_summary: summary, key_context: `context of ${summary}`, active_branch: "main",
    open_todos: [`todo of ${summary}`],
    ...(expected_version ? { expected_version } : {}), ...(role ? { role } : {}),
  });
  await settled();
  return { text: reply.content[0]?.text ?? "", isError: reply.isError === true };
}

/** The stored handoff as it stands in the memory file. */
async function row(role = "global"): Promise<Record<string, any> | null> {
  const result = await (storage as any).db.execute({
    sql: "SELECT * FROM session_handoffs WHERE project = ? AND user_id = ? AND role = ?",
    args: [project, PRISM_USER_ID, role],
  });
  const stored = result.rows[0];
  return stored ? { ...stored, metadata: JSON.parse(stored.metadata) } : null;
}

describe("a load leaves the handoff as it was", () => {
  it("accepts the save with the version the load has just named, after a session that only loaded", async () => {
    await save("state 1");
    await load();
    const named = (await load()).version;

    const saved = await save("state 2", named);

    expect(saved.isError).toBe(false);
    expect(saved.text).not.toContain("expected handoff version is unavailable");
    expect(saved.text).not.toContain("Auto-merged");
    expect(await row()).toMatchObject({ last_summary: "state 2", version: named + 1 });
  });

  it("accepts the save with the version named by the very load that made the briefing", async () => {
    await save("state 1");
    const { text, version } = await load();
    expect(text).toContain("Briefing 1");

    const saved = await save("state 2", version);

    expect(saved.isError).toBe(false);
    expect(saved.text).not.toContain("Auto-merged");
    expect((await row())?.version).toBe(version + 1);
  });

  it.each(["quick", "standard", "deep"] as const)("changes nothing but the briefing at the depth %s", async (level) => {
    await save("state 1");
    // The column holds whole seconds, so a new time would otherwise look like the old one.
    await (storage as any).db.execute({ sql: "UPDATE session_handoffs SET updated_at = '2026-01-01 00:00:00' WHERE project = ?", args: [project] });
    const before = await row();

    await load({ level });

    const after = await row();
    for (const field of ["last_summary", "key_context", "active_branch", "active_decisions", "pending_todo", "keywords", "version", "updated_at"]) {
      expect(after?.[field], field).toEqual(before?.[field]);
    }
    const { morning_briefing, briefing_generated_at, ...rest } = after?.metadata;
    expect(morning_briefing).toBe("Briefing 1");
    expect(briefing_generated_at).toBeGreaterThan(Date.now() - 60_000);
    expect(rest).toEqual(before?.metadata);
  });

  it("does not touch the handoff of another role", async () => {
    await save("global state");
    await save("dev state", undefined, "dev");

    await load({ role: "dev" });

    expect(await row("global")).toMatchObject({ last_summary: "global state", version: 1 });
    expect((await row("global"))?.metadata.morning_briefing).toBeUndefined();
    expect(await row("dev")).toMatchObject({ last_summary: "dev state", version: 1 });
    expect((await row("dev"))?.metadata.morning_briefing).toBe("Briefing 1");
  });

  it("does not create a handoff for the global role", async () => {
    await save("dev state", undefined, "dev");
    await load({ role: "dev" });
    expect(await row("global")).toBeNull();
  });
});

describe("the briefing itself", () => {
  it("is shown and kept with the handoff it describes", async () => {
    await save("state 1");
    expect((await load()).text).toContain("Briefing 1");
    expect((await row())?.metadata.morning_briefing).toBe("Briefing 1");
  });

  it.each([null, "[]", "not json"])("is kept when the stored metadata is %s", async (stored) => {
    await save("state 1");
    await (storage as any).db.execute({ sql: "UPDATE session_handoffs SET metadata = ? WHERE project = ?", args: [stored, project] });

    await load();

    expect((await row())?.metadata.morning_briefing).toBe("Briefing 1");
  });

  it("is not attached to a handoff that was saved while it was being written", async () => {
    await save("state 1");
    holder.whileWriting = async () => { holder.whileWriting = null; await save("state 2"); };

    await load();

    expect(await row()).toMatchObject({ last_summary: "state 2", version: 2 });
    expect((await row())?.metadata.morning_briefing).toBeUndefined();
  });

  it("is shown but nothing is written when the memory store cannot keep it", async () => {
    await save("state 1");
    const saveHandoff = vi.fn(storage.saveHandoff.bind(storage));
    holder.storage = new Proxy(storage, {
      get(target, key) {
        if (key === "mergeHandoffMetadata") return undefined;
        if (key === "saveHandoff") return saveHandoff;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    expect((await load()).text).toContain("Briefing 1");
    expect(saveHandoff).not.toHaveBeenCalled();
    expect((await row())?.version).toBe(1);
  });
});
