/**
 * The page: the Fallback models, Tuning and Safety model sections, run in JSDOM
 * against the real dashboard script with a scripted API.
 */
import { afterEach, describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { localCodingPanelHTML, localCodingScript } from "../../src/dashboard/localCodingUI.js";
import { renderDashboardHTML } from "../../src/dashboard/ui.js";
import { LOCAL_CODING_TUNING_BOUNDS, LOCAL_CODING_TUNING_DEFAULTS, LOCAL_CODING_TUNING_FIELDS } from "../../src/utils/localCodingTuning.js";

const GIB = 1024 ** 3;
const PRIMARY = "synthetic-page-primary";
const MODEL_ONE = "synthetic-page-one";
const MODEL_TWO = "synthetic-page-two";
const MODEL_THREE = "synthetic-page-three";
const MODEL_FOUR = "synthetic-page-four";
const MODELS = [MODEL_ONE, MODEL_TWO, MODEL_THREE, MODEL_FOUR];
const CLASSIFIER = "synthetic-page-classifier";
const windows: JSDOM[] = [];
afterEach(() => { windows.splice(0).forEach(dom => dom.window.close()); });

interface Options { lists?: Record<string, string[]>; limit?: number; locked?: "environment" | "policy" | null; saved?: string | null; invalid?: boolean;
    inventory?: Array<Record<string, unknown>>; tuning?: Record<string, number>; tuningInvalid?: boolean; fullDashboard?: boolean }
function fixture(options: Options = {}) {
    let revision = "a".repeat(64);
    const posts: Array<{ path: string; body: any }> = [];
    // A policy supplies no model: what it locks is the saved one. An environment override is a model of its own.
    const saved = options.saved ?? (options.locked === 'policy' ? CLASSIFIER : null);
    const state = { lists: { coder: [] as string[], reviewer: [] as string[], ...(options.lists ?? {}) }, tuning: { ...LOCAL_CODING_TUNING_DEFAULTS, ...(options.tuning ?? {}) }, saved };
    const inventory = options.inventory ?? [PRIMARY, ...MODELS, CLASSIFIER].map(id => ({ id, loaded: false, weightBytes: 6 * GIB, contextTokens: 32_768, residentEstimateBytes: 6 * GIB }));
    const html = options.fullDashboard ? renderDashboardHTML("test") : localCodingPanelHTML();
    const dom = new JSDOM(html, { url: "http://127.0.0.1", runScripts: "outside-only" }); windows.push(dom);
    const reply = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;
    dom.window.fetch = async (url: any, init: any) => {
        const path = String(url).replace("/api/local-coding", "");
        if (init?.method === "POST") {
            const body = JSON.parse(init.body); posts.push({ path, body });
            if (body.revision !== revision) return reply({ error: "Preferences changed." }, false);
            if (path === "/fallback-preferences") { state.lists = { coder: [], reviewer: [], ...body.fallbacks.omlx }; revision = "b".repeat(64); }
            else if (path === "/tuning-preferences") { state.tuning = { ...LOCAL_CODING_TUNING_DEFAULTS, ...body.tuning }; revision = "c".repeat(64); }
            else if (path === "/classifier-preference") { state.saved = body.model; revision = "d".repeat(64); }
            return reply({ saved: true });
        }
        if (path.startsWith("/image-models")) return reply({ settings: {}, discovered: { omlx: [], ollama: [] }, discoveryErrors: {}, availableMemoryBytes: 20 * GIB, canManage: true });
        return reply({ settings: { backend: "omlx", source: "existing", models: { omlx: { coder: PRIMARY, reviewer: PRIMARY } } }, assignments: {}, revision, revisions: Object.fromEntries(['models','roles','fallbacks','keepLoaded','tuning','classifier','ollamaClassifier'].map(key => [key, revision])),
            executionCatalog: { cloud: { status: "entitled" }, hosts: [] }, preference: { envOverride: null }, canManage: true,
            connection: { connected: true, control: true, model: PRIMARY, models: inventory.map(model => model.id) },
            discovered: { omlx: inventory, ollama: [] }, discoveryErrors: {}, availableMemoryBytes: 20 * GIB, requiredClassifier: CLASSIFIER,
            managed: { supported: true, installed: true, models: [], freeDiskGB: 100, job: null, server: { connected: true } },
            fallbacks: { value: { coder: state.lists.coder, reviewer: state.lists.reviewer }, invalid: options.invalid === true, limit: options.limit ?? 3, primaries: { coder: PRIMARY, reviewer: PRIMARY } },
            tuning: { value: state.tuning, defaults: LOCAL_CODING_TUNING_DEFAULTS, bounds: LOCAL_CODING_TUNING_BOUNDS, reserveFloorBytes: 2 * GIB, invalid: options.tuningInvalid === true },
            classifier: { saved: state.saved, effective: options.locked === 'environment' ? CLASSIFIER : state.saved, registered: [PRIMARY, ...MODELS, CLASSIFIER], qualified: [CLASSIFIER], unavailable: false, locked: options.locked ?? null } });
    };
    dom.window.eval(localCodingScript());
    const doc = dom.window.document, w = dom.window as any;
    const el = (id: string) => doc.getElementById(id) as HTMLElement;
    const items = (role: string) => [...doc.querySelectorAll(`#local-fallback-${role}-list li`)].map(li => li.firstElementChild!.textContent);
    return { dom, w, posts, el, items, load: () => w.loadLocalCoding('reload'), setRevision: (value: string) => { revision = value; },
        add: (role: string, id: string) => { (el(`local-fallback-${role}-add`) as HTMLSelectElement).value = id; w.addLocalFallback(role); },
        button: (role: string, label: string, id: string) => doc.querySelector(`#local-fallback-${role}-list button[aria-label="${label} ${id}"]`) as HTMLButtonElement,
        save: () => w.saveLocalFallbacks({ preventDefault() {} }), state };
}

describe("fallback models", () => {
    it("shows the saved lists in order with the admission inputs, and no promise of fit", async () => {
        const f = fixture({ lists: { coder: [MODEL_TWO, MODEL_ONE] } });
        await f.load();
        expect(f.items("coder")).toEqual([MODEL_TWO, MODEL_ONE]);
        const detail = f.el("local-fallback-coder-list").querySelector("li .setting-desc")!.textContent!;
        expect(detail).toContain("Server size 6.0 GiB");
        expect(detail).toContain("context 32768 tokens");
        expect(detail).toContain("memory available now 20.0 GiB");
        expect(detail).toContain("reserve 2.0 GiB");
        const section = f.el("local-fallback-title").parentElement!.textContent!;
        expect(section).toContain("not a promise that a model will fit");
        expect(section).not.toMatch(/guarantee|always fits|fits for sure/i);
    });
    it("offers only models with a known size and context, never the primary or one already listed", async () => {
        const f = fixture({ lists: { coder: [MODEL_ONE] }, inventory: [
            { id: PRIMARY, loaded: false, weightBytes: GIB, contextTokens: 8192 }, { id: MODEL_ONE, loaded: false, weightBytes: GIB, contextTokens: 8192 },
            { id: MODEL_TWO, loaded: false, weightBytes: GIB, contextTokens: 8192 }, { id: "synthetic-no-context", loaded: false, weightBytes: GIB },
            { id: "synthetic-no-size", loaded: false, contextTokens: 8192 }] });
        await f.load();
        const options = [...(f.el("local-fallback-coder-add") as HTMLSelectElement).options].map(option => option.value).filter(Boolean);
        expect(options).toEqual([MODEL_TWO]);
    });
    it("adds, removes and reorders, and saves the order shown", async () => {
        const f = fixture();
        await f.load();
        f.add("coder", MODEL_THREE); f.add("coder", MODEL_ONE); f.add("coder", MODEL_FOUR);
        expect(f.items("coder")).toEqual([MODEL_THREE, MODEL_ONE, MODEL_FOUR]);
        f.button("coder", "Move up", MODEL_FOUR).click();
        f.button("coder", "Remove", MODEL_THREE).click();
        expect(f.items("coder")).toEqual([MODEL_FOUR, MODEL_ONE]);
        expect(f.button("coder", "Move up", MODEL_FOUR).disabled).toBe(true);
        expect(f.button("coder", "Move down", MODEL_ONE).disabled).toBe(true);
        f.add("reviewer", MODEL_TWO);
        await f.save();
        expect(f.posts).toEqual([{ path: "/fallback-preferences", body: { fallbacks: { omlx: { coder: [MODEL_FOUR, MODEL_ONE], reviewer: [MODEL_TWO] } }, revision: "a".repeat(64) } }]);
        expect(f.items("coder")).toEqual([MODEL_FOUR, MODEL_ONE]);
        expect(f.el("local-fallback-status").textContent).toContain("Saved");
    });
    it("stops adding at the limit and says why", async () => {
        const f = fixture({ limit: 2, lists: { coder: [MODEL_ONE, MODEL_TWO] } });
        await f.load();
        expect((f.el("local-fallback-coder-add") as HTMLSelectElement).disabled).toBe(true);
        expect(f.el("local-fallback-coder-detail").textContent).toContain("at its limit");
        f.add("coder", MODEL_THREE);
        expect(f.items("coder")).toEqual([MODEL_ONE, MODEL_TWO]);
    });
    it("reports a revision conflict and keeps the edit for another try", async () => {
        const f = fixture();
        await f.load();
        f.add("coder", MODEL_ONE);
        f.setRevision("e".repeat(64));
        await f.save();
        expect(f.el("local-fallback-status").textContent).toContain("Preferences changed");
        expect(f.items("coder")).toEqual([MODEL_ONE]);
        expect((f.el("local-fallback-save") as HTMLButtonElement).disabled).toBe(false);
        await f.load();
        expect(f.items("coder")).toEqual([]);
    });
    it("says when the stored list could not be read", async () => {
        const f = fixture({ invalid: true });
        await f.load();
        expect(f.el("local-fallback-status").textContent).toContain("could not be read");
        expect(f.items("coder")).toEqual([]);
    });
    it("explains that a task naming its own model never falls back", async () => {
        const f = fixture();
        expect(f.el("local-fallback-form").parentElement!.textContent).toContain("A task that names its own model never falls back");
    });
});

describe("tuning", () => {
    it("styles settings inputs with the same dashboard surface and typography as selects", async () => {
        const f = fixture({ fullDashboard: true });
        await f.load();
        const document = f.dom.window.document;
        const select = f.el("local-coding-backend");
        const inputs = [...document.querySelectorAll("input.setting-input")];
        expect(inputs).toHaveLength(LOCAL_CODING_TUNING_FIELDS.length + 2);
        expect(f.el("local-tuning-maxFallbacks")).toHaveProperty("disabled", false);

        // JSDOM computes padding and radius but cannot resolve the background custom property.
        const rules = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules])
            .filter((rule): rule is CSSStyleRule => "selectorText" in rule);
        const settingProperties = ["background", "border", "color", "padding", "border-radius", "font-size", "font-family"];
        const declarationsFor = (element: Element) => {
            const style = rules.find(rule => element.matches(rule.selectorText) &&
                settingProperties.every(property => rule.style.getPropertyValue(property)))?.style;
            return settingProperties.map(property => style?.getPropertyValue(property));
        };
        const expected = declarationsFor(select);
        expect(expected[0]).toBe("var(--bg-primary)");
        const selectStyle = f.dom.window.getComputedStyle(select);
        for (const input of inputs) {
            const inputStyle = f.dom.window.getComputedStyle(input);
            expect(inputStyle.borderRadius).toBe(selectStyle.borderRadius);
            expect(inputStyle.padding).toBe(selectStyle.padding);
            expect(declarationsFor(input)).toEqual(expected);
        }
        const focusRule = rules.find(rule => rule.selectorText === ".setting-input:focus-visible");
        expect(focusRule?.style.getPropertyValue("outline").trim(), "settings inputs need a focus-visible outline").toBeTruthy();
    });
    it("shows each value with its bounds, the reserve in GiB, and saves bounded numbers", async () => {
        const f = fixture({ tuning: { maxFallbacks: 2, reserveBytes: 4 * GIB } });
        await f.load();
        const input = (name: string) => f.el("local-tuning-" + name) as HTMLInputElement;
        expect(input("maxFallbacks").value).toBe("2");
        expect(input("reserveBytes").value).toBe("4");
        expect(input("reserveBytes").min).toBe("2");
        expect(input("classifierReadTimeoutMs").min).toBe("1000");
        expect(input("classifierReadTimeoutMs").max).toBe("300000");
        expect(input("classifierLoadTimeoutMs").min).toBe("0");
        expect(input("classifierLoadTimeoutMs").max).toBe("600000");
        expect(input("classifierLoadTimeoutMs").value).toBe("120000");
        expect(f.el("local-tuning-classifierLoadTimeoutMs-help").textContent).toContain("not yet in memory");
        expect(f.dom.window.document.querySelector('label[for="local-tuning-classifierLoadTimeoutMs"]')!.textContent).toBe("Safety model load allowance (oMLX only) (ms)");
        input("reserveBytes").value = "6"; input("primaryRetryCount").value = "0";
        await f.w.saveLocalTuning({ preventDefault() {} });
        expect(f.posts[0]).toMatchObject({ path: "/tuning-preferences", body: { revision: "a".repeat(64), tuning: { reserveBytes: 6 * GIB, primaryRetryCount: 0, maxFallbacks: 2 } } });
        expect(Object.keys(f.posts[0].body.tuning).sort()).toEqual(Object.keys(LOCAL_CODING_TUNING_DEFAULTS).sort());
    });
    it("shows a server refusal and keeps the form for another try", async () => {
        const f = fixture();
        await f.load();
        f.setRevision("e".repeat(64));
        await f.w.saveLocalTuning({ preventDefault() {} });
        expect(f.el("local-tuning-status").textContent).toContain("Preferences changed");
        expect((f.el("local-tuning-save") as HTMLButtonElement).disabled).toBe(false);
    });
    it("says when stored values could not be read", async () => {
        const f = fixture({ tuningInvalid: true });
        await f.load();
        expect(f.el("local-tuning-status").textContent).toContain("could not be read");
    });
});

describe("safety model", () => {
    it("lets the choice be saved when nothing fixes it", async () => {
        const f = fixture({ saved: null });
        await f.load();
        const select = f.el("local-classifier-select") as HTMLSelectElement;
        expect(select.disabled).toBe(false);
        // The choices are the registered models (the same list the roles use), not an installer list.
        expect([...select.options].map(option => option.value)).toEqual(["", PRIMARY, ...MODELS, CLASSIFIER]);
        select.value = CLASSIFIER;
        await f.w.saveLocalClassifier({ preventDefault() {} });
        expect(f.posts).toEqual([{ path: "/classifier-preference", body: { model: CLASSIFIER, revision: "a".repeat(64) } }]);
        expect(f.state.saved).toBe(CLASSIFIER);
    });
    it("a saved model the server no longer lists is kept in the list, marked, and explained: it is not replaced", async () => {
        const f = fixture({ saved: "synthetic-page-gone" });
        await f.load();
        const select = f.el("local-classifier-select") as HTMLSelectElement;
        expect(select.value).toBe("synthetic-page-gone");
        expect([...select.options].find(option => option.value === "synthetic-page-gone")!.textContent).toContain("not listed by the server");
    });
    it("says so when the server does not list the saved model", async () => {
        const f = fixture({ saved: CLASSIFIER });
        await f.load();
        f.w.renderLocalClassifier({ canManage: true, classifier: { registered: [PRIMARY], saved: CLASSIFIER, unavailable: true, locked: null } });
        expect(f.el("local-classifier-detail").textContent).toContain("not listed by the server now");
        f.w.renderLocalClassifier({ canManage: true, classifier: { registered: [PRIMARY, CLASSIFIER], qualified: [CLASSIFIER], saved: CLASSIFIER, unavailable: false, locked: null } });
        expect(f.el("local-classifier-detail").textContent).toBe("");
    });
    it("warns when the chosen model is not qualified as a safety classifier, and still lets it be saved", async () => {
        const f = fixture({ saved: null });
        await f.load();
        const select = f.el("local-classifier-select") as HTMLSelectElement;
        select.value = MODEL_ONE;
        select.onchange!(new f.w.Event("change"));
        expect(f.el("local-classifier-detail").textContent).toContain("not qualified as a safety classifier");
        expect(f.el("local-classifier-detail").textContent).toContain("classifier_qualified=false");
        await f.w.saveLocalClassifier({ preventDefault() {} });
        expect(f.posts).toEqual([{ path: "/classifier-preference", body: { model: MODEL_ONE, revision: "a".repeat(64) } }]);
        select.value = CLASSIFIER;
        select.onchange!(new f.w.Event("change"));
        expect(f.el("local-classifier-detail").textContent).toBe("");
    });
    it("shows the warning for a saved unqualified model as soon as the page loads", async () => {
        const f = fixture({ saved: MODEL_TWO });
        await f.load();
        expect(f.el("local-classifier-detail").textContent).toContain("not qualified as a safety classifier");
    });
    it("says to start the server when it did not answer and nothing can be listed", async () => {
        const f = fixture({ saved: null });
        await f.load();
        f.w.renderLocalClassifier({ canManage: true, discoveryErrors: { omlx: "unavailable" }, classifier: { registered: [], qualified: [], saved: null, unavailable: false, locked: null } });
        expect(f.el("local-classifier-detail").textContent).toContain("Start it (prism local start)");
        f.w.renderLocalClassifier({ canManage: true, discoveryErrors: { omlx: null }, classifier: { registered: [], qualified: [], saved: null, unavailable: false, locked: null } });
        expect(f.el("local-classifier-detail").textContent).toBe("");
    });
    it("a lock shows the locked model and keeps the draft, which returns when the lock lifts", async () => {
        const f = fixture({ saved: MODEL_TWO });
        await f.load();
        const select = f.el("local-classifier-select") as HTMLSelectElement;
        select.value = MODEL_ONE; select.dispatchEvent(new f.w.Event("change", { bubbles: true }));
        const classifier = { registered: [...MODELS, CLASSIFIER], qualified: [CLASSIFIER], saved: MODEL_TWO, effective: CLASSIFIER };
        f.w.renderLocalClassifier({ canManage: true, classifier: { ...classifier, locked: "environment" } }, true); f.w.controlsLocalClassifier();
        expect(select.value).toBe(CLASSIFIER);
        expect(select.disabled).toBe(true);
        f.w.renderLocalClassifier({ canManage: true, classifier: { ...classifier, effective: MODEL_TWO, locked: null } }, true); f.w.controlsLocalClassifier();
        expect(select.value).toBe(MODEL_ONE);
        expect(select.disabled).toBe(false);
    });
    it("does not post an empty choice", async () => {
        const f = fixture({ saved: null });
        await f.load();
        await f.w.saveLocalClassifier({ preventDefault() {} });
        expect(f.posts).toEqual([]);
        expect(f.el("local-classifier-status").textContent).toContain("Without a choice");
    });
    it.each([["environment", "PRISM_OMLX_CLASSIFIER_MODEL"], ["policy", "operator safety policy"]] as const)("is read-only when the %s fixes it", async (locked, words) => {
        const f = fixture({ locked });
        await f.load();
        expect((f.el("local-classifier-select") as HTMLSelectElement).disabled).toBe(true);
        expect((f.el("local-classifier-save") as HTMLButtonElement).disabled).toBe(true);
        expect((f.el("local-classifier-select") as HTMLSelectElement).value).toBe(CLASSIFIER);
        expect(f.el("local-classifier-detail").textContent).toContain(words);
    });
});

describe("the texts that used to promise refusal", () => {
    it("tell the user the saved model may fall back to its listed models", async () => {
        const f = fixture();
        await f.load();
        const reviewer = f.el("local-coding-omlx-reviewer") as HTMLSelectElement;
        const option = f.dom.window.document.createElement("option"); option.value = "synthetic-gone"; option.textContent = "gone"; reviewer.appendChild(option);
        reviewer.value = "synthetic-gone";
        f.w.renderLocalCodingMemory();
        expect(f.el("local-coding-omlx-reviewer-memory").textContent).toContain("Without listed fallback models it is refused rather than replaced");
        expect(f.el("local-coding-form").parentElement!.textContent).not.toContain("never switch models or cloud");
    });
});

describe("Ollama safety model", () => {
    it("lists the installed models, warns for one the data does not qualify, and saves", async () => {
        const f = fixture({ saved: null });
        await f.load();
        const data = { canManage: true, ollamaClassifier: { registered: ["synthetic-a-1b", "fixture-coder:md"], qualified: ["fixture-coder:md"], saved: null, unavailable: false } };
        f.w.renderLocalOllamaClassifier(data);
        const select = f.el("local-ollama-classifier-select") as HTMLSelectElement;
        expect([...select.options].map(option => option.value)).toEqual(["", "synthetic-a-1b", "fixture-coder:md"]);
        select.value = "synthetic-a-1b"; select.onchange!(new f.w.Event("change"));
        expect(f.el("local-ollama-classifier-detail").textContent).toContain("not qualified");
        select.value = "fixture-coder:md"; select.onchange!(new f.w.Event("change"));
        expect(f.el("local-ollama-classifier-detail").textContent).toBe("");
        select.value = "synthetic-a-1b";
        await f.w.saveLocalOllamaClassifier({ preventDefault() {} });
        expect(f.posts).toContainEqual({ path: "/ollama-classifier-preference", body: { model: "synthetic-a-1b", revision: "a".repeat(64) } });
    });
    it("a saved model that is no longer installed is kept, marked and explained", async () => {
        const f = fixture({ saved: null });
        await f.load();
        f.w.renderLocalOllamaClassifier({ canManage: true, ollamaClassifier: { registered: ["fixture-coder:md"], qualified: ["fixture-coder:md"], saved: "synthetic-gone-1b", unavailable: true } });
        const select = f.el("local-ollama-classifier-select") as HTMLSelectElement;
        expect(select.value).toBe("synthetic-gone-1b");
        expect([...select.options].find(option => option.value === "synthetic-gone-1b")!.textContent).toContain("not installed");
        expect(f.el("local-ollama-classifier-detail").textContent).toContain("not installed now");
        expect(f.el("local-ollama-classifier-detail").textContent).toContain("no local model answers");
        expect(f.w.document.body.textContent).not.toMatch(/proceeds as it does/);
    });
    it("nothing chosen and none qualified installed: says that it is missing and what that means; silent once one is there or cannot be known", async () => {
        const f = fixture({ saved: null });
        await f.load();
        const show = (registered: string[], discoveryErrors = {}, qualified = ["fixture-coder:lg"]) => {
            f.w.renderLocalOllamaClassifier({ canManage: true, discoveryErrors, ollamaClassifier: { registered, qualified, install: "ollama pull fixture-registry/fixture-coder:lg", saved: null, unavailable: false } });
            return f.el("local-ollama-classifier-detail").textContent;
        };
        expect(show(["fixture-coder:md"])).toContain("No safety model is installed");
        expect(show(["fixture-coder:md"])).toContain("no local model answers");
        expect(show(["fixture-coder:md"])).toContain("ollama pull fixture-registry/fixture-coder:lg");
        expect(show(["fixture-coder:md", "fixture-registry/fixture-coder:lg"])).toBe("");
        expect(show([])).toBe("");                                              // no local model at all: nothing to warn about
        expect(show(["fixture-coder:md"], { ollama: "unreachable" })).toBe("");
        expect(show(["fixture-coder:md"], {}, [])).toBe("");                    // without the served list nobody knows which one is missing
    });
});

describe("keep loaded", () => {
    const KEPT = "synthetic-page-kept";
    function page(kept: Record<string, { keepLoaded: boolean }> = {}) {
        const dom = new JSDOM(localCodingPanelHTML(), { url: "http://127.0.0.1", runScripts: "outside-only" }); windows.push(dom);
        const posts: Array<{ path: string; body: any }> = [];
        let value = kept;
        dom.window.fetch = (async (url: any, init: any) => {
            const path = String(url).replace("/api/local-coding", "");
            if (init?.method === "POST") { const body = JSON.parse(init.body); posts.push({ path, body });
                if (path === "/keep-loaded-preferences") for (const [id, entry] of Object.entries<any>(body.keepLoaded.omlx)) { if (entry.keepLoaded) value = { ...value, [id]: { keepLoaded: true } }; else { const { [id]: _drop, ...rest } = value; value = rest; } }
                return { ok: true, json: async () => ({ saved: true }) } as Response; }
            if (path.startsWith("/image-models")) return { ok: true, json: async () => ({ settings: {}, discovered: { omlx: [], ollama: [] }, discoveryErrors: {}, availableMemoryBytes: 20 * GIB, canManage: true }) } as Response;
            return { ok: true, json: async () => ({ settings: { backend: "omlx", source: "existing", models: { omlx: { coder: PRIMARY, reviewer: PRIMARY } } }, assignments: {}, revision: "0".repeat(64), revisions: { keepLoaded: "a".repeat(64) },
                executionCatalog: { cloud: { status: "entitled" }, hosts: [] }, preference: { envOverride: null }, canManage: true,
                connection: { connected: true, control: true, model: PRIMARY, models: [PRIMARY, KEPT] },
                discovered: { omlx: [PRIMARY, KEPT].map(id => ({ id, loaded: false, weightBytes: 6 * GIB, contextTokens: 32_768 })), ollama: [] }, discoveryErrors: {}, availableMemoryBytes: 20 * GIB, requiredClassifier: CLASSIFIER,
                managed: { supported: true, installed: true, models: [], freeDiskGB: 100, job: null, server: { connected: true } },
                fallbacks: { value: { coder: [], reviewer: [] }, invalid: false, limit: 3, primaries: { coder: PRIMARY, reviewer: PRIMARY } },
                keepLoaded: { value, invalid: false, default: false, limit: 64 },
                tuning: { value: LOCAL_CODING_TUNING_DEFAULTS, defaults: LOCAL_CODING_TUNING_DEFAULTS, bounds: LOCAL_CODING_TUNING_BOUNDS, reserveFloorBytes: 2 * GIB, invalid: false },
                classifier: { saved: CLASSIFIER, effective: CLASSIFIER, registered: [PRIMARY, KEPT, CLASSIFIER], qualified: [CLASSIFIER], unavailable: false, locked: null } }) } as Response;
        }) as typeof fetch;
        dom.window.eval(localCodingScript());
        const w = dom.window as any, doc = dom.window.document;
        const boxes = () => [...doc.querySelectorAll<HTMLInputElement>("#local-keep-loaded-list input[type=checkbox]")];
        return { w, doc, posts, boxes, load: () => w.loadLocalCoding('reload'), save: () => w.saveLocalKeepLoaded({ preventDefault() {} }) };
    }
    it("a model the server does not list is shown disabled with its reason, unless it is already kept, which can still be released", async () => {
        const p = page({ "synthetic-page-gone": { keepLoaded: true } });
        await p.load();
        const box = (id: string) => p.boxes().find(entry => entry.getAttribute("data-model") === id)!;
        // The safety model is not in the server's list here; the kept one is not either.
        expect(box(CLASSIFIER).disabled).toBe(true);
        expect(box(CLASSIFIER).parentElement!.textContent).toContain("cannot be kept loaded");
        expect(box("synthetic-page-gone").disabled).toBe(false);
        expect(box("synthetic-page-gone").parentElement!.textContent).toContain("untick to release");
        expect(box(PRIMARY).disabled).toBe(false);
        box("synthetic-page-gone").checked = false;
        await p.save();
        const post = p.posts.find(entry => entry.path === "/keep-loaded-preferences")!;
        // Only the release is sent; models that were not kept and are not ticked are left out.
        expect(post.body.keepLoaded.omlx).toEqual({ "synthetic-page-gone": { keepLoaded: false } });
    });
    it("lists the installed Ollama models in their own list, with their own state and reasons, and saves them under the Ollama namespace", async () => {
        const p = page();
        await p.load();
        p.w.renderLocalKeepLoaded({ canManage: true, discovered: { omlx: [], ollama: [{ id: "synthetic-ollama-a-7b" }] }, discoveryErrors: {}, ollamaClassifier: { saved: "synthetic-ollama-gone-1b" },
            keepLoaded: { value: {}, ollama: { "synthetic-ollama-kept-3b": { keepLoaded: true } } } }, false);
        p.w.controlsLocalKeepLoaded();
        const boxes = [...p.doc.querySelectorAll<HTMLInputElement>("#local-keep-loaded-ollama-list input[type=checkbox]")];
        expect(boxes.map(box => box.getAttribute("data-model"))).toEqual(["synthetic-ollama-a-7b", "synthetic-ollama-gone-1b", "synthetic-ollama-kept-3b"]);
        expect(boxes.map(box => box.disabled)).toEqual([false, true, false]);
        expect(boxes[1].parentElement!.textContent).toContain("not installed; cannot be kept loaded");
        expect(boxes[2].parentElement!.textContent).toContain("untick to release");
        boxes[0].checked = true;
        await p.save();
        const post = p.posts.find(entry => entry.path === "/keep-loaded-preferences")!;
        expect(post.body.keepLoaded.ollama).toEqual({ "synthetic-ollama-a-7b": { keepLoaded: true }, "synthetic-ollama-kept-3b": { keepLoaded: true } });
        expect(p.doc.getElementById("local-keep-loaded-title")!.parentElement!.textContent).toContain("loaded again from disk");
    });
    it("says plainly that an unreadable record unloads every model", () => {
        expect(localCodingScript()).toContain("every model is unloaded after each request");
    });
    it("lists each model once, including the saved models and the safety model, all unticked by default", async () => {
        const p = page();
        await p.load();
        expect(p.boxes().map(box => box.getAttribute("data-model"))).toEqual([PRIMARY, KEPT, CLASSIFIER]);
        expect(p.boxes().every(box => !box.checked)).toBe(true);
        expect(p.doc.getElementById("local-keep-loaded-list")!.textContent).toContain("Keep loaded");
    });
    it("shows a stored choice ticked, saves the new tick and the release, then reloads", async () => {
        const p = page({ [KEPT]: { keepLoaded: true } });
        await p.load();
        expect(p.boxes().filter(box => box.checked).map(box => box.getAttribute("data-model"))).toEqual([KEPT]);
        p.boxes().find(box => box.getAttribute("data-model") === PRIMARY)!.checked = true;
        p.boxes().find(box => box.getAttribute("data-model") === KEPT)!.checked = false;
        await p.save();
        const post = p.posts.find(entry => entry.path === "/keep-loaded-preferences")!;
        expect(post.body).toEqual({ keepLoaded: { omlx: { [PRIMARY]: { keepLoaded: true }, [KEPT]: { keepLoaded: false } }, ollama: {} }, revision: "a".repeat(64) });
        expect(p.boxes().filter(box => box.checked).map(box => box.getAttribute("data-model"))).toEqual([PRIMARY]);
        expect(p.doc.getElementById("local-keep-loaded-status")!.textContent).toBe("Saved. No models were loaded.");
    });
});
