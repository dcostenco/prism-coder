import { describe, expect, it, vi } from "vitest";
import { inspectOllamaCodingModels, selectedOllamaCodingModel } from "../../src/utils/ollamaCodingModels.js";
const id = "org/future:tag", GIB = 1024 ** 3, DIGEST = "ab12cd34ef56", KV4096 = 60 * 8 * 256 * 4096 * 2;
function fixture(overrides: Record<string, unknown> = {}, weightBytes = 12 * GIB, parameters = "", loaded = false) {
    const info = { "general.architecture": "example", "general.parameter_count": 26e9, "example.context_length": 32768,
        "example.block_count": 60, "example.embedding_length": 4096, "example.attention.head_count": 32, "example.attention.head_count_kv": 8, ...overrides };
    const fetcher = vi.fn(async (url: any, init?: RequestInit) => {
        const data = String(url).endsWith("/api/tags") ? { models: [{ name: id, size: weightBytes, digest: DIGEST }] }
            : String(url).endsWith("/api/ps") ? { models: loaded ? [{ name: id, size: 15 * GIB, size_vram: 13 * GIB, context_length: 4096 }] : [] }
            : { model_info: info, capabilities: ["completion", "thinking"], parameters };
        return new Response(JSON.stringify(data));
    });
    return { fetcher };
}
describe("an explicit Ollama model with no decision module on this device (local first)", () => {
    it("is checked against the ceiling with the catalogue alone: within it is accepted, above it refused", async () => {
        const { _setImportedDecisionModuleForTest } = await import("../../src/utils/decisionModule.js");
        const { unloadThinPolicy } = await import("../fixtures/thinPolicySynthetic.js");
        const { ensureSyntheticDecisions } = await import("../fixtures/syntheticDecisionModule.js");
        unloadThinPolicy("decision_module");
        _setImportedDecisionModuleForTest(null);
        try {
            const { fetcher } = fixture();   // 26e9 parameters
            await expect(selectedOllamaCodingModel("http://local", id, "27b", fetcher)).resolves.toMatchObject({ tag: id });
            await expect(selectedOllamaCodingModel("http://local", id, "9b", fixture().fetcher)).rejects.toThrow("ollama_model_ceiling");
        } finally { ensureSyntheticDecisions(); }
    });
});

describe("discovered Ollama coding models", () => {
    it("RH sizes KV memory for a requested continuation context without changing legacy defaults", async () => {
        const { fetcher } = fixture();
        const legacy = await selectedOllamaCodingModel("http://local", id, "27b", fetcher);
        const larger = await selectedOllamaCodingModel("http://local", id, "27b", fetcher, { requestedContextTokens: 32768 });
        expect(legacy.ctxTokens).toBe(4096); expect(larger.ctxTokens).toBe(32768);
        expect(larger.minFreeGb).toBeGreaterThan(legacy.minFreeGb);
        const sameBucket = await Promise.all([20000, 20080].map(requestedContextTokens =>
            selectedOllamaCodingModel("http://local", id, "27b", fetcher, { requestedContextTokens })));
        expect(sameBucket.map(choice => choice.ctxTokens)).toEqual([20480, 20480]);
        await expect(selectedOllamaCodingModel("http://local", id, "27b", fetcher, { requestedContextTokens: 32769 }))
            .rejects.toThrow("ollama_model_context_insufficient");
        expect(fetcher.mock.calls.every(([url]) => !String(url).endsWith("/api/chat"))).toBe(true);
    });
    it("discovers arbitrary IDs, weights and loaded memory without inference or pull calls", async () => {
        const { fetcher } = fixture({}, 12 * GIB, "", true);
        expect(await inspectOllamaCodingModels("http://local", fetcher)).toEqual([{ id, weightBytes: 12 * GIB, digest: DIGEST, loaded: true, loadedBytes: 15 * GIB, loadedVramBytes: 13 * GIB, contextTokens: 4096 }]);
        expect(fetcher.mock.calls.map(call => call[0])).toEqual(["http://local/api/tags", "http://local/api/ps"]);
        expect(fetcher.mock.calls.every(call => call[1]?.redirect === "error")).toBe(true);
    });
    it("derives context and RAM estimates from metadata, independent of model spelling", async () => {
        const { fetcher } = fixture();
        const model = await selectedOllamaCodingModel("http://local", id, "27b", fetcher);
        expect(model).toMatchObject({ tag: id, weightsGb: 12, ctxTokens: 4096, prefersThinking: true });
        expect(model.minFreeGb).toBeCloseTo((12 * GIB + KV4096 + 2 * GIB) / GIB, 6);
        expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual({ model: id });
    });
    it.each([undefined, NaN, 0, -1, "27B"])("does not infer parameter count from a name when metadata is %j", async count => {
        await expect(selectedOllamaCodingModel("http://local", id, "27b", fixture({ "general.parameter_count": count }).fetcher)).rejects.toThrow("ollama_model_metadata_incomplete");
    });
    it("enforces the caller/plan ceiling using reported parameter count", async () => {
        await expect(selectedOllamaCodingModel("http://local", id, "9b", fixture().fetcher)).rejects.toThrow("ollama_model_ceiling");
    });
    it.each([[27_432_406_640, '27b'], [9_241_705_984, '9b']] as const)("accepts nominal size %s within %s", async (params, ceiling) => {
        await expect(selectedOllamaCodingModel('http://local', id, ceiling, fixture({ 'general.parameter_count': params }).fetcher)).resolves.toMatchObject({ tag: id });
    });
    it('uses at least the configured context (num_ctx) and 4096, never above the native limit, also for a measured request', async () => {
        const ctx = async (parameters: string, requestedContextTokens?: number) => (await selectedOllamaCodingModel('http://local', id, '27b',
            fixture({}, 12 * GIB, parameters).fetcher, requestedContextTokens === undefined ? {} : { requestedContextTokens })).ctxTokens;
        expect(await ctx('num_ctx                        16384')).toBe(16384);
        expect(await ctx('num_ctx 65536')).toBe(32768);
        expect(await ctx('')).toBe(4096);
        expect(await ctx('num_ctx 2048')).toBe(4096);
        expect(await ctx('num_ctx 16384', 5000)).toBe(16384);
        expect(await ctx('num_ctx 16384', 20000)).toBe(20480);
    });
    it('has no parameter cap only when the caller says uncapped (the owner model at the top class); automatic choices stay capped', async () => {
        const big = () => fixture({ 'general.parameter_count': 70e9 }).fetcher;
        await expect(selectedOllamaCodingModel('http://local', id, '27b', big())).rejects.toThrow('ollama_model_ceiling');
        await expect(selectedOllamaCodingModel('http://local', id, '27b', big(), { uncapped: true })).resolves.toMatchObject({ tag: id });
        await expect(selectedOllamaCodingModel('http://local', id, 'unknown', big(), { uncapped: true })).rejects.toThrow('ollama_model_ceiling');
    });
    it('sizes a cold load by the measured footprint of the same build, else the whole file; a resident model needs only the reserve', async () => {
        const kv = KV4096, big = (loaded = false) => fixture({ 'general.parameter_count': 35e9 }, 34 * GIB, '', loaded).fetcher;
        const opts = { uncapped: true };
        expect((await selectedOllamaCodingModel('http://local', id, '27b', big(), opts)).minFreeGb).toBeCloseTo((34 * GIB + kv + 2 * GIB) / GIB, 6);
        expect((await selectedOllamaCodingModel('http://local', id, '27b', big(), { ...opts, measured: { digest: DIGEST, bytes: 12 * GIB } })).minFreeGb)
            .toBeCloseTo((12 * GIB + kv + 2 * GIB) / GIB, 6);
        expect((await selectedOllamaCodingModel('http://local', id, '27b', big(), { ...opts, measured: { digest: 'ffffffffffff', bytes: 12 * GIB } })).minFreeGb)
            .toBeCloseTo((34 * GIB + kv + 2 * GIB) / GIB, 6);
        const resident = await selectedOllamaCodingModel('http://local', id, '27b', big(true), opts);
        expect(resident.minFreeGb).toBe(2);
        expect(resident.measured).toEqual({ digest: DIGEST, bytes: 15 * GIB });
        // Loaded at a smaller context than this request needs: Ollama reloads it, so it is sized as a cold load.
        expect((await selectedOllamaCodingModel('http://local', id, '27b', big(true), { ...opts, requestedContextTokens: 8000 })).minFreeGb).toBeGreaterThan(34);
    });
    it("refuses unknown memory architecture instead of inventing a fit", async () => {
        await expect(selectedOllamaCodingModel("http://local", id, "27b", fixture({ "example.block_count": undefined }).fetcher)).rejects.toThrow("ollama_model_memory_unknown");
    });
    it('accounts for independently declared key/value head dimensions', async () => {
        const fetcher = fixture({ 'example.block_count': 36, 'example.embedding_length': 2560,
            'example.attention.key_length': 128, 'example.attention.value_length': 128 }, 2 * GIB).fetcher;
        const model = await selectedOllamaCodingModel('http://local', id, '27b', fetcher);
        expect(model.minFreeGb).toBeCloseTo(2 + (36 * 8 * 256 * 4096 * 2) / GIB + 2, 6);
    });
    it('refuses invalid explicit head dimensions rather than reverting to a smaller estimate', async () => {
        await expect(selectedOllamaCodingModel('http://local', id, '27b', fixture({ 'example.attention.key_length': 0 }).fetcher)).rejects.toThrow('ollama_model_memory_unknown');
    });
    it("requires exact installation, never resolves a similarly named tag", async () => {
        await expect(selectedOllamaCodingModel("http://local", "other/future:tag", "27b", fixture().fetcher)).rejects.toThrow("ollama_model_not_installed");
    });
    it("rejects malformed and duplicate inventories", async () => {
        const fetcher = async () => new Response(JSON.stringify({ models: [{ name: id }, { name: id }] }));
        await expect(inspectOllamaCodingModels("http://local", fetcher)).rejects.toThrow("ollama_model_inventory_invalid");
    });
});
