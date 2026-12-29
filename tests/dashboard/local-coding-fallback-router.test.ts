/**
 * The fallback, tuning and classifier routes of the Local Coding dashboard.
 * Real settings storage in a temporary file, so "refused and changes nothing" is observed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const GIB = 1024 ** 3;
// A model the installer data qualifies as a safety classifier; the other synthetic models below are not.
const QUALIFIED = OMLX_CLASSIFIER_CATALOGUE()[0].id;
const PRIMARY = "synthetic-router-primary";
const CHOICE_ONE = "synthetic-router-one";
const CHOICE_TWO = "synthetic-router-two";
const CHOICE_THREE = "synthetic-router-three";
const CHOICES = [CHOICE_ONE, CHOICE_TWO, CHOICE_THREE];
const OLLAMA_ONLY = JSON.stringify({ backend: "ollama", source: "existing" });
const V2 = JSON.stringify({ backend: "omlx", source: "existing", models: { omlx: { coder: PRIMARY } } });
const servers: Server[] = [];
let storage: typeof import("../../src/storage/configStorage.js");
let keys: typeof import("../../src/utils/localCodingTuning.js");
let setup: typeof import("../../src/utils/omlxSetup.js");
let ollamaInventory: Array<{ id: string; loaded: boolean }> = [];
let inventory: Array<{ id: string; loaded: boolean; weightBytes?: number; contextTokens?: number }>;

async function load(env: Record<string, string | undefined> = {}, coding = V2, serverHome = false) {
    storage?.closeConfigStorage();
    vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "fallback-router-")), "config.db"));
    // An empty home unless the test installs a server in it: this machine's own server must never decide a test.
    const home = await mkdtemp(join(tmpdir(), "fallback-router-home-"));
    if (serverHome) {
        await mkdir(join(home, ".omlx", "models", "fixture-classifier-weights"), { recursive: true });
        await writeFile(join(home, ".omlx", "settings.json"), JSON.stringify({ auth: { api_key: "test-key" } }));
    }
    vi.stubEnv("HOME", home);
    await reloadThinPolicies();   // the shipped state again in the new modules (and home)
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    storage = await import("../../src/storage/configStorage.js");
    keys = await import("../../src/utils/localCodingTuning.js");
    setup = await import("../../src/utils/omlxSetup.js");
    await storage.setSetting("local_coding_config_v2", coding);
    const { handleLocalCodingRoutes } = await import("../../src/dashboard/localCodingRouter.js");
    const server = createServer((req, res) => {
        void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
            omlxModels: async () => inventory as never, ollamaModels: async () => ollamaInventory as never, availableMemory: () => 20 * GIB,
            setup: { status: async () => ({ supported: true, installed: false, memoryGB: 48, freeDiskGB: 100, requirements: { memoryGB: 32, freeDiskGB: 40 }, models: [], job: null, server: { connected: false, models: [] } }),
                install: vi.fn(), start: vi.fn() } as never,
            hostProfiles: async () => [], cloudStatus: async () => "unknown",
            inspect: async () => { throw new Error("offline"); },
        }).then(handled => { if (!handled) { res.writeHead(404); res.end(); } });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const post = (path: string, body: unknown, origin = base) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const read = async () => (await fetch(base + "/api/local-coding")).json() as Promise<any>;
    return { base, post, read };
}
const raw = (key: string) => storage.getSetting(key, "<absent>", { fresh: true });
beforeEach(() => {
    ollamaInventory = [];
    inventory = [PRIMARY, ...CHOICES].map(id => ({ id, loaded: false, weightBytes: 4 * GIB, contextTokens: 32_768 }));
});
afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    storage?.closeConfigStorage(); vi.unstubAllEnvs();
});

describe("GET /api/local-coding carries the new records", () => {
    it("never writes: with registered models and no saved choice, the page reads it as unset and the revision holds", async () => {
        const f = await load({}, V2, true);
        const first = await f.read();
        expect(first).toMatchObject({ requiredClassifier: null, classifier: { saved: null, reason: "omlx_classifier_not_configured" } });
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
        expect((await f.read()).revision).toBe(first.revision);
    });
    it("a save fills the absent choice afterwards, and the page then reads it", async () => {
        inventory.push({ id: QUALIFIED, loaded: false, weightBytes: 9 * GIB, contextTokens: 32_768 });
        const f = await load({}, V2, true);
        const revision = (await f.read()).revisions.tuning;
        expect((await f.post("/api/local-coding/tuning-preferences", { tuning: { maxFallbacks: 2 }, revision })).status).toBe(200);
        // The only registered model that is qualified in data, however large; the smaller unqualified ones are never chosen.
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe(QUALIFIED);
        expect((await f.read()).classifier).toMatchObject({ saved: QUALIFIED, unavailable: false });
    });
    it("an image save leaves the coding versions, even where a later save would fill the safety model", async () => {
        inventory.push({ id: QUALIFIED, loaded: false, weightBytes: 9 * GIB, contextTokens: 32_768 });
        const f = await load({}, V2, true);
        const before = await f.read();
        const saved = await (await f.post("/api/local-coding/image-preferences", { backend: "omlx", models: { omlx: "synthetic-vision" } })).json();
        expect(saved).toEqual({ saved: true, selectionApplied: false });
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
        const after = await f.read();
        expect(after.revision).not.toBe(before.revision);
        expect(after.revisions).toEqual(before.revisions);
        expect((await f.post("/api/local-coding/tuning-preferences", { tuning: { maxFallbacks: 2 }, revision: before.revisions.tuning })).status).toBe(200);
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe(QUALIFIED);
    });
    it("a save with registered models but none qualified as a classifier leaves it unset, whatever their size", async () => {
        const f = await load();
        expect((await f.post("/api/local-coding/tuning-preferences", { tuning: { maxFallbacks: 2 }, revision: (await f.read()).revisions.tuning })).status).toBe(200);
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
    });
    it("reports the lists, the tuning with its bounds, and the classifier choice", async () => {
        const f = await load();
        await storage.setSetting(keys.LOCAL_CODING_FALLBACKS_KEY, JSON.stringify({ omlx: { coder: [CHOICE_TWO, CHOICE_ONE] } }));
        const data = await f.read();
        expect(data.fallbacks).toMatchObject({ value: { coder: [CHOICE_TWO, CHOICE_ONE] }, invalid: false, limit: 3, primaries: { coder: PRIMARY } });
        expect(data.tuning).toMatchObject({ value: keys.LOCAL_CODING_TUNING_DEFAULTS, bounds: keys.LOCAL_CODING_TUNING_BOUNDS, reserveFloorBytes: 2 * GIB, invalid: false });
        expect(data.classifier).toMatchObject({ locked: null, registered: [PRIMARY, ...CHOICES], qualified: [QUALIFIED] });
        expect(JSON.stringify(data.classifier)).not.toContain("catalogue");
        expect(data.discovered.omlx).toHaveLength(4);
    });
    it("stays usable with a corrupt stored value and says which one", async () => {
        const f = await load();
        await storage.setSetting(keys.LOCAL_CODING_FALLBACKS_KEY, "{broken");
        await storage.setSetting(keys.LOCAL_CODING_TUNING_KEY, "{broken");
        const data = await f.read();
        expect(data.fallbacks).toMatchObject({ value: {}, invalid: true });
        expect(data.tuning).toMatchObject({ invalid: true, value: keys.LOCAL_CODING_TUNING_DEFAULTS });
        expect(data.canManage).toBe(true);
    });
    it("names the unset classifier instead of an invalid one", async () => {
        const f = await load();
        await storage.setSetting("local_coding_config_v2", JSON.stringify({ backend: "ollama", source: "existing" }));
        const data = await f.read();
        expect(data).toMatchObject({ requiredClassifier: null, classifier: { reason: "omlx_classifier_not_configured" } });
        expect(data.classifierError).toContain("No oMLX safety model is selected");
    });
});

describe("POST /api/local-coding/fallback-preferences", () => {
    it("saves, keeps the order, and moves the revision", async () => {
        const f = await load();
        const before = (await f.read()).revisions.fallbacks;
        const reply = await f.post("/api/local-coding/fallback-preferences", { fallbacks: { omlx: { coder: [CHOICE_THREE, CHOICE_ONE], reviewer: [CHOICE_TWO] } }, revision: before });
        expect(reply.status).toBe(200);
        expect(JSON.parse(await raw(keys.LOCAL_CODING_FALLBACKS_KEY))).toEqual({ omlx: { coder: [CHOICE_THREE, CHOICE_ONE], reviewer: [CHOICE_TWO] } });
        expect(await raw("local_coding_config_v2")).toBe(V2);
        expect((await f.read()).revisions.fallbacks).not.toBe(before);
        expect((await f.read()).fallbacks.value.coder).toEqual([CHOICE_THREE, CHOICE_ONE]);
    });
    it("answers a stale revision with 409 and changes nothing", async () => {
        const f = await load();
        const stale = (await f.read()).revisions.fallbacks;
        await storage.setSetting(keys.LOCAL_CODING_FALLBACKS_KEY, "{}");
        const reply = await f.post("/api/local-coding/fallback-preferences", { fallbacks: { omlx: { coder: [CHOICE_ONE] } }, revision: stale });
        expect(reply.status).toBe(409);
        expect(await raw(keys.LOCAL_CODING_FALLBACKS_KEY)).toBe("{}");
    });
    it("an unrelated record saved meanwhile does not conflict: the save is validated against it", async () => {
        const f = await load();
        const page = (await f.read()).revisions.fallbacks;
        await storage.setSetting(keys.LOCAL_CODING_TUNING_KEY, '{"maxFallbacks":2}');
        await storage.setSetting(keys.OMLX_CLASSIFIER_MODEL_KEY, CHOICE_TWO);
        const reply = await f.post("/api/local-coding/fallback-preferences", { fallbacks: { omlx: { coder: [CHOICE_ONE] } }, revision: page });
        expect(reply.status).toBe(200);
        expect(JSON.parse(await raw(keys.LOCAL_CODING_FALLBACKS_KEY))).toEqual({ omlx: { coder: [CHOICE_ONE] } });
    });
    it.each([
        ["an unknown top-level key", { fallbacks: { omlx: { coder: [CHOICE_ONE] } }, revision: "r", extra: true }],
        ["a missing fallbacks field", { revision: "r" }],
        ["an unknown backend inside", { fallbacks: { ollama: { coder: [CHOICE_ONE] } }, revision: "r" }],
        ["an unknown role inside", { fallbacks: { omlx: { router: [CHOICE_ONE] } }, revision: "r" }],
        ["a model the server does not list", { fallbacks: { omlx: { coder: ["synthetic-unlisted"] } }, revision: "r" }],
        ["a bare array", [CHOICE_ONE]],
    ])("refuses %s with 400 and changes nothing", async (_name, body) => {
        const f = await load();
        const revision = (await f.read()).revisions.fallbacks;
        const payload = Array.isArray(body) ? body : { ...body, ...("revision" in body ? { revision } : {}) };
        const reply = await f.post("/api/local-coding/fallback-preferences", payload);
        expect(reply.status).toBe(400);
        expect(await raw(keys.LOCAL_CODING_FALLBACKS_KEY)).toBe("<absent>");
    });
    it("refuses a model whose size or context the server does not report", async () => {
        const f = await load();
        inventory = [{ id: CHOICE_ONE, loaded: false, weightBytes: 4 * GIB }, { id: CHOICE_TWO, loaded: false, contextTokens: 8192 }];
        for (const model of [CHOICE_ONE, CHOICE_TWO]) {
            const reply = await f.post("/api/local-coding/fallback-preferences", { fallbacks: { omlx: { coder: [model] } }, revision: (await f.read()).revisions.fallbacks });
            expect(reply.status).toBe(400);
        }
        expect(await raw(keys.LOCAL_CODING_FALLBACKS_KEY)).toBe("<absent>");
    });
    it("takes the worst-case list: 16 maximum-length IDs fit the body cap that 4 KiB would not", async () => {
        const f = await load();
        const long = (n: number) => String(n).padStart(2, "a") + "x".repeat(254);
        inventory = Array.from({ length: 16 }, (_, index) => ({ id: long(index), loaded: false, weightBytes: GIB, contextTokens: 8192 }));
        await storage.setSetting(keys.LOCAL_CODING_TUNING_KEY, '{"maxFallbacks":8}');
        const lists = { coder: inventory.slice(0, 8).map(model => model.id), reviewer: inventory.slice(8).map(model => model.id) };
        const body = { fallbacks: { omlx: lists }, revision: (await f.read()).revisions.fallbacks };
        expect(JSON.stringify(body).length).toBeGreaterThan(4096);
        expect((await f.post("/api/local-coding/fallback-preferences", body)).status).toBe(200);
        expect(JSON.parse(await raw(keys.LOCAL_CODING_FALLBACKS_KEY)).omlx.coder).toHaveLength(8);
        const oversized = await f.post("/api/local-coding/fallback-preferences", JSON.stringify({ fallbacks: { omlx: { coder: [] } }, revision: "x".repeat(20_000) }));
        expect(oversized.status).toBe(400);
    });
    it("is refused from another origin", async () => {
        const f = await load();
        const reply = await f.post("/api/local-coding/fallback-preferences", { fallbacks: {}, revision: "r" }, "https://untrusted.invalid");
        expect(reply.status).toBe(403);
    });
});

describe("POST /api/local-coding/tuning-preferences", () => {
    it("saves what was chosen and moves the revision", async () => {
        const f = await load();
        const revision = (await f.read()).revisions.tuning;
        expect((await f.post("/api/local-coding/tuning-preferences", { tuning: { maxFallbacks: 2, reserveBytes: 4 * GIB }, revision })).status).toBe(200);
        expect((await f.read()).tuning.value).toMatchObject({ maxFallbacks: 2, reserveBytes: 4 * GIB });
        expect(await raw("local_coding_config_v2")).toBe(V2);
    });
    it.each([
        ["an unknown key", { tuning: { nope: 1 } }], ["a value out of bounds", { tuning: { primaryRetryCount: 99 } }],
        ["a reserve under its floor", { tuning: { reserveBytes: GIB } }], ["an extra top-level key", { tuning: {}, extra: 1 }],
    ])("refuses %s and changes nothing", async (_name, body) => {
        const f = await load();
        const reply = await f.post("/api/local-coding/tuning-preferences", { ...body, revision: (await f.read()).revisions.tuning });
        expect(reply.status).toBe(400);
        expect(await raw(keys.LOCAL_CODING_TUNING_KEY)).toBe("<absent>");
    });
    it("answers a stale revision with 409", async () => {
        const f = await load();
        const stale = (await f.read()).revisions.tuning;
        await storage.setSetting(keys.LOCAL_CODING_TUNING_KEY, '{"maxFallbacks":2}');
        expect((await f.post("/api/local-coding/tuning-preferences", { tuning: {}, revision: stale })).status).toBe(409);
    });
});

describe("POST /api/local-coding/classifier-preference", () => {
    it("saves any registered model; the installer catalogue is not needed", async () => {
        const f = await load({}, OLLAMA_ONLY);
        const id = CHOICE_TWO;
        expect(setup.OMLX_CLASSIFIER_CATALOGUE().map(model => model.id)).not.toContain(id);
        expect((await f.post("/api/local-coding/classifier-preference", { model: id, revision: (await f.read()).revisions.classifier })).status).toBe(200);
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe(id);
        expect((await f.read()).classifier).toMatchObject({ saved: id, effective: id });
    });
    it("answers an unregistered ID with 400 (invalid input), never 409, and changes nothing", async () => {
        const f = await load({}, OLLAMA_ONLY);
        for (const model of ["synthetic-outside", "", 7, null]) {
            const reply = await f.post("/api/local-coding/classifier-preference", { model, revision: (await f.read()).revisions.classifier });
            expect(reply.status).toBe(400);
        }
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
    });
    it("reports a saved model the server no longer lists as unavailable, and keeps it", async () => {
        const f = await load({}, OLLAMA_ONLY);
        await storage.setSetting(keys.OMLX_CLASSIFIER_MODEL_KEY, "synthetic-router-gone");
        expect((await f.read()).classifier).toMatchObject({ saved: "synthetic-router-gone", unavailable: true, registered: [PRIMARY, ...CHOICES] });
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe("synthetic-router-gone");
    });
    it("keeps 409 for a stale revision", async () => {
        const f = await load({}, OLLAMA_ONLY);
        const stale = (await f.read()).revisions.classifier;
        await storage.setSetting(keys.OMLX_CLASSIFIER_MODEL_KEY, CHOICE_TWO);
        expect((await f.post("/api/local-coding/classifier-preference", { model: CHOICE_ONE, revision: stale })).status).toBe(409);
    });
    it("refuses a direct post under an environment override, even with a registered ID, and changes nothing", async () => {
        const f = await load({ PRISM_OMLX_CLASSIFIER_MODEL: "synthetic-env-classifier" }, OLLAMA_ONLY);
        const data = await f.read();
        expect(data.classifier).toMatchObject({ locked: "environment", effective: "synthetic-env-classifier" });
        const reply = await f.post("/api/local-coding/classifier-preference", { model: CHOICE_ONE, revision: data.revisions.classifier });
        expect(reply.status).toBe(409);
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
    });
    it("refuses a direct post under an operator policy, and changes nothing", async () => {
        const f = await load({ PRISM_OMLX_CLASSIFIER_POLICY_FILE: "/nonexistent/policy.txt", PRISM_OMLX_CLASSIFIER_POLICY_SHA256: "0".repeat(64) }, OLLAMA_ONLY);
        const data = await f.read();
        expect(data.classifier.locked).toBe("policy");
        expect((await f.post("/api/local-coding/classifier-preference", { model: CHOICE_ONE, revision: data.revisions.classifier })).status).toBe(409);
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
    });
    it("refuses an extra field", async () => {
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.post("/api/local-coding/classifier-preference", { model: CHOICE_ONE, revision: (await f.read()).revisions.classifier, extra: 1 })).status).toBe(400);
    });
});

describe("the keep-loaded route, Ollama side", () => {
    it("reports and saves the Ollama models under their own namespace, refusing one that is not installed", async () => {
        ollamaInventory = [{ id: "synthetic-ollama-a-7b", loaded: false }];
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.read()).keepLoaded).toMatchObject({ value: {}, ollama: {} });
        expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { ollama: { "synthetic-not-installed-1b": { keepLoaded: true } } }, revision: (await f.read()).revisions.keepLoaded })).status).toBe(400);
        expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { ollama: { "synthetic-ollama-a-7b": { keepLoaded: true } } }, revision: (await f.read()).revisions.keepLoaded })).status).toBe(200);
        expect((await f.read()).keepLoaded).toMatchObject({ value: {}, ollama: { "synthetic-ollama-a-7b": { keepLoaded: true } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY))).toEqual({ ollama: { "synthetic-ollama-a-7b": { keepLoaded: true } } });
    });
});

describe("the keep-loaded route", () => {
    it("reports the default (off) and the limit, then saves, merges and reloads through the route", async () => {
        const f = await load();
        const first = await f.read();
        expect(first.keepLoaded).toEqual({ value: {}, ollama: {}, invalid: false, default: false, limit: keys.LOCAL_CODING_KEEP_LOADED_STORED_MAX });
        const reply = await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { omlx: { [PRIMARY]: { keepLoaded: true } } }, revision: first.revisions.keepLoaded });
        expect(reply.status).toBe(200);
        const second = await f.read();
        expect(second.keepLoaded.value).toEqual({ [PRIMARY]: { keepLoaded: true } });
        expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { omlx: { [CHOICE_ONE]: { keepLoaded: true } } }, revision: second.revisions.keepLoaded })).status).toBe(200);
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY))).toEqual({ omlx: { [PRIMARY]: { keepLoaded: true }, [CHOICE_ONE]: { keepLoaded: true } } });
        const third = await f.read();
        expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { omlx: { [PRIMARY]: { keepLoaded: false } } }, revision: third.revisions.keepLoaded })).status).toBe(200);
        expect((await f.read()).keepLoaded.value).toEqual({ [CHOICE_ONE]: { keepLoaded: true } });
    });
    it("refuses an invalid body, a stale revision, a foreign origin and extra fields, and writes nothing", async () => {
        const f = await load();
        const { revision } = await f.read();
        for (const bad of [{ omlx: { "bad id": { keepLoaded: true } } }, { omlx: { "synthetic-router-never-listed": { keepLoaded: true } } }, { omlx: { [PRIMARY]: { keepLoaded: "yes" } } }, { omlx: { [PRIMARY]: true } }]) {
            expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: bad, revision })).status).toBe(400);
        }
        expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { omlx: {} }, revision: "stale" })).status).toBe(409);
        expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { omlx: {} }, revision, extra: 1 })).status).toBe(400);
        expect((await f.post("/api/local-coding/keep-loaded-preferences", { keepLoaded: { omlx: {} }, revision }, "https://untrusted.invalid")).status).toBe(403);
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("<absent>");
    });
});

describe("the Ollama safety model route", () => {
    const SHIPPED = "fixture-coder:lg", OTHER = "synthetic-owner-picked-7b";
    it("reports the installed models, the data that qualifies, and whether a saved one is unavailable", async () => {
        ollamaInventory = [{ id: OTHER, loaded: false }, { id: SHIPPED, loaded: false }];
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.read()).ollamaClassifier).toEqual({ saved: null, invalid: false, registered: [OTHER, SHIPPED], qualified: [SHIPPED],
            install: "ollama pull fixture-registry/fixture-coder:lg", unavailable: false });
        await storage.setSetting(keys.OLLAMA_CLASSIFIER_MODEL_KEY, "synthetic-gone-1b");
        expect((await f.read()).ollamaClassifier).toMatchObject({ saved: "synthetic-gone-1b", unavailable: true });
    });
    it("saves any installed model, and refuses one that is not installed with 400", async () => {
        ollamaInventory = [{ id: OTHER, loaded: false }];
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.post("/api/local-coding/ollama-classifier-preference", { model: "synthetic-not-installed-1b", revision: (await f.read()).revisions.ollamaClassifier })).status).toBe(400);
        expect(await raw(keys.OLLAMA_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
        expect((await f.post("/api/local-coding/ollama-classifier-preference", { model: OTHER, revision: (await f.read()).revisions.ollamaClassifier })).status).toBe(200);
        expect(await raw(keys.OLLAMA_CLASSIFIER_MODEL_KEY)).toBe(OTHER);
        expect((await f.post("/api/local-coding/ollama-classifier-preference", { model: OTHER, revision: "stale" })).status).toBe(409);
    });
    it("a save fills the absent choice once with the installed shipped classifier, and never over a choice", async () => {
        ollamaInventory = [{ id: SHIPPED, loaded: false }, { id: OTHER, loaded: false }];
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.post("/api/local-coding/tuning-preferences", { tuning: { maxFallbacks: 2 }, revision: (await f.read()).revisions.tuning })).status).toBe(200);
        expect(await raw(keys.OLLAMA_CLASSIFIER_MODEL_KEY)).toBe(SHIPPED);
        await f.post("/api/local-coding/ollama-classifier-preference", { model: OTHER, revision: (await f.read()).revisions.ollamaClassifier });
        await f.post("/api/local-coding/tuning-preferences", { tuning: { maxFallbacks: 3 }, revision: (await f.read()).revisions.tuning });
        expect(await raw(keys.OLLAMA_CLASSIFIER_MODEL_KEY)).toBe(OTHER);
    });
});

describe("the page derives everything from one snapshot", () => {
    it.each([
        ["a valid environment override", { PRISM_OMLX_CLASSIFIER_MODEL: CHOICE_THREE }, CHOICE_ONE, { effective: CHOICE_THREE, locked: "environment" }],
        ["an invalid environment override, never the saved model", { PRISM_OMLX_CLASSIFIER_MODEL: "not a model id" }, CHOICE_ONE,
            { effective: null, locked: "environment", reason: "omlx_classifier_model_invalid", unavailable: false }],
        ["an operator policy with a saved model", { PRISM_OMLX_CLASSIFIER_POLICY_FILE: "/nonexistent/policy.txt", PRISM_OMLX_CLASSIFIER_POLICY_SHA256: "0".repeat(64) }, CHOICE_ONE,
            { effective: CHOICE_ONE, locked: "policy" }],
        ["an operator policy without a saved model: policy supplies none", { PRISM_OMLX_CLASSIFIER_POLICY_FILE: "/nonexistent/policy.txt", PRISM_OMLX_CLASSIFIER_POLICY_SHA256: "0".repeat(64) }, undefined,
            { effective: null, locked: "policy", reason: "omlx_classifier_not_configured" }],
        ["a malformed saved value", {}, "not a model id", { effective: null, locked: null, reason: "omlx_classifier_not_configured", unavailable: false }],
        ["a saved model the server no longer lists", {}, "synthetic-gone-classifier", { effective: "synthetic-gone-classifier", locked: null, unavailable: true }],
    ])("the effective classifier with %s", async (_name, env, saved, expected) => {
        const f = await load(env as Record<string, string>, OLLAMA_ONLY);
        if (saved !== undefined) await storage.setSetting(keys.OMLX_CLASSIFIER_MODEL_KEY, saved);
        const data = await f.read();
        expect(data.classifier).toMatchObject({ ...expected, saved: saved ?? null });
        expect(data.requiredClassifier).toBe(expected.effective);
        if (expected.effective === null) expect(data.classifierError).toBeTruthy();
        expect(await raw(keys.OMLX_CLASSIFIER_MODEL_KEY)).toBe(saved ?? "<absent>");
    });
    it("the fallback primaries come from the role's oMLX assignment, else the saved coding model", async () => {
        const f = await load();
        await storage.setSetting("execution_roles_v1", JSON.stringify({ coder: { runtime: "omlx", model: CHOICE_TWO } }));
        const data = await f.read();
        expect(data.fallbacks.primaries).toEqual({ coder: CHOICE_TWO, reviewer: null });
        expect(Object.keys(data.revisions).sort()).toEqual(["classifier", "fallbacks", "keepLoaded", "models", "ollamaClassifier", "roles", "taskHosts", "thinking", "tuning"]);
    });
    it("a valid backend override stays reported when preference resolution fails", async () => {
        const f = await load({ PRISM_LOCAL_CODING_BACKEND: "omlx" }, JSON.stringify({ backend: "ollama", source: "existing", models: { ollama: { coder: "exact:tag" } } }));
        const data = await f.read();
        expect(data.preferenceError).toBeTruthy();
        expect(data.preference).toMatchObject({ saved: "ollama", envOverride: "omlx" });
    });
});
