/**
 * G1 reads only text the CALLER supplied: the prompt, every message, attached files and the caller's own system text. The project memory Prism
 * attaches to `system` is not the request: a project whose memory mentions a clinical term must not hand off every request while no clinical-floor
 * policy is loaded (owner decision 2026-12-08). Synthetic memory text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({ summary: "" }));
vi.mock("../../src/storage/index.js", async importOriginal => ({ ...await importOriginal<any>(), getStorage: async () => ({
    loadContext: async () => ({ last_summary: storage.summary }),
}) }));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));
vi.mock("../../src/utils/inferenceMetrics.js", async importOriginal => ({ ...await importOriginal<any>(), recordInference: vi.fn(), formatInferenceMetrics: () => "" }));

import { _resetLayer1HistoryCacheForTest, prismInferHandler, runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1 } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";

function rig() {
    const fetchImpl = (async (input: unknown) => String(input).endsWith("/api/show")
        ? new Response(JSON.stringify({ system: "" }), { status: 200 })
        : new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }), { status: 200 })) as typeof fetch;
    const callLocal = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, text: "A fine answer.", doneReason: "stop" }));
    const deps = {
        entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
        freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["prism-coder:27b", "prism-coder:9b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(), callLocal,
        callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        callLayer1: (text, url, model, _f, images, opts) => callLayer1(text, url, model, fetchImpl, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as unknown as InferDeps;
    return { deps, callLocal };
}
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false, ...over });

beforeEach(() => { _resetLayer1HistoryCacheForTest(); unloadFloor(); storage.summary = ""; });

describe("G1 and the project memory Prism attaches", () => {
    it("a project whose attached MEMORY mentions the patient's medication runs a software request locally, with no policy loaded", async () => {
        storage.summary = "Last session: the patient's medication list was reviewed.";
        const r = rig();
        const reply = await prismInferHandler(ask({ project: "memory-project", context_depth: "standard" }), r.deps);
        expect(reply.structuredContent).not.toMatchObject({ backend: "host_handoff_required" });
        expect(r.callLocal).toHaveBeenCalled();
        // the memory really was attached to the system text the model sees
        expect(JSON.stringify(r.callLocal.mock.calls[0])).toContain("medication list");
    });
    it("the same clinical anchor in the PROMPT still hands off, with the same project", async () => {
        storage.summary = "Last session: routine refactors.";
        const r = rig();
        const reply = await prismInferHandler(ask({ project: "memory-project", context_depth: "standard", prompt: "Summarise the patient's medication list." }), r.deps);
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "clinical_floor_policy_absent" } });
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("the same clinical anchor in the CALLER's own system text still hands off (the memory is appended to it, never mistaken for it)", async () => {
        storage.summary = "Last session: routine refactors.";
        const r = rig();
        const reply = await prismInferHandler(ask({ project: "memory-project", context_depth: "standard", system: "You assist with the patient's medication list." }), r.deps);
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required" });
        expect(r.callLocal).not.toHaveBeenCalled();
    });
    it("a message of any role the caller sent still counts", async () => {
        storage.summary = "Last session: routine refactors.";
        for (const role of ["user", "assistant"] as const) {
            const r = rig();
            const reply = await prismInferHandler(ask({ project: "memory-project", context_depth: "standard", messages: [{ role, content: "The patient took the medication." }, { role: "user", content: "ok" }] }), r.deps);
            expect(reply.structuredContent, role).toMatchObject({ backend: "host_handoff_required" });
        }
    });
    it("without a project nothing changes: the caller's system text is read as before", async () => {
        const r = rig();
        expect((await runInfer(ask({ system: "You assist with the patient's medication list." }), r.deps)).backend).toBe("host_handoff_required");
        expect((await runInfer(ask({ system: "You are a careful reviewer." }), rig().deps)).backend).not.toBe("host_handoff_required");
    });
    it("the context models the same split directly: attached text in `system`, the caller's own recorded apart", async () => {
        const attached = ask({ system: "Project memory: the patient's medication list was reviewed." });
        expect((await runInfer(attached, rig().deps, { callerSystem: { system: undefined } })).backend).not.toBe("host_handoff_required");
        expect((await runInfer(attached, rig().deps, { callerSystem: { system: "Mind the patient's medication list." } })).backend).toBe("host_handoff_required");
    });
    it("is bound to its own request: a nested request does not read the outer caller's system text, nor the outer one the nested", async () => {
        // the outer request's caller system is memory-only (clinical text only in attached memory); a nested request made from inside it, with its
        // own clinical system text and no recorded caller system, reads its OWN system, so it hands off; and the outer one still runs
        const inner = ask({ system: "You assist with the patient's medication list." });
        const outerDeps = rig();
        let innerBackend = "";
        const callLocal = vi.fn(async (..._a: unknown[]) => { innerBackend = (await runInfer(inner, rig().deps)).backend; return { ok: true as const, text: "A fine answer.", doneReason: "stop" }; });
        const deps = { ...outerDeps.deps, callLocal } as unknown as InferDeps;
        const outer = await runInfer(ask({ system: "Project memory: the patient's medication list was reviewed." }), deps, { callerSystem: { system: undefined } });
        expect(outer.backend).not.toBe("host_handoff_required");
        expect(innerBackend).toBe("host_handoff_required");
    });
});
