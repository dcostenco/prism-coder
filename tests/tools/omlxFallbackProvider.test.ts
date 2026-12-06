/**
 * Provider-side parts of the role fallback: a generation reports whether it started,
 * reclaim names a busy victim and a missing idle-unload route as their own reasons,
 * and the memory reserve setting reaches every use of the constant.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { OMLX_MIN_AVAILABLE_BYTES, createOmlxRuntime, createOmlxTarget, guardedOmlxGenerate, reclaimIdleOmlxMemory, withInferenceResourceLease,
    type LocalGeneration, type OmlxRuntime } from "../../src/utils/omlxProvider.js";

const GIB = 1024 ** 3;
const KEY = "synthetic-fallback-provider-key";
const TARGET = createOmlxTarget("http://127.0.0.1:8000/v1", "synthetic-target-build", 8192, KEY);
const REQUEST = { messages: [{ role: "user", content: "draft" }], maxTokens: 64, timeoutMs: 400 };
const row = (id: string, overrides = {}) => ({ id, loaded: false, is_loading: false, pinned: false, resident_estimated_size: 6 * GIB, last_access: 0, ...overrides });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A server whose unload-idle route answers as scripted; memory frees only on a real unload. */
function server(unload: (id: string) => Response, rows = [row(TARGET.model), row("synthetic-victim", { loaded: true })]) {
    let available = GIB;
    const posts: string[] = [];
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/models/status")) return new Response(JSON.stringify({ models: rows }));
        const id = decodeURIComponent(path.slice("/v1/models/".length, -"/unload-idle".length));
        posts.push(init?.method + ":" + id);
        const response = unload(id);
        if (response.ok) available = 10 * GIB;
        return response;
    }) as unknown as typeof fetch;
    const run = (options: { classifyFailures?: boolean; reserveBytes?: number } = {}, deadline = Date.now() + 5000) =>
        withInferenceResourceLease(true, () => reclaimIdleOmlxMemory(TARGET, () => available, new AbortController().signal, deadline, fetchImpl, options));
    return { run, posts, setAvailable: (bytes: number) => { available = bytes; } };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("a busy victim", () => {
    it("is its own reason when failures are classified, and the old reason when they are not", async () => {
        vi.useFakeTimers();
        const classified = server(() => new Response("busy", { status: 409 }));
        const first = classified.run({ classifyFailures: true }).then(() => null, error => error);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await first).toMatchObject({ reason: "omlx_reclaim_victim_busy" });
        const plain = server(() => new Response("busy", { status: 409 }));
        const second = plain.run().then(() => null, error => error);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await second).toMatchObject({ reason: "omlx_memory_pressure" });
    });
    it.each([401, 403])("a %s from the unload route is an authentication failure, never a missing route", async status => {
        const f = server(() => json({ detail: "Not Found" }, status));
        await expect(f.run({ classifyFailures: true })).rejects.toMatchObject({ reason: "omlx_auth_failed" });
    });
    it("a victim that frees memory after one busy answer still serves the target", async () => {
        vi.useFakeTimers();
        let busy = true;
        const f = server(() => { if (busy) { busy = false; return new Response("busy", { status: 409 }); } return json({ status: "ok", model_id: "synthetic-victim" }); });
        const run = f.run({ classifyFailures: true });
        await vi.advanceTimersByTimeAsync(400);
        await expect(run).resolves.toBeUndefined();
    });
});

describe("a missing idle-unload route", () => {
    it.each([[404, "Not Found"], [405, "Method Not Allowed"]])("%s answers omlx_idle_unload_unsupported when classified", async (status, detail) => {
        const f = server(() => json({ detail }, status));
        await expect(f.run({ classifyFailures: true })).rejects.toMatchObject({ reason: "omlx_idle_unload_unsupported" });
        await expect(f.run()).rejects.toMatchObject({ reason: "omlx_inspection_http_failed" });
    });
    it("does not read an unrelated 404, a 405 on a GET, or a server error as a missing route", async () => {
        await expect(server(() => json({ detail: "model unknown" }, 404)).run({ classifyFailures: true })).rejects.toMatchObject({ reason: "omlx_inspection_http_failed" });
        await expect(server(() => json({ detail: "boom" }, 500)).run({ classifyFailures: true })).rejects.toMatchObject({ reason: "omlx_inspection_http_failed" });
        await expect(server(() => json({ detail: "Method Not Allowed" }, 503)).run({ classifyFailures: true })).rejects.toMatchObject({ reason: "omlx_inspection_http_failed" });
    });
    it("a target that fits without eviction needs no route at all", async () => {
        const f = server(() => json({ detail: "Not Found" }, 404));
        f.setAvailable(20 * GIB);
        await expect(f.run({ classifyFailures: true })).resolves.toBeUndefined();
        expect(f.posts).toEqual([]);
    });
});

describe("generation started", () => {
    const runtime = (generate: OmlxRuntime["generate"], overrides: Partial<OmlxRuntime> = {}): OmlxRuntime => ({
        detect: async () => TARGET, acquire: async () => async () => {}, listLoaded: async () => new Set(), unload: async () => {}, generate, ...overrides });
    const started = vi.fn(async (): Promise<LocalGeneration> => ({ ok: true, text: "draft", doneReason: "stop" }));
    it("is false for every return before the runtime's generate is invoked", async () => {
        const generate = vi.fn(started);
        expect(await guardedOmlxGenerate(runtime(generate), TARGET, { ...REQUEST, timeoutMs: 0 }, () => 30 * GIB)).toEqual({ ok: false, reason: "timeout", generationStarted: false });
        expect(await guardedOmlxGenerate(runtime(generate), TARGET, { ...REQUEST, maxTokens: 8000 }, () => 30 * GIB)).toEqual({ ok: false, reason: "omlx_ctx_insufficient", generationStarted: false });
        expect(await guardedOmlxGenerate(runtime(generate, { listLoaded: async () => new Set(["other"]) }), TARGET, REQUEST, () => 30 * GIB))
            .toEqual({ ok: false, reason: "omlx_memory_contention", generationStarted: false });
        expect(await guardedOmlxGenerate(runtime(generate), TARGET, REQUEST, () => GIB)).toEqual({ ok: false, reason: "omlx_memory_pressure", generationStarted: false });
        const reclaim = async () => { throw Object.assign(new Error("x"), { name: "OmlxError", reason: "omlx_reclaim_victim_busy" }); };
        expect(await guardedOmlxGenerate(runtime(generate, { reclaim }), TARGET, REQUEST, () => 30 * GIB)).toMatchObject({ ok: false, generationStarted: false });
        expect(generate).not.toHaveBeenCalled();
    });
    it("is false when the provider proved nothing started, true for every other failure", async () => {
        expect(await guardedOmlxGenerate(runtime(async () => ({ ok: false, reason: "omlx_not_admitted" })), TARGET, REQUEST, () => 30 * GIB))
            .toEqual({ ok: false, reason: "omlx_not_admitted", generationStarted: false });
        for (const reason of ["omlx_failed", "timeout", "omlx_provider_busy", "omlx_stop_unproved", "think_only", "empty_response"]) {
            expect(await guardedOmlxGenerate(runtime(async () => ({ ok: false, reason })), TARGET, REQUEST, () => 30 * GIB))
                .toEqual({ ok: false, reason, generationStarted: true });
        }
    });
    it("is true when the answer is refused after generation completed, and a success carries no failure flag", async () => {
        let free = 30 * GIB;
        const result = await guardedOmlxGenerate(runtime(async () => { free = GIB; return { ok: true, text: "draft", doneReason: "stop" }; }), TARGET, REQUEST, () => free);
        expect(result).toEqual({ ok: false, reason: "omlx_memory_pressure", generationStarted: true });
        expect(await guardedOmlxGenerate(runtime(started), TARGET, REQUEST, () => 30 * GIB)).toEqual({ ok: true, text: "draft", doneReason: "stop" });
    });
});

describe("the memory reserve setting", () => {
    it("never lowers the floor, and is the same constant the code always used", () => {
        expect(OMLX_MIN_AVAILABLE_BYTES).toBe(2 * GIB);
    });
    it("reclaim: a loaded target with 3 GiB free is admitted at the floor, refused at a raised reserve, and the floor holds", async () => {
        const loaded = () => server(() => json({ status: "ok", model_id: "x" }), [row(TARGET.model, { loaded: true })]);
        const a = loaded(); a.setAvailable(3 * GIB);
        await expect(a.run()).resolves.toBeUndefined();
        const b = loaded(); b.setAvailable(3 * GIB);
        await expect(b.run({ reserveBytes: 4 * GIB })).rejects.toMatchObject({ reason: "omlx_memory_pressure" });
        const c = loaded(); c.setAvailable(1 * GIB);
        await expect(c.run({ reserveBytes: 1 })).rejects.toMatchObject({ reason: "omlx_memory_pressure" });
    });
    it("reclaim: a target the inventory does not name also honors the reserve", async () => {
        const other = () => server(() => json({ status: "ok", model_id: "x" }), [row("synthetic-other")]);
        const a = other(); a.setAvailable(3 * GIB);
        await expect(a.run()).resolves.toBeUndefined();
        const b = other(); b.setAvailable(3 * GIB);
        await expect(b.run({ reserveBytes: 4 * GIB })).rejects.toMatchObject({ reason: "omlx_memory_pressure" });
    });
    it("reclaim: the estimate of an unloaded target is added to the raised reserve", async () => {
        const f = server(() => json({ status: "ok", model_id: "synthetic-victim" }), [row(TARGET.model)]);
        f.setAvailable(7 * GIB);
        await expect(f.run({ reserveBytes: 4 * GIB })).rejects.toMatchObject({ reason: "omlx_memory_pressure" });
        f.setAvailable(11 * GIB);
        await expect(f.run({ reserveBytes: 4 * GIB })).resolves.toBeUndefined();
    });
    it("guarded generation: the raised reserve refuses where the floor would serve, before and during generation", async () => {
        const runtime = (generate: OmlxRuntime["generate"]): OmlxRuntime => ({ detect: async () => TARGET, acquire: async () => async () => {},
            listLoaded: async () => new Set(), unload: async () => {}, generate });
        const generate = vi.fn(async (): Promise<LocalGeneration> => ({ ok: true, text: "draft", doneReason: "stop" }));
        expect(await guardedOmlxGenerate(runtime(generate), TARGET, REQUEST, () => 3 * GIB)).toMatchObject({ ok: true });
        expect(await guardedOmlxGenerate(runtime(generate), TARGET, REQUEST, () => 3 * GIB, undefined, { reserveBytes: 4 * GIB }))
            .toEqual({ ok: false, reason: "omlx_memory_pressure", generationStarted: false });
        expect(await guardedOmlxGenerate(runtime(generate), TARGET, REQUEST, () => 3 * GIB, undefined, { reserveBytes: 1 })).toMatchObject({ ok: true });
        // The watcher and the final check use the same reserve.
        let free = 6 * GIB;
        const dropping = vi.fn(async (): Promise<LocalGeneration> => { free = 3 * GIB; return { ok: true, text: "draft", doneReason: "stop" }; });
        expect(await guardedOmlxGenerate(runtime(dropping), TARGET, REQUEST, () => free, undefined, { reserveBytes: 4 * GIB }))
            .toEqual({ ok: false, reason: "omlx_memory_pressure", generationStarted: true });
    });
    it("passes the reserve and the classify flag to the runtime's reclaimer", async () => {
        const reclaim = vi.fn(async () => {});
        const runtime: OmlxRuntime = { detect: async () => TARGET, acquire: async () => async () => {}, listLoaded: async () => new Set(), unload: async () => {},
            generate: async () => ({ ok: true, text: "draft", doneReason: "stop" }), reclaim };
        await guardedOmlxGenerate(runtime, TARGET, REQUEST, () => 30 * GIB, undefined, { reserveBytes: 5 * GIB, classifyFailures: true });
        expect(reclaim.mock.calls[0]).toEqual([TARGET, expect.any(Function), expect.any(AbortSignal), expect.any(Number), { reserveBytes: 5 * GIB, classifyFailures: true }]);
    });
});

describe("the production runtime hands the reclaim options to the real reclaimer", () => {
    const status = (rows: unknown[], unload: () => Response) => vi.spyOn(globalThis, "fetch").mockImplementation((async (url: unknown) =>
        String(url).endsWith("/models/status") ? new Response(JSON.stringify({ models: rows })) : unload()) as typeof fetch);
    const reclaimThrough = (available: number, options?: { reserveBytes?: number; classifyFailures?: boolean }) => {
        const runtime = createOmlxRuntime({ listLoaded: async () => new Set(), unload: async () => {},
            generate: async () => ({ ok: true, text: "draft", doneReason: "stop" }) }, "http://127.0.0.1:11434");
        return withInferenceResourceLease(true, () => runtime.reclaim!(TARGET, () => available, new AbortController().signal, Date.now() + 3000, options));
    };
    it("honors a raised reserve, and only when the options arrive", async () => {
        status([row(TARGET.model, { loaded: true })], () => json({ status: "ok" }));
        await expect(reclaimThrough(3 * GIB)).resolves.toBeUndefined();
        await expect(reclaimThrough(3 * GIB, { reserveBytes: 4 * GIB })).rejects.toMatchObject({ reason: "omlx_memory_pressure" });
    });
    it("names a missing idle-unload route only when asked to classify", async () => {
        status([row(TARGET.model), row("synthetic-victim", { loaded: true })], () => json({ detail: "Not Found" }, 404));
        await expect(reclaimThrough(GIB, { classifyFailures: true })).rejects.toMatchObject({ reason: "omlx_idle_unload_unsupported" });
        await expect(reclaimThrough(GIB)).rejects.toMatchObject({ reason: "omlx_inspection_http_failed" });
    });
});
