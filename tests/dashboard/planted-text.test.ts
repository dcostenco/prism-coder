import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { renderDashboardHTML } from "../../src/dashboard/ui.js";

const pages: JSDOM[] = [];

afterEach(async () => {
  // The page goes on reading after loadProject() returns; let those reads end while the window still exists.
  await new Promise(resolve => setTimeout(resolve, 50));
  pages.splice(0).forEach(page => page.window.close());
});

type PageFunctions = Record<"loadPipelines" | "loadProject" | "loadTeam", () => Promise<void>>;

async function openPage(answers: Record<string, unknown>) {
  const page = new JSDOM(renderDashboardHTML("test"), {
    runScripts: "outside-only",
    url: "http://127.0.0.1:34119/",
    virtualConsole: new VirtualConsole(),
  });
  pages.push(page);
  page.window.vis = { Network: class { on() {} } } as never;
  const defaults: Record<string, unknown> = {
    "/api/projects": { projects: ["prism-coder"] },
    "/api/graph": { nodes: [], edges: [] },
    "/api/account": { signed_in: false, configured: false, plan: "free" },
  };
  page.window.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input), page.window.location.href).pathname;
    return new Response(JSON.stringify(answers[path] ?? defaults[path] ?? {}), { status: 200 });
  }) as typeof page.window.fetch;

  for (const script of page.window.document.querySelectorAll("script:not([src])")) {
    page.window.eval(script.textContent || "");
  }
  await vi.waitFor(() => expect(page.window.document.querySelector('#projectSelect option[value="prism-coder"]')).not.toBeNull());
  (page.window.document.getElementById("projectSelect") as HTMLSelectElement).value = "prism-coder";
  return { doc: page.window.document, run: page.window as unknown as PageFunctions };
}

// The leading quote and bracket would end an attribute value, so one marker covers text and attributes.
const planted = (field: string) => `"><b data-planted="${field}">x</b>`;
const plantedRow = (...fields: string[]) => Object.fromEntries(fields.map(field => [field, planted(field)]));
const liveFields = (doc: Document) => [...doc.querySelectorAll("[data-planted]")].map(element => element.getAttribute("data-planted"));

describe("dashboard stored texts", () => {
  it("shows every text field of a job row as text", async () => {
    const row = {
      ...plantedRow("id", "project", "user_id", "status", "current_step", "iteration", "eval_revisions", "started_at",
        "created_at", "updated_at", "last_heartbeat", "spec", "error", "notes", "contract_payload"),
      parsedSpec: plantedRow("objective", "maxIterations", "workingDirectory", "testCommand"),
    };
    // The abort button and the last-failure line only exist for an active job.
    const { doc, run } = await openPage({ "/api/pipelines": { pipelines: [row, { ...row, status: "RUNNING" }] } });
    await run.loadPipelines();

    expect(liveFields(doc)).toEqual([]);
    const list = doc.getElementById("factoryList")!;
    // The id is shown cut to eight characters, too short for the marker, so look for any element it could open.
    expect(list.querySelectorAll("b")).toHaveLength(0);
    for (const field of ["status", "project", "objective", "iteration", "maxIterations", "current_step", "error"]) {
      expect(list.textContent).toContain(planted(field));
    }
    expect(list.querySelector("button[data-id]")?.getAttribute("data-id")).toBe(planted("id"));
  });

  it("shows every text field of a saved image as text", async () => {
    const image = plantedRow("id", "description", "filename", "original_path", "timestamp", "git_branch");
    const { doc, run } = await openPage({
      "/api/project": { context: { project: "prism-coder", metadata: { visual_memory: [image] } }, ledger: [], history: [] },
    });
    await run.loadProject();

    expect(liveFields(doc)).toEqual([]);
    const list = doc.getElementById("visualList")!;
    for (const field of ["id", "description", "timestamp"]) {
      expect(list.textContent).toContain(planted(field));
    }
  });

  it("shows every text field of a team member row as text", async () => {
    const member = plantedRow("id", "project", "user_id", "role", "agent_name", "status", "current_task",
      "last_heartbeat", "created_at", "task_start_time", "task_hash", "loop_count");
    const { doc, run } = await openPage({ "/api/team": { team: [member] } });
    await run.loadTeam();

    expect(liveFields(doc)).toEqual([]);
    const list = doc.getElementById("teamList")!;
    for (const field of ["role", "current_task"]) {
      expect(list.textContent).toContain(planted(field));
    }
    expect(list.querySelector(".team-status")?.getAttribute("title")).toBe(planted("status"));
  });

  it("shows a zero iteration and marks a missing limit", async () => {
    const job = { project: "prism-coder", status: "COMPLETED", current_step: "FINALIZE", updated_at: "2026-12-22T10:00:00.000Z" };
    const { doc, run } = await openPage({
      "/api/pipelines": { pipelines: [
        { ...job, id: "job-first", iteration: 0, parsedSpec: { maxIterations: 3 } },
        { ...job, id: "job-second", iteration: 1, parsedSpec: {} },
      ] },
    });
    await run.loadPipelines();

    const counters = [...doc.querySelectorAll("#factoryList span")]
      .map(span => span.textContent)
      .filter(text => text?.startsWith("🔄"));
    expect(counters).toEqual(["🔄 0 / 3", "🔄 1 / ?"]);
  });

  it("shows only the day of a saved image", async () => {
    const { doc, run } = await openPage({
      "/api/project": {
        context: { project: "prism-coder", metadata: { visual_memory: [{ id: "image-1", description: "Diagram", timestamp: "2026-12-22T10:00:00.000Z" }] } },
        ledger: [],
        history: [],
      },
    });
    await run.loadProject();

    expect(doc.querySelector("#visualList .visual-date")?.textContent).toBe("2026-12-22");
  });

  it("titles an empty or missing team status as active", async () => {
    const { doc, run } = await openPage({ "/api/team": { team: [{ role: "dev", status: "" }, { role: "qa" }] } });
    await run.loadTeam();

    expect([...doc.querySelectorAll("#teamList .team-status")].map(status => status.getAttribute("title"))).toEqual(["active", "active"]);
  });
});
