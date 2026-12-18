/**
 * The natural-memory boundary on oMLX: a decision that fails inside the boundary read is the operation's handoff, never a fallback verdict
 * (which could route a reserved question to inference with cloud allowed). An ordinary runtime failure keeps its fallback.
 */
import { describe, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({ fail: null as Error | null }));
vi.mock("../../src/utils/localCodingPreference.js", async (original) => ({
    ...(await original<typeof import("../../src/utils/localCodingPreference.js")>()),
    localCodingPreference: async () => ({ effective: "omlx" }),
}));
vi.mock("../../src/utils/omlxLayer1.js", async (original) => ({
    ...(await original<typeof import("../../src/utils/omlxLayer1.js")>()),
    classifyOmlxBoundary: async () => { throw boundary.fail; },
}));
vi.mock("../../src/tools/prismInferHandler.js", async (original) => ({
    ...(await original<typeof import("../../src/tools/prismInferHandler.js")>()),
    productionInferDeps: () => ({ omlx: {} }),
}));

import { classifyQueryBoundary } from "../../src/tools/queryMemoryNaturalHandler.js";
import { DecisionModuleUnavailable } from "../../src/utils/decisionModule.js";

describe("the oMLX memory boundary", () => {
    it("a failed decision propagates as DecisionModuleUnavailable", async () => {
        boundary.fail = new DecisionModuleUnavailable("failed", "omlxBoundary");
        await expect(classifyQueryBoundary("What did we decide about the release?")).rejects.toBeInstanceOf(DecisionModuleUnavailable);
    });
    it("an ordinary runtime failure still takes the boundary's fallback verdict", async () => {
        boundary.fail = new Error("omlx server unreachable");
        await expect(classifyQueryBoundary("What did we decide about the release?")).resolves.toEqual(expect.any(String));
    });
});
