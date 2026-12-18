/** The production oMLX runtime marks each owned request with the keep-loaded setting of the model that request is served on:
 *  the primary its own, a fallback its own, the classifier read the classifier model's. Synthetic model names only. */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OmlxRequest } from "../../src/utils/omlxProvider.js";

vi.mock("../../src/utils/omlxOwned.js", async original => ({ ...await original<typeof import("../../src/utils/omlxOwned.js")>(), ownedOmlxGenerate: vi.fn() }));

const PRIMARY = "synthetic-primary", FALLBACK = "synthetic-fallback", CLASSIFIER = "synthetic-classifier", PINNED = "synthetic-pinned";
// One module graph for the file, so the mock and the settings store are the ones the handler uses.
vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "omlx-keep-flag-")), "config.db"));
const storage = await import("../../src/storage/configStorage.js");
const keys = await import("../../src/utils/localCodingTuning.js");
const owned = await import("../../src/utils/omlxOwned.js");
const handler = await import("../../src/tools/prismInferHandler.js");
const provider = await import("../../src/utils/omlxProvider.js");

const REQUEST: OmlxRequest = { messages: [{ role: "user", content: "hi" }], maxTokens: 8, timeoutMs: 1000 };
const target = (model: string) => provider.createOmlxTarget("http://127.0.0.1:8000/v1", model, 4096, "synthetic-key");
const keep = (record: unknown) => storage.setSetting(keys.LOCAL_CODING_KEEP_LOADED_KEY, typeof record === "string" ? record : JSON.stringify(record));
/** The request the server would be sent for a generation on this model. */
async function sentFor(model: string): Promise<OmlxRequest> {
    vi.mocked(owned.ownedOmlxGenerate).mockClear();
    await handler.productionInferDeps().omlx!.generate(target(model), REQUEST, new AbortController().signal);
    return vi.mocked(owned.ownedOmlxGenerate).mock.calls[0][1];
}
beforeEach(async () => {
    vi.mocked(owned.ownedOmlxGenerate).mockResolvedValue({ ok: true, text: "ok" });
    await keep("");
});
afterAll(() => { storage.closeConfigStorage(); vi.unstubAllEnvs(); });

describe("the keep-loaded flag follows the model actually served", () => {
    it("keep on: the request carries keepLoaded: true", async () => {
        await keep({ omlx: { [PRIMARY]: { keepLoaded: true } } });
        expect((await sentFor(PRIMARY)).keepLoaded).toBe(true);
    });
    it("keep off, or never set: the request carries nothing, and is the request it was given", async () => {
        expect(await sentFor(PRIMARY)).toBe(REQUEST);
        await keep({ omlx: { [PRIMARY]: { keepLoaded: true } } });
        const other = await sentFor(PINNED);
        expect(other).toBe(REQUEST);
        expect(other).not.toHaveProperty("keepLoaded");
    });
    it("after a fallback, the flag is the fallback's own setting, not the primary's", async () => {
        await keep({ omlx: { [PRIMARY]: { keepLoaded: true } } });
        expect((await sentFor(PRIMARY)).keepLoaded).toBe(true);
        expect(await sentFor(FALLBACK)).not.toHaveProperty("keepLoaded");
        await keep({ omlx: { [FALLBACK]: { keepLoaded: true } } });
        expect(await sentFor(PRIMARY)).not.toHaveProperty("keepLoaded");
        expect((await sentFor(FALLBACK)).keepLoaded).toBe(true);
    });
    it("the classifier read follows the classifier model's setting", async () => {
        await keep({ omlx: { [PRIMARY]: { keepLoaded: true } } });
        expect(await sentFor(CLASSIFIER)).not.toHaveProperty("keepLoaded");
        await keep({ omlx: { [CLASSIFIER]: { keepLoaded: true } } });
        expect((await sentFor(CLASSIFIER)).keepLoaded).toBe(true);
        expect(await sentFor(PRIMARY)).not.toHaveProperty("keepLoaded");
    });
    it("the Ollama namespace never marks an oMLX request", async () => {
        await keep({ ollama: { [PRIMARY]: { keepLoaded: true } } });
        expect(await sentFor(PRIMARY)).not.toHaveProperty("keepLoaded");
    });
    it("a record that cannot be read keeps nothing: no flag, and the generation still goes out", async () => {
        await keep("{not json");
        expect(await sentFor(PRIMARY)).not.toHaveProperty("keepLoaded");
        expect(owned.ownedOmlxGenerate).toHaveBeenCalledTimes(1);
    });
    it("the result of the generation is the provider's, untouched", async () => {
        vi.mocked(owned.ownedOmlxGenerate).mockResolvedValue({ ok: false, reason: "timeout" });
        await keep({ omlx: { [PRIMARY]: { keepLoaded: true } } });
        expect(await handler.productionInferDeps().omlx!.generate(target(PRIMARY), REQUEST, new AbortController().signal)).toEqual({ ok: false, reason: "timeout" });
    });
});
