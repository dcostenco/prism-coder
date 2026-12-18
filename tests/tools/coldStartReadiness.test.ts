/**
 * A fresh process (the host-task CLI, the local bridge) holds a verified, cached decision module it has not imported yet. The handler
 * must import it before its early input check: otherwise "not imported yet" reads as an intercepted request and the request's
 * preparation (project memory) is skipped. Synthetic module and artifacts; the memory store is a stub.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const loadContext = vi.fn(async () => ({}));
vi.mock("../../src/storage/index.js", async (original) => ({
    ...(await original<typeof import("../../src/storage/index.js")>()),
    getStorage: async () => ({ loadContext }),
}));

import { prismInferHandler, type InferDeps } from "../../src/tools/prismInferHandler.js";
import { _setImportedDecisionModuleForTest, importedDecisionModule } from "../../src/utils/decisionModule.js";
import { thinSlots } from "../../src/utils/thinPolicy.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { ensureSyntheticDecisions } from "../fixtures/syntheticDecisionModule.js";

afterEach(() => { ensureSyntheticDecisions(); loadContext.mockClear(); });

describe("a cached decision module that is not imported yet", () => {
    it("is imported before the early input check, so the request's project memory is prepared", async () => {
        expect(thinSlots.decision_module.current()).not.toBeNull();   // held (verified, cached)
        _setImportedDecisionModuleForTest(null);                         // ... and not imported, as in a fresh process
        const callLocal = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, text: "An answer.", doneReason: "stop" }));
        const deps = {
            entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b", features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: false } },
            freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
            listTags: async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]), listLoaded: async () => new Set<string>(),
            callLocal, callCloud: vi.fn(), callLayer1: async () => "OBVIOUS_NOT_RESERVED",
            classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
        } as unknown as InferDeps;
        const reply = await prismInferHandler({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report",
            verify: false, cloud_fallback: false, project: "cold-start-project", context_depth: "quick" }, deps);
        expect(importedDecisionModule(thinSlots.decision_module.pinSha())).not.toBeNull();
        expect(loadContext).toHaveBeenCalledWith("cold-start-project", "quick", expect.anything());
        expect(reply.structuredContent).not.toMatchObject({ backend: "host_handoff_required" });
    });
});
