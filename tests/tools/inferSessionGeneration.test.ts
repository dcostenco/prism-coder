/**
 * prism_infer's session telemetry goes only to the session it started under. The generation is captured before the
 * handler's preparation (memory depth read, project memory), so a session that ends and is replaced while the
 * inference prepares is not touched by its completion.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const hold = vi.hoisted(() => ({ depth: null as null | Promise<void> }));
vi.mock("../../src/storage/configStorage.js", async original => {
    const actual = await original<typeof import("../../src/storage/configStorage.js")>();
    return {
        ...actual,
        getSetting: vi.fn(async (key: string, fallback?: string) => {
            if (key === "default_context_depth" && hold.depth) await hold.depth;
            return actual.getSetting(key, fallback as string);
        }),
    };
});
vi.mock("../../src/utils/localCodingPreference.js", async original => ({
    ...await original<typeof import("../../src/utils/localCodingPreference.js")>(),
    localCodingPreference: vi.fn(async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null })),
}));
vi.mock("../../src/utils/localCodingModelSelection.js", async original => ({
    ...await original<typeof import("../../src/utils/localCodingModelSelection.js")>(),
    selectUnassignedCodingModel: vi.fn(async () => { throw new Error("local_coding_model_unavailable"); }),
}));
vi.mock("../../src/utils/entitlements.js", async original => {
    const actual = await original<typeof import("../../src/utils/entitlements.js")>();
    return { ...actual, getEntitlements: vi.fn(async () => ({ ...actual.FREE_ENTITLEMENTS, model_ceiling: "27b" })) };
});
vi.mock("../../src/utils/inferenceMetrics.js", async original => ({
    ...await original<typeof import("../../src/utils/inferenceMetrics.js")>(), recordInference: vi.fn(), formatInferenceMetrics: () => "",
}));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));
vi.mock("../../src/utils/availableMemory.js", () => ({ getAvailableMemoryBytes: () => 30 * 1024 ** 3 }));
vi.mock("../../src/utils/omlxProvider.js", async original => ({
    ...await original<typeof import("../../src/utils/omlxProvider.js")>(),
    withInferenceResourceLease: async (_exclusive: boolean, action: () => Promise<unknown>) => action(),
    withOllamaResourceLease: async (action: () => Promise<unknown>) => action(),
}));

import { prismInferHandler } from "../../src/tools/prismInferHandler.js";
import { getDriftGeneration, getSessionState, markContextLoaded } from "../../src/session/sessionContext.js";
import { getSetting } from "../../src/storage/configStorage.js";

afterEach(() => { vi.useRealTimers(); hold.depth = null; });

describe("prism_infer session telemetry", () => {
    it("a session replaced while the inference prepares keeps zero inference calls", async () => {
        vi.useFakeTimers({ toFake: ["Date", "performance"] });
        vi.setSystemTime(Date.parse("2026-11-27T10:00:00Z"));
        const cid = "conv-infer-prepare-01";
        markContextLoaded(cid, "proj", "v1");
        const first = getDriftGeneration(cid);
        let release!: () => void;
        hold.depth = new Promise<void>(r => { release = r; });
        const pending = prismInferHandler({ prompt: "Draft a Python identity helper.", mode: "code", project: "proj",
            conversation_id: cid, cloud_fallback: false, escalation: "report" });
        // The handler is inside its preparation: it has asked for the memory depth and is waiting on it.
        await vi.waitFor(() => expect(vi.mocked(getSetting).mock.calls.some(([key]) => key === "default_context_depth")).toBe(true));
        vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 60_000); // the session idles out while the inference prepares
        markContextLoaded(cid, "proj", "v1"); // the replacement
        const replacement = getDriftGeneration(cid);
        expect(replacement).not.toBe(first);
        release();
        await pending;
        await new Promise(r => setImmediate(r)); // the telemetry is recorded after the response, best-effort
        await new Promise(r => setImmediate(r));
        expect(getSessionState(cid)?.inferenceCalls).toBe(0);
    });

    it("a replacement installed before the handler's first continuation gets no telemetry (captured synchronously at entry)", async () => {
        vi.useFakeTimers({ toFake: ["Date", "performance"] });
        vi.setSystemTime(Date.parse("2026-11-27T10:00:00Z"));
        const cid = "conv-infer-entry-01";
        markContextLoaded(cid, "proj", "v1");
        const first = getDriftGeneration(cid);
        const pending = prismInferHandler({ prompt: "Draft a Python identity helper.", mode: "code", project: "proj",
            conversation_id: cid, cloud_fallback: false, escalation: "report" });
        // Synchronously, before any continuation of the handler: the session ends and is replaced.
        vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 60_000);
        markContextLoaded(cid, "proj", "v1");
        expect(getDriftGeneration(cid)).not.toBe(first);
        await pending;
        await new Promise(r => setImmediate(r));
        await new Promise(r => setImmediate(r));
        expect(getSessionState(cid)?.inferenceCalls).toBe(0);
    });

    it("an inference within its session is recorded for that session", async () => {
        const cid = "conv-infer-same-01";
        markContextLoaded(cid, "proj", "v1");
        await prismInferHandler({ prompt: "Draft a Python identity helper.", mode: "code", project: "proj",
            conversation_id: cid, cloud_fallback: false, escalation: "report" });
        await vi.waitFor(() => expect(getSessionState(cid)?.inferenceCalls).toBe(1));
    });
});
