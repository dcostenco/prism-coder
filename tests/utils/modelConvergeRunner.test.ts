/**
 * Tests — the runner's daemon-targeting env.
 *
 * The defect this pins: listTags reads /api/tags from PRISM_LOCAL_LLM_URL
 * while spawned `ollama pull` / `ollama cp` would use the shell's ambient
 * OLLAMA_HOST (default localhost). With a remote Ollama configured,
 * convergence would read one daemon's tags and mutate another daemon's models.
 * The spawn env must pin OLLAMA_HOST to the exact url the tags came from.
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import { convergeEnv, runOllamaConverge } from "../../src/modelConvergeRunner.js";
import { reloadThinPolicies, unloadThinPolicy } from "../fixtures/thinPolicySynthetic.js";

// The portal, as the catalogue loader sees it: serves the catalogue only when the test says so.
const portal = vi.hoisted(() => ({ serves: false, asked: [] as string[] }));
vi.mock("../../src/utils/inferencePolicy.js", async (original) => {
    const actual = await original<typeof import("../../src/utils/inferencePolicy.js")>();
    return {
        ...actual,
        getThinSafetyPolicy: async (kind: Parameters<typeof actual.getThinSafetyPolicy>[0]) => {
            portal.asked.push(kind);
            if (portal.serves) await reloadThinPolicies();
            return actual.capturePolicySnapshot()[kind];
        },
    };
});

describe("runOllamaConverge: tier names come from the served catalogue (thin client, commit C)", () => {
    afterEach(async () => { portal.serves = false; portal.asked = []; vi.unstubAllGlobals(); vi.restoreAllMocks(); await reloadThinPolicies(); (await import("../fixtures/syntheticDecisionModule.js")).ensureSyntheticDecisions(); });
    const ollamaWith = (names: string[]) => vi.fn(async (url: string) => {
        if (String(url).endsWith("/api/tags")) return new Response(JSON.stringify({ models: names.map((name) => ({ name, digest: "d" })) }));
        throw new Error(`unexpected request ${url}`);
    });

    it("a device with nothing cached loads the catalogue first, so an installed tier is recognised", async () => {
        unloadThinPolicy("model_catalogue");
        portal.serves = true;
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.stubGlobal("fetch", ollamaWith(["fixture-coder:md"]));
        const outcomes = await runOllamaConverge({ dryRun: true });
        expect(portal.asked).toContain("model_catalogue");
        expect(outcomes.find((o) => o.tier === "4b")).toEqual({ tier: "4b", action: "up_to_date", detail: "dry_run" });
    });

    it("a fresh process with a verified module that is not imported yet imports it, so the tiers are named", async () => {
        const { _setImportedDecisionModuleForTest } = await import("../../src/utils/decisionModule.js");
        _setImportedDecisionModuleForTest(null);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.stubGlobal("fetch", ollamaWith(["fixture-coder:md"]));
        const outcomes = await runOllamaConverge({ dryRun: true });
        expect(outcomes.find((o) => o.tier === "4b")).toEqual({ tier: "4b", action: "up_to_date", detail: "dry_run" });
    });

    it("with no decision module it says so and never touches Ollama", async () => {
        const { _setImportedDecisionModuleForTest } = await import("../../src/utils/decisionModule.js");
        unloadThinPolicy("decision_module");
        _setImportedDecisionModuleForTest(null);
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const fetch = ollamaWith(["fixture-coder:md"]);
        vi.stubGlobal("fetch", fetch);
        expect(await runOllamaConverge({ dryRun: true })).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
        expect(log.mock.calls.flat().join("\n")).toContain("decision data from Synalux is not available");
    });

    it("an imported module whose tier decision fails is reported as unavailable, never as an empty convergence", async () => {
        const { _setImportedDecisionModuleForTest, DecisionModuleUnavailable } = await import("../../src/utils/decisionModule.js");
        const synthetic = await import("../fixtures/decisionModule.synthetic.mjs");
        const { thinSlots } = await import("../../src/utils/thinPolicy.js");
        _setImportedDecisionModuleForTest(thinSlots.decision_module.pinSha(), { ...synthetic, sizeClassSpecs: () => { throw new DecisionModuleUnavailable("failed", "sizeClassSpecs"); } } as never);
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const fetch = ollamaWith(["fixture-coder:md"]);
        vi.stubGlobal("fetch", fetch);
        expect(await runOllamaConverge({ dryRun: true })).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
        expect(log.mock.calls.flat().join("\n")).toContain("decision data from Synalux is not available");
    });

    it("with no catalogue served it says so and never touches Ollama", async () => {
        unloadThinPolicy("model_catalogue");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const fetch = ollamaWith(["fixture-coder:md"]);
        vi.stubGlobal("fetch", fetch);
        expect(await runOllamaConverge({ dryRun: true })).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
        expect(log.mock.calls.flat().join("\n")).toContain("model catalogue is not available");
    });
});

describe("convergeEnv", () => {
    it("pins OLLAMA_HOST to the url the tags were read from", () => {
        const env = convergeEnv({ PATH: "/usr/bin" }, "http://gpu-box:11434");
        expect(env.OLLAMA_HOST).toBe("http://gpu-box:11434");
        expect(env.PATH).toBe("/usr/bin");
    });

    it("OVERRIDES an ambient shell OLLAMA_HOST — the split-brain case", () => {
        // Shell says remote, prism is configured for localhost: the CLI must
        // act on the daemon prism reads tags from, not the shell's.
        const env = convergeEnv(
            { OLLAMA_HOST: "http://somewhere-else:9999" },
            "http://localhost:11434",
        );
        expect(env.OLLAMA_HOST).toBe("http://localhost:11434");
    });

    it("does not mutate the input env object", () => {
        const base: NodeJS.ProcessEnv = { OLLAMA_HOST: "http://a:1" };
        convergeEnv(base, "http://b:2");
        expect(base.OLLAMA_HOST).toBe("http://a:1");
    });
});
