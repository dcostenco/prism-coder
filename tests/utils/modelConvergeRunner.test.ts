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
import { setSetting } from "../../src/storage/configStorage.js";
import { OLLAMA_CLASSIFIER_MODEL_KEY } from "../../src/utils/localCodingTuning.js";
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

describe("runOllamaConverge says when the safety model is missing", () => {
    const PULL = "ollama pull fixture-registry/fixture-coder:lg";
    afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await setSetting(OLLAMA_CLASSIFIER_MODEL_KEY, ""); });
    async function said(names: string[], after: string[] | null = names) {
        let lists = 0;
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.stubGlobal("fetch", vi.fn(async (url: string) => {
            // Asked for the plan and for the update; "after" is what is there when the update is done.
            if (String(url).endsWith("/api/tags") && ++lists > 2 && !after) throw new Error("connection refused");
            if (String(url).endsWith("/api/tags")) return new Response(JSON.stringify({ models: (lists > 2 ? after! : names).map((name) => ({ name, digest: "d" })) }));
            throw new Error(`unexpected request ${url}`);
        }));
        const outcomes = await runOllamaConverge({ dryRun: true });
        return { text: log.mock.calls.flat().join("\n"), lines: log.mock.calls.flat().filter((line) => /safety model/.test(String(line))), outcomes };
    }
    it("with another Prism model installed: one line with the command, and nothing is installed by itself", async () => {
        const r = await said(["fixture-coder:md"]);
        expect(r.lines).toHaveLength(1);
        expect(r.text).toContain(PULL);
        expect(r.outcomes.find((o) => o.tier === "9b")).toEqual({ tier: "9b", action: "skipped_not_installed" });
    });
    it.each([["bare", "fixture-coder:lg"], ["under the registry's name", "fixture-registry/fixture-coder:lg"]])("installed %s: not a word", async (_name, tag) => {
        expect((await said(["fixture-coder:md", tag])).lines).toEqual([]);
    });
    it("judges what is there after the update, not before it", async () => {
        expect((await said(["fixture-coder:md"], ["fixture-coder:md", "fixture-registry/fixture-coder:lg"])).lines).toEqual([]);
    });
    it("an Ollama that stops answering costs the reminder, not the update", async () => {
        const r = await said(["fixture-coder:md"], null);
        expect(r.lines).toEqual([]);
        expect(r.outcomes.find((o) => o.tier === "4b")).toMatchObject({ action: "up_to_date" });
    });
    it("an entry without a name in Ollama's list changes nothing", async () => {
        const r = await said(["fixture-coder:md", undefined as unknown as string]);
        expect(r.lines).toHaveLength(1);
        expect(r.outcomes.find((o) => o.tier === "4b")).toMatchObject({ action: "up_to_date" });
    });
    it("with no Prism model installed: not a word", async () => {
        expect((await said(["someone-elses:7b"])).lines).toEqual([]);
        vi.restoreAllMocks();
        expect((await said([])).lines).toEqual([]);
    });
    it("with a chosen safety model that is gone: it is named, also when Prism's own is installed", async () => {
        await setSetting(OLLAMA_CLASSIFIER_MODEL_KEY, "own-guard:8b");
        const r = await said(["fixture-coder:lg"]);
        expect(r.lines).toHaveLength(1);
        expect(r.text).toContain("own-guard:8b");
        expect(r.text).not.toContain("ollama pull");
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
