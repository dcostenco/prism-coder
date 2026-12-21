/**
 * The coder thinking route of the Local Coding dashboard (local_coding_thinking_v1).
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
const CHOICES = ["synthetic-router-one", "synthetic-router-two", "synthetic-router-three"];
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
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "thinking-router-")), "config.db"));
    // An empty home unless the test installs a server in it: this machine's own server must never decide a test.
    const home = await mkdtemp(join(tmpdir(), "thinking-router-home-"));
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

const KEY = "local_coding_thinking_v1";
const PATH = "/api/local-coding/thinking-preferences";
const SHIPPED = "fixture-coder:lg";   // a classifier the installer data qualifies (see the Ollama safety model route tests)

describe("POST /api/local-coding/thinking-preferences", () => {
    it("GET reports the choice, auto when nothing is saved", async () => {
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.read()).thinking).toEqual({ value: {}, invalid: false });
        expect((await f.post(PATH, { thinking: { coder: "off" }, revision: (await f.read()).revisions.thinking })).status).toBe(200);
        expect((await f.read()).thinking).toEqual({ value: { coder: "off" }, invalid: false });
    });
    it("saves the choice as its own record and leaves the v2 coding record untouched", async () => {
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.post(PATH, { thinking: { coder: "off" }, revision: (await f.read()).revisions.thinking })).status).toBe(200);
        expect(await raw(KEY)).toBe(JSON.stringify({ coder: "off" }));
        expect(await raw("local_coding_config_v2")).toBe(OLLAMA_ONLY);
    });
    it("refuses bad input with 400 and a stale revision with 409, and stores nothing", async () => {
        const f = await load({}, OLLAMA_ONLY);
        const revision = (await f.read()).revisions.thinking;
        for (const bad of [{ thinking: { coder: "sometimes" }, revision }, { thinking: { reviewer: "off" }, revision },
            { thinking: { coder: "off" }, revision, extra: 1 }, { revision }]) {
            expect((await f.post(PATH, bad)).status, JSON.stringify(bad)).toBe(400);
        }
        expect((await f.post(PATH, { thinking: { coder: "off" }, revision: "stale" })).status).toBe(409);
        expect(await raw(KEY)).toBe("<absent>");
    });
    it("refuses a save that names no choice, so a saved choice is never reset by accident", async () => {
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.post(PATH, { thinking: { coder: "off" }, revision: (await f.read()).revisions.thinking })).status).toBe(200);
        expect((await f.post(PATH, { thinking: {}, revision: (await f.read()).revisions.thinking })).status).toBe(400);
        expect(await raw(KEY)).toBe(JSON.stringify({ coder: "off" }));
    });
    it("a corrupt stored record is reported, reads as auto, and the next save repairs it", async () => {
        const f = await load({}, OLLAMA_ONLY);
        await storage.setSetting(KEY, "{not json");
        expect((await f.read()).thinking).toEqual({ value: {}, invalid: true });
        expect((await f.post(PATH, { thinking: { coder: "on" }, revision: (await f.read()).revisions.thinking })).status).toBe(200);
        expect((await f.read()).thinking).toEqual({ value: { coder: "on" }, invalid: false });
    });
    it("never fills the absent safety model, which a prepared host task is bound to", async () => {
        ollamaInventory = [{ id: SHIPPED, loaded: false }];
        const f = await load({}, OLLAMA_ONLY);
        expect((await f.post(PATH, { thinking: { coder: "off" }, revision: (await f.read()).revisions.thinking })).status).toBe(200);
        expect(await raw(keys.OLLAMA_CLASSIFIER_MODEL_KEY)).toBe("<absent>");
    });
});
