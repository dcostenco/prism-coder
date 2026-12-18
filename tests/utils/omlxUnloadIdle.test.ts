/**
 * The idle-only unload of one model after a request: what it asks the server, what it refuses to ask, and
 * how every answer is reported. A scripted server; synthetic model IDs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { OMLX_BUSY_RETRY_POLL_MS, OMLX_BUSY_RETRY_WINDOW_MS } from "../../src/utils/localCodingTuning.js";
import { OMLX_UNLOAD_MODEL_WINDOW_MS, OMLX_UNLOAD_WINDOW_MS, createOmlxRuntime, createOmlxTarget, unloadAfterUse, unloadIdleOmlxModel, withInferenceResourceLease } from "../../src/utils/omlxProvider.js";

const KEY = "synthetic-unload-idle-key";
const MODEL = "synthetic-unload-target";
const TARGET = createOmlxTarget("http://127.0.0.1:8000/v1", MODEL, 8192, KEY);
const row = (id: string, overrides = {}) => ({ id, loaded: true, is_loading: false, pinned: false, resident_estimated_size: 1, last_access: 0, ...overrides });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function server(unload: () => Response | Promise<Response>, rows: unknown[] = [row(MODEL)]) {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        calls.push((init?.method ?? "GET") + ":" + path);
        if (path.endsWith("/models/status")) return json({ models: rows });
        return unload();
    }) as unknown as typeof fetch;
    const run = (deadline?: number) => withInferenceResourceLease(true, () => unloadIdleOmlxModel(TARGET, fetchImpl, deadline));
    return { run, calls, fetchImpl };
}

describe("unloadIdleOmlxModel", () => {
    it("posts to the idle-unload route for exactly that model, and only after reading the pool", async () => {
        const f = server(() => json({ status: "ok", model_id: MODEL }));
        await expect(f.run()).resolves.toEqual({ unloaded: true });
        expect(f.calls).toEqual(["GET:/v1/models/status", `POST:/v1/models/${MODEL}/unload-idle`]);
    });
    it("never uses the manual unload route", async () => {
        const f = server(() => json({ status: "ok", model_id: MODEL }));
        await f.run();
        expect(f.calls.some(call => /\/unload$/.test(call))).toBe(false);
    });
    it("a pinned model is left alone and the unload route is never called", async () => {
        const f = server(() => json({ status: "ok", model_id: MODEL }), [row(MODEL, { pinned: true })]);
        await expect(f.run()).resolves.toEqual({ unloaded: false, reason: "pinned" });
        expect(f.calls).toEqual(["GET:/v1/models/status"]);
    });
    it.each([
        ["still loading", [row(MODEL, { is_loading: true })], "loading"],
        ["not resident", [row(MODEL, { loaded: false })], "not_resident"],
        ["an alias (not listed under the pool's own ID)", [row("synthetic-other")], "unlisted_alias"],
    ])("a model that is %s is not unloaded", async (_name, rows, reason) => {
        const f = server(() => json({ status: "ok", model_id: MODEL }), rows);
        await expect(f.run()).resolves.toEqual({ unloaded: false, reason });
        expect(f.calls).toEqual(["GET:/v1/models/status"]);
    });
    it("a busy answer that never clears leaves the model loaded, reported busy", async () => {
        vi.useFakeTimers();
        const f = server(() => new Response("busy", { status: 409 }));
        const run = f.run();
        await vi.advanceTimersByTimeAsync(OMLX_UNLOAD_WINDOW_MS);
        await expect(run).resolves.toEqual({ unloaded: false, reason: "busy" });
    });
    it.each([[404, "Not Found"], [405, "Method Not Allowed"]])("%s from the route means the route is missing", async (status, detail) => {
        const f = server(() => json({ detail }, status));
        await expect(f.run()).resolves.toEqual({ unloaded: false, reason: "route_missing" });
    });
    it("an unrelated 404 or a server error is a failure, not a missing route", async () => {
        await expect(server(() => json({ detail: "model unknown" }, 404)).run()).resolves.toEqual({ unloaded: false, reason: "failed" });
        await expect(server(() => json({ detail: "boom" }, 500)).run()).resolves.toEqual({ unloaded: false, reason: "failed" });
    });
    it.each([401, 403])("a %s is a failure, never a missing route", async status => {
        await expect(server(() => json({ detail: "Not Found" }, status)).run()).resolves.toEqual({ unloaded: false, reason: "failed" });
    });
    it("an acknowledgement for another model or without ok is not an unload", async () => {
        await expect(server(() => json({ status: "ok", model_id: "synthetic-other" })).run()).resolves.toEqual({ unloaded: false, reason: "unconfirmed" });
        await expect(server(() => json({ status: "error", model_id: MODEL })).run()).resolves.toEqual({ unloaded: false, reason: "unconfirmed" });
    });
    it("a route that never answers times out within its own window, and the window is bounded", async () => {
        vi.useFakeTimers();
        const f = server(() => new Promise<Response>(() => {}));
        const run = f.run();
        await vi.advanceTimersByTimeAsync(OMLX_UNLOAD_WINDOW_MS + 100);
        await expect(run).resolves.toEqual({ unloaded: false, reason: "timeout" });
        expect(OMLX_UNLOAD_WINDOW_MS).toBeLessThanOrEqual(10_000);
    });
    it("a window already spent asks nothing", async () => {
        const f = server(() => json({ status: "ok", model_id: MODEL }));
        await expect(f.run(Date.now() - 1)).resolves.toEqual({ unloaded: false, reason: "timeout" });
        expect(f.calls).toEqual([]);
    });
    it("needs the exclusive device lease, and reports instead of throwing without it", async () => {
        const f = server(() => json({ status: "ok", model_id: MODEL }));
        await expect(unloadIdleOmlxModel(TARGET, f.fetchImpl)).resolves.toEqual({ unloaded: false, reason: "lease_required" });
        expect(f.calls).toEqual([]);
    });
    it("a target that cannot carry the credential is not unloaded", async () => {
        const bare = { url: TARGET.url, model: MODEL, contextTokens: 8192 };
        const f = server(() => json({ status: "ok", model_id: MODEL }));
        await expect(withInferenceResourceLease(true, () => unloadIdleOmlxModel(bare, f.fetchImpl))).resolves.toEqual({ unloaded: false, reason: "auth_unavailable" });
    });
});

describe("unloadAfterUse", () => {
    const targets = ["synthetic-a", "synthetic-b", "synthetic-a"].map(model => createOmlxTarget("http://127.0.0.1:8000/v1", model, 8192, KEY));
    it("asks once per distinct model, in order, skips kept models and reports each", async () => {
        const unloadIdle = vi.fn(async () => ({ unloaded: true }));
        const reports = await unloadAfterUse({ unloadIdle }, targets, model => model === "synthetic-b");
        expect(reports).toEqual([{ model: "synthetic-a", unloaded: true }, { model: "synthetic-b", unloaded: false, reason: "kept" }]);
        expect(unloadIdle).toHaveBeenCalledTimes(1);
    });
    it("a runtime that cannot unload reports nothing, and one that throws reports failed", async () => {
        expect(await unloadAfterUse({}, targets, () => false)).toEqual([]);
        const throwing = { unloadIdle: vi.fn(async () => { throw new Error("boom"); }) };
        expect(await unloadAfterUse(throwing, targets.slice(0, 1), () => false)).toEqual([{ model: "synthetic-a", unloaded: false, reason: "failed" }]);
    });
    it("gives each model a budget of its own inside one overall cap, so a slow first unload cannot starve the next", async () => {
        vi.useFakeTimers();
        const deadlines: number[] = [];
        const unloadIdle = vi.fn(async (target: { model: string }, deadline: number) => {
            deadlines.push(deadline - Date.now());
            if (target.model === "synthetic-a") { await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()))); return { unloaded: false, reason: "timeout" }; }
            return { unloaded: true };
        });
        const run = unloadAfterUse({ unloadIdle }, targets, () => false);
        await vi.advanceTimersByTimeAsync(OMLX_UNLOAD_MODEL_WINDOW_MS + 10);
        expect(await run).toEqual([{ model: "synthetic-a", unloaded: false, reason: "timeout" }, { model: "synthetic-b", unloaded: true }]);
        expect(deadlines[0]).toBeLessThanOrEqual(OMLX_UNLOAD_MODEL_WINDOW_MS);
        expect(OMLX_UNLOAD_MODEL_WINDOW_MS).toBeLessThan(OMLX_UNLOAD_WINDOW_MS);
        expect(deadlines[1]).toBeGreaterThan(0);
    });
    it("never runs past the overall cap", async () => {
        vi.useFakeTimers();
        const unloadIdle = vi.fn(async (_t: unknown, deadline: number) => { await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()))); return { unloaded: false, reason: "timeout" }; });
        const many = ["a", "b", "c", "d"].map(model => createOmlxTarget("http://127.0.0.1:8000/v1", "synthetic-" + model, 8192, KEY));
        const started = Date.now();
        const run = unloadAfterUse({ unloadIdle }, many, () => false);
        await vi.advanceTimersByTimeAsync(OMLX_UNLOAD_WINDOW_MS + 100);
        await run;
        expect(Date.now() - started).toBeLessThanOrEqual(OMLX_UNLOAD_WINDOW_MS + 100);
    });
    it("a keep-loaded record that could not be read keeps nothing, and every report says so", async () => {
        const unloadIdle = vi.fn(async () => ({ unloaded: true }));
        const reports = await unloadAfterUse({ unloadIdle }, targets.slice(0, 2), () => true, { settingUnreadable: true });
        expect(reports).toEqual([{ model: "synthetic-a", unloaded: true, setting: "unreadable" }, { model: "synthetic-b", unloaded: true, setting: "unreadable" }]);
    });
    it("the real runtime carries the capability", () => {
        const runtime = createOmlxRuntime({ listLoaded: async () => new Set(), unload: async () => {}, generate: async () => ({ ok: true, text: "x" }) }, "http://127.0.0.1:11434");
        expect(typeof runtime.unloadIdle).toBe("function");
    });
});

describe("the busy retry", () => {
    const posts = (f: ReturnType<typeof server>) => f.calls.filter(call => call.startsWith("POST:")).length;
    it("shares its spacing and limit with reclaim, inside the unload window", () => {
        expect(OMLX_BUSY_RETRY_WINDOW_MS).toBe(1500);
        expect(OMLX_BUSY_RETRY_POLL_MS).toBe(100);
        expect(OMLX_BUSY_RETRY_WINDOW_MS).toBeLessThan(OMLX_UNLOAD_WINDOW_MS);
    });
    it("busy, then 200: the model is unloaded, after exactly two calls to the route", async () => {
        vi.useFakeTimers();
        let busy = true;
        const f = server(() => { if (busy) { busy = false; return new Response("busy", { status: 409 }); } return json({ status: "ok", model_id: MODEL }); });
        const run = f.run();
        await vi.advanceTimersByTimeAsync(OMLX_BUSY_RETRY_POLL_MS * 3);
        await expect(run).resolves.toEqual({ unloaded: true });
        expect(posts(f)).toBe(2);
        expect(f.calls.filter(call => call.endsWith("/models/status"))).toHaveLength(1);
    });
    it("busy for the whole retry window: reported busy, with a bounded number of calls and within the unload window", async () => {
        vi.useFakeTimers();
        const f = server(() => new Response("busy", { status: 409 }));
        const started = Date.now();
        const run = f.run();
        let settled = false;
        void run.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(OMLX_BUSY_RETRY_WINDOW_MS + OMLX_BUSY_RETRY_POLL_MS);
        expect(settled).toBe(true);
        await expect(run).resolves.toEqual({ unloaded: false, reason: "busy" });
        expect(posts(f)).toBeGreaterThan(1);
        expect(posts(f)).toBeLessThanOrEqual(OMLX_BUSY_RETRY_WINDOW_MS / OMLX_BUSY_RETRY_POLL_MS + 1);
        expect(Date.now() - started).toBeLessThanOrEqual(OMLX_UNLOAD_WINDOW_MS);
    });
    it("never waits past the caller's own deadline", async () => {
        vi.useFakeTimers();
        const f = server(() => new Response("busy", { status: 409 }));
        const run = f.run(Date.now() + 300);
        await vi.advanceTimersByTimeAsync(400);
        await expect(run).resolves.toMatchObject({ unloaded: false });
        expect(posts(f)).toBeLessThanOrEqual(4);
    });
    it.each([
        ["a missing route (404)", () => json({ detail: "Not Found" }, 404), "route_missing"],
        ["a missing route (405)", () => json({ detail: "Method Not Allowed" }, 405), "route_missing"],
        ["an authentication failure", () => json({ detail: "no" }, 401), "failed"],
        ["a server error", () => json({ detail: "boom" }, 500), "failed"],
        ["an unconfirmed acknowledgement", () => json({ status: "ok", model_id: "synthetic-other" }), "unconfirmed"],
    ])("%s is not retried", async (_name, answer, reason) => {
        vi.useFakeTimers();
        const f = server(answer);
        const run = f.run();
        await vi.advanceTimersByTimeAsync(0);
        await expect(run).resolves.toEqual({ unloaded: false, reason });
        expect(posts(f)).toBe(1);
    });
    it.each([
        ["pinned", [row(MODEL, { pinned: true })]],
        ["not resident", [row(MODEL, { loaded: false })]],
    ])("a %s model is never asked, so never retried", async (_name, rows) => {
        const f = server(() => new Response("busy", { status: 409 }), rows);
        await f.run();
        expect(posts(f)).toBe(0);
    });
});
