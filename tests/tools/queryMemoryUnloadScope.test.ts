/**
 * A memory query reads the boundary and may then infer: the safety model the read served is unloaded once, after the
 * request's last step, not between the two steps (which would load it again). Synthetic runtime; nothing real is loaded.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { queryMemoryNaturalHandler, type QueryMemoryNaturalDeps } from "../../src/tools/queryMemoryNaturalHandler.js";
import { classifyOmlxBoundary, withDeferredOmlxUnloads } from "../../src/utils/omlxLayer1.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { OMLX_UNLOAD_WINDOW_MS, OmlxError, createOmlxTarget, type OmlxRuntime } from "../../src/utils/omlxProvider.js";
import type { PrismEntitlements } from "../../src/utils/entitlements.js";

const CLASSIFIER = OMLX_CLASSIFIER_CATALOGUE()[0].id;
const PROMPT = "write a function that sorts an array of numbers";
const ENT = { plan: "enterprise", model_ceiling: "27b", daily_infer_limit: 1000, max_tokens: 4096, max_seats: 25, upgrade_url: "https://synalux.ai/pricing", source: "portal",
    features: { cloud_fallback: true, grounding_verifier: true, knowledge_search_unlimited: true, session_memory_unlimited: true, analytics_dashboard: true } } as PrismEntitlements;

function runtime() {
    const events: string[] = [];
    const target = createOmlxTarget("http://127.0.0.1:8000/v1", CLASSIFIER, 65536, randomUUID());
    const provider = {
        detect: vi.fn(async () => target), acquire: vi.fn(async () => { events.push("acquire"); return async () => { events.push("release"); }; }),
        recover: vi.fn(async () => undefined), residency: vi.fn(async () => "resident" as const),
        listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => undefined),
        generate: vi.fn(async () => { events.push("generate"); return { ok: true as const, text: "UNCERTAIN", doneReason: "stop" }; }),
        unloadIdle: vi.fn(async () => { events.push("unload"); return { unloaded: true }; }),
    } as unknown as OmlxRuntime & { unloadIdle: ReturnType<typeof vi.fn> };
    return { provider, events, target };
}

describe("a composite request unloads the safety model once, at its end", () => {
    it("two boundary reads in one scope are unloaded once, after the scope, under a lease of their own", async () => {
        const f = runtime();
        await withDeferredOmlxUnloads(async () => {
            await classifyOmlxBoundary(PROMPT, f.provider, () => 30 * 1024 ** 3);
            expect(f.provider.unloadIdle).not.toHaveBeenCalled();
            await classifyOmlxBoundary(PROMPT, f.provider, () => 30 * 1024 ** 3);
            expect(f.provider.unloadIdle).not.toHaveBeenCalled();
        }, { wait: true });
        expect(f.provider.unloadIdle).toHaveBeenCalledTimes(1);
        expect(f.provider.unloadIdle).toHaveBeenCalledWith(f.target, expect.any(Number));
        expect(f.events.slice(-3)).toEqual(["acquire", "unload", "release"]);
    });
    it("waiting for the device at the end is bounded by the unload window, and a busy device is logged, never thrown", async () => {
        const f = runtime();
        const first = vi.mocked(f.provider.acquire).getMockImplementation()!;
        vi.mocked(f.provider.acquire).mockImplementationOnce(first).mockRejectedValue(new OmlxError("omlx_resource_busy"));
        await withDeferredOmlxUnloads(async () => { await classifyOmlxBoundary(PROMPT, f.provider, () => 30 * 1024 ** 3); }, { wait: true });
        expect(f.provider.unloadIdle).not.toHaveBeenCalled();
        const options = vi.mocked(f.provider.acquire).mock.calls.at(-1)![1] as { deadlineMs: number };
        expect(options.deadlineMs).toBeGreaterThan(Date.now() - 1_000);
        expect(options.deadlineMs - Date.now()).toBeLessThanOrEqual(OMLX_UNLOAD_WINDOW_MS);
    });
    it("is a registered background task, so shutdown waits for it within the registry's bound", async () => {
        const { BackgroundTaskRegistry } = await import("../../src/utils/backgroundTasks.js");
        const f = runtime();
        let open!: () => void;
        const gate = new Promise<void>(resolve => { open = resolve; });
        f.provider.unloadIdle.mockImplementation(async () => { await gate; return { unloaded: true }; });
        const before = BackgroundTaskRegistry.tasks.size;
        await withDeferredOmlxUnloads(async () => { await classifyOmlxBoundary(PROMPT, f.provider, () => 30 * 1024 ** 3); });
        await vi.waitFor(() => expect(BackgroundTaskRegistry.tasks.size).toBe(before + 1));
        open();
        await BackgroundTaskRegistry.awaitAll(5_000);
        expect(f.provider.unloadIdle).toHaveBeenCalledTimes(1);
    });
    it("outside a scope the read unloads at once, as a standalone read", async () => {
        const f = runtime();
        await classifyOmlxBoundary(PROMPT, f.provider, () => 30 * 1024 ** 3);
        expect(f.provider.unloadIdle).toHaveBeenCalledTimes(1);
    });
    it("a read that served nothing leaves nothing to unload at the end", async () => {
        const f = runtime();
        vi.mocked(f.provider.generate).mockResolvedValue({ ok: false, reason: "omlx_not_admitted", generationStarted: false });
        await withDeferredOmlxUnloads(async () => { await classifyOmlxBoundary(PROMPT, f.provider, () => 30 * 1024 ** 3); }, { wait: true });
        expect(f.provider.unloadIdle).not.toHaveBeenCalled();
    });
    it("the memory query handler: the unload comes after the inference step, once", async () => {
        const f = runtime();
        const seen: string[] = [];
        const deps: QueryMemoryNaturalDeps = {
            searchMemory: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "none" }], isError: false }),
            searchWeb: vi.fn().mockResolvedValue([]), fetchPage: vi.fn(),
            classifyBoundary: question => classifyOmlxBoundary(question, f.provider, () => 30 * 1024 ** 3),
            infer: vi.fn(async () => { seen.push(f.provider.unloadIdle.mock.calls.length ? "unloaded-before-infer" : "loaded-during-infer");
                return { content: [{ type: "text", text: "[prism_infer] backend=omlx model=m plan=enterprise used_cloud=false" }, { type: "text", text: "answer" }], isError: false }; }),
            getEntitlements: vi.fn().mockResolvedValue(ENT), awaitUnload: true,
        };
        const out = await queryMemoryNaturalHandler({ question: "What could explain this change in behavior?", cloud_fallback: false, verify: false, route_guard: "local" }, deps);
        expect(JSON.parse(out.content[0].text)).toMatchObject({ boundary: "UNCERTAIN" });
        expect(deps.infer).toHaveBeenCalledTimes(1);
        expect(seen).toEqual(["loaded-during-infer"]);
        expect(f.provider.unloadIdle).toHaveBeenCalledTimes(1);
    });
});
