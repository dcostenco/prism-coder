/**
 * The local AI panel as a user has it: the real page script in JSDOM, the real dashboard router and a real (temporary)
 * settings store. Only the model servers are synthetic. Every request passes through gates, so a test decides the order
 * in which requests reach the server and replies reach the page.
 */
import { createServer, type Server } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { JSDOM } from "jsdom";
import { reloadThinPolicies } from "./thinPolicySynthetic.js";

export const GIB = 1024 ** 3;
export const PRIMARY = "synthetic-panel-primary";
export const MODELS = ["synthetic-panel-one", "synthetic-panel-two", "synthetic-panel-three", "synthetic-panel-four"];
export const OLLAMA = ["synthetic-ollama-one:7b", "synthetic-ollama-two:3b"];
export const CODING = { backend: "omlx", source: "existing", models: { omlx: { coder: PRIMARY } } };

interface Gate { when: "before" | "after"; matches: (path: string, method: string) => boolean; arrived: () => void; open: Promise<void> }
const servers: Server[] = [], windows: JSDOM[] = [];
let closeStorage: (() => void) | undefined;
export async function closePanels() {
    windows.splice(0).forEach(dom => dom.window.close());
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
    closeStorage?.(); vi.unstubAllEnvs();
}

export async function openPanel(options: { env?: Record<string, string>; stored?: Record<string, unknown>; coding?: unknown } = {}) {
    closeStorage?.(); vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "local-panel-")), "config.db"));
    vi.stubEnv("HOME", await mkdtemp(join(tmpdir(), "local-panel-home-")));   // this machine's own servers never decide a test
    await reloadThinPolicies();
    for (const [name, value] of Object.entries(options.env ?? {})) vi.stubEnv(name, value);
    const storage = await import("../../src/storage/configStorage.js"), keys = await import("../../src/utils/localCodingTuning.js");
    const setup = await import("../../src/utils/omlxSetup.js"), { ollamaCatalogueTags } = await import("../../src/utils/ollamaCatalogue.js");
    const { handleLocalCodingRoutes } = await import("../../src/dashboard/localCodingRouter.js");
    const { localCodingPanelHTML, localCodingScript } = await import("../../src/dashboard/localCodingUI.js");
    closeStorage = storage.closeConfigStorage;
    const KEYS = { models: "local_coding_config_v2", roles: "execution_roles_v1", fallbacks: keys.LOCAL_CODING_FALLBACKS_KEY, keepLoaded: keys.LOCAL_CODING_KEEP_LOADED_KEY,
        tuning: keys.LOCAL_CODING_TUNING_KEY, classifier: keys.OMLX_CLASSIFIER_MODEL_KEY, ollamaClassifier: keys.OLLAMA_CLASSIFIER_MODEL_KEY,
        thinking: "local_coding_thinking_v1" };
    type Section = keyof typeof KEYS;
    /** A write by another tab or process: straight to the store. */
    const store = (section: Section, value: unknown) => storage.setSetting(KEYS[section], typeof value === "string" ? value : JSON.stringify(value));
    const raw = async (section: Section) => { const text = await storage.getSetting(KEYS[section], "<absent>", { fresh: true }); try { return JSON.parse(text); } catch { return text; } };
    await store("models", options.coding ?? CODING);
    for (const [section, value] of Object.entries(options.stored ?? {})) await store(section as Section, value);

    const known = (id: string) => ({ id, loaded: false, weightBytes: 6 * GIB, contextTokens: 32_768 });
    const world = { omlx: [PRIMARY, ...MODELS].map(known) as any[] | Error, ollama: OLLAMA.map(id => ({ id, loaded: false })) as any[] | Error,
        /** Awaited inside every oMLX inventory read (a save's validation, a fill's discovery, or the page's own read). */
        duringOmlxInventory: undefined as undefined | (() => Promise<void>),
        /** A connection whose preview fails. */
        unreachableSource: undefined as undefined | string };
    const list = async (models: any[] | Error) => { if (models instanceof Error) throw models; return models; };
    const server = createServer((req, res) => {
        void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
            omlxModels: async () => { const models = world.omlx; await world.duringOmlxInventory?.(); return list(models); }, ollamaModels: async () => list(world.ollama),
            omlxImageModels: async () => [{ id: "synthetic-vision", capability: { vision: true, source: "synthetic" } }], omlxImageInput: async () => ({ state: "not_selected" }), ollamaImageModels: async () => [],
            availableMemory: () => 20 * GIB, hostProfiles: async () => [], cloudStatus: async () => "entitled",
            setup: { status: async () => ({ supported: true, installed: true, memoryGB: 48, freeDiskGB: 100, requirements: { memoryGB: 32, freeDiskGB: 40 }, models: [], job: null, server: { connected: true, owned: true, models: [] } }), install: vi.fn(), start: vi.fn() },
            inspect: async () => ({ url: "http://127.0.0.1:8127/v1", advertised_models: world.omlx instanceof Error ? [] : world.omlx.map(model => model.id) }), connectionControl: async () => true, configuredModel: async () => undefined,
            inspectSource: async (source: string) => { if (source === world.unreachableSource) throw new Error("offline"); return { source, connected: true, control: true, models: [PRIMARY, ...MODELS], adminUrl: "http://127.0.0.1:8127/admin", version: "1" }; },
        } as never).then(handled => { if (!handled) { res.writeHead(404); res.end("{}"); } });
    });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;

    const dom = new JSDOM(localCodingPanelHTML(), { url: base, runScripts: "dangerously" }); windows.push(dom);
    const w = dom.window as any, doc = dom.window.document;
    const posts: Array<{ path: string; body: any; status?: number }> = [], gates: Gate[] = [], pending = new Set<Promise<unknown>>();
    let failNextRead = false;
    async function passGate(when: Gate["when"], path: string, method: string) {
        const index = gates.findIndex(gate => gate.when === when && gate.matches(path, method));
        if (index < 0) return;
        const [gate] = gates.splice(index, 1); gate.arrived(); await gate.open;
    }
    w.fetch = (url: string, init: any = {}) => {
        const path = String(url).replace("/api/local-coding", ""), method = init.method ?? "GET";
        const post = method === "POST" ? { path, body: JSON.parse(init.body) } as (typeof posts)[number] : undefined;
        if (post) posts.push(post);
        const reply = (async () => {
            const fail = !post && path === "" && failNextRead; if (fail) failNextRead = false;
            await passGate("before", path, method);
            if (fail) throw new TypeError("connection lost");
            const response = await fetch(base + url, { method, body: init.body, headers: { ...init.headers, Origin: base } }), text = await response.text();
            if (post) post.status = response.status;
            await passGate("after", path, method);
            return { ok: response.ok, status: response.status, json: async () => JSON.parse(text) };
        })();
        pending.add(reply); reply.then(() => pending.delete(reply), () => pending.delete(reply));
        return reply;
    };
    dom.window.eval(localCodingScript());
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    /** Everything started has been answered and applied, except what a closed gate holds. */
    async function idle() { do { await Promise.allSettled([...pending]); await tick(); await tick(); } while (pending.size); }
    /** Holds the next matching request before it reaches the server, or its reply before it reaches the page. */
    function hold(when: Gate["when"], path: string, method = "POST") {
        let arrived!: () => void, release!: () => void;
        const reached = new Promise<void>(resolve => { arrived = resolve; }), open = new Promise<void>(resolve => { release = resolve; });
        gates.push({ when, matches: (p, m) => p === path && m === method, arrived, open });
        return { reached: async () => { await reached; await tick(); }, release: async () => { release(); await tick(); await tick(); } };
    }
    const el = <T extends HTMLElement = HTMLInputElement>(id: string) => { const found = doc.getElementById(id); if (!found) throw new Error("no element " + id); return found as unknown as T; };
    const fire = (target: Element, type: string) => target.dispatchEvent(new w.Event(type, { bubbles: true }));
    const SAVE: Record<Section, string> = { models: "local-coding-save", roles: "execution-role-save", fallbacks: "local-fallback-save", keepLoaded: "local-keep-loaded-save",
        tuning: "local-tuning-save", classifier: "local-classifier-save", ollamaClassifier: "local-ollama-classifier-save", thinking: "local-coder-thinking-save" };
    const STATUS: Record<Section, string> = { models: "local-coding-save-status", roles: "execution-role-status", fallbacks: "local-fallback-status", keepLoaded: "local-keep-loaded-status",
        tuning: "local-tuning-status", classifier: "local-classifier-status", ollamaClassifier: "local-ollama-classifier-status", thinking: "local-coder-thinking-status" };
    const button = (text: string) => { const found = [...doc.querySelectorAll("button")].find(item => item.textContent === text); if (!found) throw new Error("no button " + text); return found; };
    const box = (id: string, backend = "omlx") => { const found = [...doc.querySelectorAll<HTMLInputElement>("#local-keep-loaded-form input[type=checkbox]")]
        .find(item => item.getAttribute("data-model") === id && item.getAttribute("data-backend") === backend); if (!found) throw new Error("no checkbox " + backend + " " + id); return found; };
    const panel = { w, doc, el, posts, world, store, raw, idle, hold, box, button, qualified: setup.OMLX_CLASSIFIER_CATALOGUE()[0].id, qualifiedOllama: ollamaCatalogueTags("classifier")[0], storage,
        failNextRead: () => { failNextRead = true; },
        type: (id: string, value: string) => { el(id).value = value; fire(el(id), "input"); },
        choose: (id: string, value: string) => { el(id).value = value; if (el(id).value !== value) throw new Error(id + " does not offer " + value); fire(el(id), "change"); },
        /** An automatic read (polling, or reopening the tab). */
        poll: async () => { w.loadLocalCoding(); await idle(); },
        status: (section: Section) => el(STATUS[section]).textContent!, saveButton: (section: Section) => el(SAVE[section]) as unknown as HTMLButtonElement,
        /** Clicks Save without waiting; the click must start exactly one request, or none when `sends` is false. */
        click: (section: Section, sends = true) => { const before = posts.length; el(SAVE[section]).click(); if (posts.length - before !== (sends ? 1 : 0)) throw new Error(section + " save sent " + (posts.length - before)); return posts[posts.length - 1]; },
        save: async (section: Section) => { const post = panel.click(section); await idle(); return post; },
        fallbacks: (role: string) => [...doc.querySelectorAll(`#local-fallback-${role}-list li`)].map(item => item.firstElementChild!.textContent),
        addFallback: (role: string, id: string) => { panel.choose(`local-fallback-${role}-add`, id); el(`local-fallback-${role}-add-button`).click(); },
        fallbackButton: (role: string, label: string, id: string) => doc.querySelector(`#local-fallback-${role}-list button[aria-label="${label} ${id}"]`) as HTMLButtonElement,
        /** A save sent by another client with the version this commit's server expects for that section. */
        postDirect: async (path: string, section: Section, body: object) => {
            const page = await (await fetch(base + "/api/local-coding")).json();
            const response = await fetch(base + "/api/local-coding" + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ ...body, revision: page.revisions ? page.revisions[section] : page.revision }) });
            return { status: response.status, data: await response.json() };
        } };
    w.loadLocalCoding(); await idle();
    return panel;
}
