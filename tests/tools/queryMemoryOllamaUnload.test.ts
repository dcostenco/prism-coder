/** A memory query's Ollama safety read follows the same unload rule when no inference follows: once, at the end, unless kept loaded or still in use. */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../src/utils/localCodingPreference.js", async original => ({ ...await original<typeof import("../../src/utils/localCodingPreference.js")>(), localCodingPreference: vi.fn() }));
vi.mock("../../src/tools/prismInferHandler.js", async original => ({ ...await original<typeof import("../../src/tools/prismInferHandler.js")>(), listOllamaTags: vi.fn(), productionInferDeps: vi.fn() }));
vi.mock("../../src/utils/layer1.js", async original => ({ ...await original<typeof import("../../src/utils/layer1.js")>(), callLayer1: vi.fn() }));
vi.mock("../../src/utils/ollamaUnload.js", async original => ({ ...await original<typeof import("../../src/utils/ollamaUnload.js")>(), unloadOllamaModel: vi.fn(async () => {}) }));

const SAFETY = "fixture-coder:lg", QUESTION = "What could explain this change in behavior?";
// One module graph for the whole file (the mocks above keep references to the modules they wrap, so a reset would split the settings store).
vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "query-ollama-unload-")), "config.db"));
const storage = await import("../../src/storage/configStorage.js");
const keys = await import("../../src/utils/localCodingTuning.js");
beforeEach(async () => {
    await storage.setSetting(keys.LOCAL_CODING_KEEP_LOADED_KEY, "");
    const { localCodingPreference } = await import("../../src/utils/localCodingPreference.js");
    vi.mocked(localCodingPreference).mockResolvedValue({ saved: "ollama", effective: "ollama", envOverride: null, configured: true });
    const { listOllamaTags } = await import("../../src/tools/prismInferHandler.js");
    vi.mocked(listOllamaTags).mockResolvedValue(new Set([SAFETY]));
    const { callLayer1 } = await import("../../src/utils/layer1.js");
    vi.mocked(callLayer1).mockResolvedValue("OBVIOUS_NOT_RESERVED");
    const { unloadOllamaModel } = await import("../../src/utils/ollamaUnload.js");
    vi.mocked(unloadOllamaModel).mockReset().mockResolvedValue(undefined);
});
afterAll(() => { storage.closeConfigStorage(); vi.unstubAllEnvs(); });

async function modules() {
    return { query: await import("../../src/tools/queryMemoryNaturalHandler.js"), layer1: await import("../../src/utils/omlxLayer1.js"), usage: await import("../../src/utils/ollamaUnload.js"), keys };
}
describe("the memory query's Ollama safety read", () => {
    it("loads the safety model before it is asked, and reports a failed read of an over-length question as a failure", async () => {
        const f = await modules();
        const { callLayer1 } = await import("../../src/utils/layer1.js");
        vi.mocked(callLayer1).mockClear();
        await f.query.classifyQueryBoundary(QUESTION);
        const options = vi.mocked(callLayer1).mock.calls[0][5]!, transport = vi.fn(async () => new Response("{}"));
        expect(options.strictErrors).toBe(true);
        expect(await options.beforeRead!(transport as unknown as typeof fetch)).toBe(true);
        // No keep_alive: this read carries none either, so a value here would replace Keep loaded for the model.
        expect(transport.mock.calls.map(call => [String((call as unknown[])[0]), JSON.parse(((call as unknown[])[1] as { body: string }).body)])).toEqual([["http://127.0.0.1:11434/api/generate", { model: SAFETY, stream: false }]]);
    });
    it("is unloaded once, at the end of the query, however many reads it made", async () => {
        const f = await modules();
        await f.layer1.withDeferredOmlxUnloads(async () => {
            await f.query.classifyQueryBoundary(QUESTION);
            await f.query.classifyQueryBoundary(QUESTION);
            expect(f.usage.unloadOllamaModel).not.toHaveBeenCalled();
        }, { wait: true });
        expect(vi.mocked(f.usage.unloadOllamaModel)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(f.usage.unloadOllamaModel).mock.calls[0][1]).toBe(SAFETY);
        expect(f.usage.ollamaUsers("http://127.0.0.1:11434", SAFETY)).toBe(0);
    });
    it("is kept when its setting says so", async () => {
        const f = await modules();
        await storage.setSetting(f.keys.LOCAL_CODING_KEEP_LOADED_KEY, JSON.stringify({ ollama: { [SAFETY]: { keepLoaded: true } } }));
        await f.layer1.withDeferredOmlxUnloads(async () => { await f.query.classifyQueryBoundary(QUESTION); }, { wait: true });
        expect(f.usage.unloadOllamaModel).not.toHaveBeenCalled();
        expect(f.usage.ollamaUsers("http://127.0.0.1:11434", SAFETY)).toBe(0);
    });
    it("is left to the last user when another request still uses the model", async () => {
        const f = await modules();
        await f.usage.beginOllamaUse("http://127.0.0.1:11434", SAFETY);
        await f.layer1.withDeferredOmlxUnloads(async () => { await f.query.classifyQueryBoundary(QUESTION); }, { wait: true });
        expect(f.usage.unloadOllamaModel).not.toHaveBeenCalled();
        expect(f.usage.ollamaUsers("http://127.0.0.1:11434", SAFETY)).toBe(1);
        f.usage.endOllamaUse("http://127.0.0.1:11434", SAFETY);
    });
    it("a read made outside a composite request is unloaded at once", async () => {
        const f = await modules();
        await f.query.classifyQueryBoundary(QUESTION);
        expect(vi.mocked(f.usage.unloadOllamaModel)).toHaveBeenCalledTimes(1);
    });
    it("a failing unload never changes the verdict", async () => {
        const f = await modules();
        vi.mocked(f.usage.unloadOllamaModel).mockRejectedValue(new Error("down"));
        await f.layer1.withDeferredOmlxUnloads(async () => { expect(await f.query.classifyQueryBoundary(QUESTION)).toBe("OBVIOUS_NOT_RESERVED"); }, { wait: true });
        expect(f.usage.ollamaUsers("http://127.0.0.1:11434", SAFETY)).toBe(0);
    });
    it.each(["omlx_resource_busy", "omlx_task_deadline_exceeded", "omlx_task_cancelled", "omlx_lease_unavailable", "omlx_provider_quarantined", "omlx_quarantine_state_unavailable"])(
        "a read whose device lease was refused (%s) sent nothing: it is no use, and nothing is unloaded for it", async reason => {
            const f = await modules();
            const { OmlxError } = await import("../../src/utils/omlxProvider.js");
            const { callLayer1 } = await import("../../src/utils/layer1.js");
            vi.mocked(callLayer1).mockRejectedValue(new OmlxError(reason));
            await f.layer1.withDeferredOmlxUnloads(async () => { await expect(f.query.classifyQueryBoundary(QUESTION)).rejects.toMatchObject({ reason }); }, { wait: true });
            expect(f.usage.unloadOllamaModel).not.toHaveBeenCalled();
            expect(f.usage.ollamaUsers("http://127.0.0.1:11434", SAFETY)).toBe(0);
        });
    it("a read that failed some other way may have reached the model: it ends as a read does, with its unload", async () => {
        const f = await modules();
        const { callLayer1 } = await import("../../src/utils/layer1.js");
        vi.mocked(callLayer1).mockRejectedValue(new Error("transport"));
        await f.layer1.withDeferredOmlxUnloads(async () => { await expect(f.query.classifyQueryBoundary(QUESTION)).rejects.toThrow("transport"); }, { wait: true });
        expect(vi.mocked(f.usage.unloadOllamaModel)).toHaveBeenCalledTimes(1);
        expect(f.usage.ollamaUsers("http://127.0.0.1:11434", SAFETY)).toBe(0);
    });
});
