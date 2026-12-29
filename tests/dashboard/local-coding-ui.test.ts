import { afterEach, describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { localCodingPanelHTML, localCodingScript } from "../../src/dashboard/localCodingUI.js";
const windows: JSDOM[] = [];
afterEach(() => { windows.splice(0).forEach(dom => dom.window.close()); });
function fixture(availableMemoryBytes: number | null = 20 * 1024 ** 3) {
    let settings: any = { backend: "auto", source: "existing" };
    let assignments: any = {}, revision = 'a'.repeat(64), imageSettings: any = {}, changeBeforeImageSave = false;
    const posts: any[] = [];
    let discoveryErrors: any = {};
    let inventory = [{ id: "new/build", loaded: false, weightBytes: 12 * 1024 ** 3 }];
    const dom = new JSDOM(localCodingPanelHTML(), { url: "http://127.0.0.1", runScripts: "dangerously" }); windows.push(dom);
    dom.window.fetch = async (_url: any, init: any) => {
        if (init?.method === "POST") { const body = JSON.parse(init.body); posts.push(body);
            if (String(_url).endsWith('/image-preferences')) {
                if (changeBeforeImageSave) { revision = 'c'.repeat(64); changeBeforeImageSave = false; }
                // An image save writes only its own record: the coding versions do not move.
                imageSettings = body;
                return { ok: true, json: async () => ({saved:true}) } as Response;
            }
            if (body.revision !== revision) return { ok: false, json: async () => ({error:'Preferences changed. Refresh and retry.'}) } as Response;
            if (body.settings) settings = body.settings; if (body.assignments) assignments = body.assignments;
            return { ok: true, json: async () => ({ saved: true }) } as Response; }
        if (String(_url).startsWith('/api/local-coding/image-models')) return { ok:true,json:async()=>({settings:imageSettings,discovered:{omlx:[{id:'new/vision',capability:{vision:true,source:'omlx.engine_type'}}],ollama:[]},discoveryErrors:{},availableMemoryBytes,canManage:true}) } as Response;
        return { ok: true, json: async () => ({ settings, assignments, revision, revisions: Object.fromEntries(['models','roles','fallbacks','keepLoaded','tuning','classifier','ollamaClassifier'].map(key => [key, revision])), executionCatalog: { cloud: {status:'entitled'}, hosts: [{id:'b'.repeat(64),provider:'fixture',model:'host-model',effort:'high',status:'configured'}] }, preference: { envOverride: null }, canManage: true,
            connection: { connected: true, control: true, model: "new/build", models: inventory.map(m => m.id) },
            discovered: { omlx: inventory, ollama: [{ id: "next:tag", loaded: true }] }, discoveryErrors, availableMemoryBytes,
            managed: { supported: true, installed: true, models: [], freeDiskGB: 100, job: null, server: { connected: true } } }) } as Response;
    };
    dom.window.eval(localCodingScript());
    const field = (name: string) => dom.window.document.getElementById('local-coding-' + name) as HTMLSelectElement;
    const edit = (name: string, value: string) => { field(name).value = value; field(name).dispatchEvent(new dom.window.Event('change', { bubbles: true })); };
    return { dom, posts, field, edit, load: () => (dom.window as any).loadLocalCoding(), save: () => (dom.window as any).saveLocalCoding({ preventDefault() {} }),
        externalChange: () => { revision = 'c'.repeat(64); },
        changeBeforeImageSave: () => { changeBeforeImageSave = true; },
        loadImages: () => (dom.window as any).loadLocalImages(true),
        saveImage: () => (dom.window as any).saveLocalImages({preventDefault(){}}),
        removeModel: () => { inventory = []; }, failInventory: () => { inventory = []; discoveryErrors = { omlx: 'Inventory unavailable' }; } };
}
describe("local model assignment controls", () => {
    it('shows provider-specific sizes without inventing a combined cold-load minimum', async () => {
        const f = fixture();
        const read = f.dom.window.fetch;
        const gib = 1024 ** 3;
        f.dom.window.fetch = async (url, init) => {
            const response = await read(url, init);
            const data = await response.json();
            data.requiredClassifier = 'safety/check';
            data.discovered = {
                omlx: [
                    { id: 'new/build', loaded: false, weightBytes: 16 * gib, residentEstimateBytes: 14 * gib },
                    { id: 'safety/check', loaded: false, weightBytes: 9 * gib, residentEstimateBytes: 8 * gib },
                ],
                ollama: [{ id: 'next:tag', loaded: true, weightBytes: 12 * gib, loadedBytes: 15 * gib, loadedVramBytes: 10 * gib }],
            };
            return { ok: true, json: async () => data } as Response;
        };
        await f.load();
        const memory = (backend: string) => f.dom.window.document.getElementById('local-coding-' + backend + '-coder-memory')!.textContent;
        f.field('omlx-coder').value = 'new/build';
        f.field('ollama-coder').value = 'next:tag';
        (f.dom.window as any).renderLocalCodingMemory();
        expect(memory('omlx')).toContain('Server resident estimate: 14.0 GiB');
        expect(memory('omlx')).toContain('Safety model resident estimate: 8.0 GiB');
        expect(memory('omlx')).not.toContain('at least');
        expect(memory('ollama')).toContain('Stored model: 12.0 GiB');
        expect(memory('ollama')).toContain('Reported loaded memory: 15.0 GiB');
        expect(memory('ollama')).toContain('GPU portion: 10.0 GiB');
    });
    it('shows an invalid oMLX safety model configuration while keeping recovery controls available', async () => {
        const f = fixture();
        const read = f.dom.window.fetch;
        const message = 'Invalid oMLX safety model configuration. Check PRISM_OMLX_CLASSIFIER_MODEL.';
        f.dom.window.fetch = async (url, init) => {
            const response = await read(url, init);
            const data = await response.json();
            data.requiredClassifier = null;
            data.classifierError = message;
            return { ok: true, json: async () => data } as Response;
        };
        await f.load();
        expect(f.field('connection').textContent).toContain(message);
        expect(f.field('connection').textContent).not.toContain('required classifier not advertised');
        expect(f.field('omlx-coder').disabled).toBe(false);
    });
    it.each([[0, '0.0 GiB'], [null, 'unknown'], [-1, 'unknown']] as const)(
        'reports %s bytes as %s in the coding and image panels', async (bytes, expected) => {
            const f = fixture(bytes);
            await f.load();
            await f.loadImages();
            for (const panel of ['coding', 'image']) {
                expect(f.dom.window.document.getElementById('local-' + panel + '-memory')!.textContent)
                    .toContain('Host RAM estimate: ' + expected);
            }
        },
    );
    it.each(['coding','roles'])('an image save leaves the version of the next %s save alone', async kind => {
        const f = fixture(); await f.load(); await f.loadImages(); const w = f.dom.window as any;
        f.edit('omlx-coder', 'new/build');
        const coder = f.dom.window.document.getElementById('execution-role-coder') as HTMLSelectElement;
        coder.value = JSON.stringify({runtime:'synalux'}); coder.dispatchEvent(new w.Event('change', {bubbles:true}));
        await f.saveImage();
        expect(f.field('omlx-coder').value).toBe('new/build');
        expect(coder.value).toBe(JSON.stringify({runtime:'synalux'}));
        if (kind === 'coding') await f.save(); else await w.saveExecutionRoles({preventDefault(){}});
        expect(f.posts[1].revision).toBe('a'.repeat(64));
        expect(f.dom.window.document.getElementById(kind === 'coding' ? 'local-coding-save-status' : 'execution-role-status')!.textContent).toContain('Saved');
    });
    it('an image save cannot lend a stale coding form another tab\'s revision', async () => {
        const f = fixture(); await f.load(); await f.loadImages(); f.changeBeforeImageSave();
        await f.saveImage(); await f.save();
        expect(f.posts[1].revision).toBe('a'.repeat(64));
        expect(f.field('save-status').textContent).toContain('Preferences changed');
    });
    it('an image inventory that never answers gives up, says so and leaves the image form usable', async () => {
        const f = fixture(); await f.load(); await f.loadImages(); const w = f.dom.window as any, read = w.fetch;
        w.localSettingsDeadlineMs = 20;
        w.fetch = (url: string, init: any) => String(url).startsWith('/api/local-coding/image-models') ? new Promise(() => {}) : read(url, init);
        await f.loadImages();
        expect(f.dom.window.document.getElementById('local-image-error')!.textContent).toContain('did not answer in time');
        expect(f.dom.window.document.getElementById('local-image-error')!.textContent).not.toContain('Reload saved choices');
        const refresh = f.dom.window.document.getElementById('local-image-refresh')!.textContent!;
        expect(f.dom.window.document.getElementById('local-image-error')!.textContent).toContain('Use ' + refresh);
        expect((f.dom.window.document.getElementById('local-image-backend') as HTMLSelectElement).disabled).toBe(false);
    }, 2000);
    it('a page read that never answers names the button that reads again and keeps edits, not a save or a reload', async () => {
        const f = fixture(); await f.load(); const w = f.dom.window as any, read = w.fetch, doc = f.dom.window.document;
        f.edit('omlx-coder', 'new/build');
        w.localSettingsDeadlineMs = 20;
        w.fetch = (url: string, init: any) => String(url) === '/api/local-coding' ? new Promise(() => {}) : read(url, init);
        const check = [...doc.querySelectorAll('button')].find(button => button.getAttribute('onclick') === 'loadLocalCoding()')!;
        await w.eval(check.getAttribute('onclick')!);
        const text = doc.getElementById('local-coding-error')!.textContent!;
        expect(text).toContain('did not answer in time');
        expect(text).toContain('Use ' + check.textContent);
        expect(text).not.toMatch(/save again|Reload saved choices/i);
        expect(f.field('omlx-coder').value).toBe('new/build');
    }, 2000);
    it('reload saved choices provides an explicit recovery after a stale-save refusal', async () => {
        const f = fixture(); await f.load(); f.externalChange(); await f.save();
        const button = f.dom.window.document.getElementById('local-coding-reload'); expect(button).not.toBeNull();
        await (f.dom.window as any).eval(button!.getAttribute('onclick')!);
        await f.save();
        expect(f.posts[1].revision).toBe('c'.repeat(64));
        expect(f.field('save-status').textContent).toContain('Saved');
    });
    it('discovers local/cloud/configured host role choices, saves and reloads without execution', async () => {
        const f = fixture(); await f.load(); const w = f.dom.window as any;
        const coder = f.dom.window.document.getElementById('execution-role-coder') as HTMLSelectElement;
        const reviewer = f.dom.window.document.getElementById('execution-role-reviewer') as HTMLSelectElement;
        expect([...reviewer.options].map(o => o.textContent).join(' ')).toContain('configured, execution unproved');
        coder.value = JSON.stringify({runtime:'synalux'}); reviewer.value = JSON.stringify({runtime:'host',profile:'b'.repeat(64)});
        await w.saveExecutionRoles({preventDefault(){}});
        expect(f.posts[0]).toEqual({assignments:{coder:{runtime:'synalux'},reviewer:{runtime:'host',profile:'b'.repeat(64)}},revision:'a'.repeat(64)});
        expect(coder.value).toBe(JSON.stringify({runtime:'synalux'})); expect(reviewer.value).toContain('host');
        expect(f.dom.window.document.getElementById('execution-role-status')!.textContent).toContain('No models were loaded');
    });
    it('shows execution role detail only for a host handoff or an unavailable saved choice', async () => {
        const f = fixture();
        await f.load();
        const { document, Event } = f.dom.window;
        const coder = document.querySelector<HTMLSelectElement>('#execution-role-coder')!;
        const detail = document.getElementById('execution-role-coder-detail')!;
        function selectRuntime(runtime: string) {
            const option = [...coder.options].find(choice => JSON.parse(choice.value).runtime === runtime)!;
            coder.value = option.value;
            coder.dispatchEvent(new Event('change', { bubbles: true }));
            return option;
        }
        function expectHiddenDetail() {
            expect(detail.textContent).toBe('');
            expect(detail.hidden).toBe(true);
        }

        expectHiddenDetail();
        const host = selectRuntime('host');
        expect(detail.textContent).toBe(host.textContent);
        expect(detail.textContent).toContain('configured, execution unproved');
        expect(detail.hidden).toBe(false);
        expect(detail.getAttribute('aria-live')).toBe('polite');
        selectRuntime('auto');
        expectHiddenDetail();
        selectRuntime('host');
        const local = selectRuntime('omlx');
        expectHiddenDetail();

        await (f.dom.window as any).saveExecutionRoles({ preventDefault() {} });
        f.removeModel();
        await f.load();
        expect(coder.value).toBe(local.value);
        expect(detail.textContent).toContain('Unavailable saved choice');
        expect(detail.hidden).toBe(false);
    });
    it('an inventory refresh cannot lend a stale edited form a newer revision', async () => {
        const f = fixture(); await f.load(); f.edit('omlx-coder', 'new/build'); f.externalChange(); await f.load(); await f.save();
        expect(f.posts[0].revision).toBe('a'.repeat(64));
        expect(f.field('save-status').textContent).toContain('Preferences changed');
    });
    const imageReply = { status: "passed", purpose: "image", message: "Execution complete.", output: "A blue circle <img src=x onerror=alert(1)>",
        reference: { source: "builtin-diagnostic", description: "Solid red square", width: 32, height: 32, format: "PNG", sha256: "a".repeat(64) } };
    function reply(f: ReturnType<typeof fixture>, value: unknown) { f.dom.window.fetch = async () => ({ ok: true, json: async () => value }) as Response; }
    function purpose(f: ReturnType<typeof fixture>, value: string) { (f.dom.window.document.getElementById('local-ai-test-purpose') as HTMLSelectElement).value = value; }
    it("labels the reference independently and renders a wrong AI observation as inert text", async () => {
        const f = fixture(); await f.load(); purpose(f, 'image'); reply(f, imageReply);
        await (f.dom.window as any).testLocalAi();
        const doc = f.dom.window.document;
        expect(doc.getElementById('local-ai-image-result')!.hidden).toBe(false);
        expect(doc.getElementById('local-ai-reference')!.textContent).toContain('Solid red square');
        expect(doc.getElementById('local-ai-observation')!.textContent).toBe(imageReply.output);
        expect(doc.getElementById('local-ai-observation')!.querySelector('*')).toBeNull();
        expect(doc.getElementById('local-ai-test-result')!.textContent).not.toContain('blue circle');
        expect(doc.getElementById('local-ai-image-result')!.textContent).toContain('AI observations');
        expect(doc.getElementById('local-ai-image-result')!.textContent).toContain('Reference facts');
    });
    it("offers the image test for Ollama as well as oMLX and sends the selected backend", async () => {
        const f = fixture(); await f.load();
        const doc = f.dom.window.document;
        const option = doc.querySelector('#local-ai-test-purpose option[value="image"]')!;
        expect(option.textContent).toBe('Image');
        (doc.getElementById('local-ai-test-backend') as HTMLSelectElement).value = 'ollama'; purpose(f, 'image');
        let sent: any = null;
        f.dom.window.fetch = (async (_url: string, init?: RequestInit) => { sent = JSON.parse(String(init?.body)); return { ok: true, json: async () => imageReply }; }) as any;
        await (f.dom.window as any).testLocalAi();
        expect(sent).toMatchObject({ backend: 'ollama', purpose: 'image' });
        expect(doc.getElementById('local-ai-image-result')!.hidden).toBe(false);
    });
    it("clears old image facts before a new request and after a refusal", async () => {
        const f = fixture(); await f.load(); purpose(f, 'image'); reply(f, imageReply); await (f.dom.window as any).testLocalAi();
        let settle!: (value: Response) => void;
        f.dom.window.fetch = () => new Promise(resolve => { settle = resolve; });
        const pending = (f.dom.window as any).testLocalAi();
        expect(f.dom.window.document.getElementById('local-ai-image-result')!.hidden).toBe(true);
        expect(f.dom.window.document.getElementById('local-ai-reference')!.textContent).toBe('');
        settle({ ok: true, json: async () => ({ status: 'blocked', message: 'Refused', reason: 'omlx_memory_pressure' }) } as Response);
        await pending;
        expect(f.dom.window.document.getElementById('local-ai-observation')!.textContent).toBe('');
        expect(f.dom.window.document.getElementById('local-ai-test-result')!.textContent).toContain('omlx_memory_pressure');
    });
    it("ignores an in-flight image result when the selected purpose changes", async () => {
        const f = fixture(); await f.load(); purpose(f, 'image');
        let settle!: (value: Response) => void;
        f.dom.window.fetch = () => new Promise(resolve => { settle = resolve; });
        const pending = (f.dom.window as any).testLocalAi();
        purpose(f, 'coder'); (f.dom.window as any).clearLocalAiTestResult();
        settle({ ok: true, json: async () => imageReply } as Response); await pending;
        expect(f.dom.window.document.getElementById('local-ai-image-result')!.hidden).toBe(true);
        expect(f.dom.window.document.getElementById('local-ai-test-result')!.textContent).not.toContain('Execution complete');
    });
    it("keeps coding output in the existing result without image-reference claims", async () => {
        const f = fixture(); await f.load(); purpose(f, 'coder'); reply(f, { status: 'passed', message: 'Execution complete.', output: 'LOCAL_READY' });
        await (f.dom.window as any).testLocalAi();
        expect(f.dom.window.document.getElementById('local-ai-test-result')!.textContent).toContain('Response: LOCAL_READY');
        expect(f.dom.window.document.getElementById('local-ai-image-result')!.hidden).toBe(true);
    });
    it("shows the returned refusal reason so resource contention is actionable", async () => {
        const f = fixture(); await f.load();
        f.dom.window.fetch = async () => ({ ok: true, json: async () => ({ status: 'blocked', message: 'Local test was refused.', reason: 'omlx_memory_contention' }) }) as Response;
        await (f.dom.window as any).testLocalAi();
        expect(f.dom.window.document.getElementById('local-ai-test-result')!.textContent).toContain('Reason: omlx_memory_contention');
        expect(f.dom.window.document.getElementById('local-ai-test-result')!.querySelector('*')).toBeNull();
        expect((f.dom.window.document.getElementById('local-ai-test') as HTMLButtonElement).disabled).toBe(false);
    });
    it("saving models cannot activate a source selected only for preview", async () => {
        const f = fixture(); await f.load();
        f.field('source').value = 'managed';
        f.field('omlx-coder').value = 'new/build';
        await f.save();
        expect(f.posts[0].settings.source).toBe('existing');
        expect(f.posts[0].settings.models.omlx.coder).toBe('new/build');
        expect(f.posts[0].revision).toBe('a'.repeat(64));
    });
    it("offers server-only setup and separate upstream release notes while preserving the pinned source", () => {
        const f = fixture();
        expect(f.dom.window.document.getElementById('local-coding-install-server')!.textContent).toContain('server only');
        const links = [...f.dom.window.document.querySelectorAll('a')];
        expect(links.find(link => link.textContent === 'Latest upstream releases')?.href).toBe('https://github.com/jundot/omlx/releases');
        expect(links.find(link => link.textContent === 'Tested Prism-compatible source')?.href).toMatch(/^https:\/\/github.com\/dcostenco\/omlx\/commit\/[a-f0-9]{40}$/);
    });
    it("never tests a model when refreshing inventory", async () => {
        const f = fixture(); await f.load();
        expect(f.posts).toEqual([]);
        expect(f.field('start').disabled).toBe(true); // This fixture is already connected.
        expect(f.dom.window.document.getElementById('local-ai-test-result')!.textContent).toContain('Not tested');
    });
    it("discovers IDs and saves one model for both roles, retaining selections after reopen", async () => {
        const f = fixture(); await f.load();
        expect(f.field('omlx-coder').options[1].value).toBe('new/build');
        for (const role of ['coder','reviewer']) { f.field('omlx-' + role).value = 'new/build'; f.field('ollama-' + role).value = 'next:tag'; }
        await f.save();
        expect(f.posts[0].settings.models).toEqual({ omlx: { coder: 'new/build', reviewer: 'new/build' }, ollama: { coder: 'next:tag', reviewer: 'next:tag' } });
        (f.dom.window as any).localCodingLoaded = false;
        await f.load(); expect(f.field('omlx-reviewer').value).toBe('new/build'); expect(f.field('ollama-reviewer').value).toBe('next:tag');
        expect(f.field('omlx-reviewer-memory').textContent).toContain('Server model size estimate: 12.0 GiB');
        expect(f.field('ollama-reviewer-memory').textContent).toContain('Reported loaded memory: unknown');
    });
    it("preserves unsaved choices on refresh and shows a missing saved ID instead of replacing it", async () => {
        const f = fixture(); await f.load(); f.edit('omlx-reviewer', 'new/build'); await f.load();
        expect(f.field('omlx-reviewer').value).toBe('new/build'); await f.save(); f.removeModel(); await f.load();
        expect(f.field('omlx-reviewer').value).toBe('new/build'); expect(f.field('omlx-reviewer').selectedOptions[0].textContent).toContain('Unavailable');
        expect(f.field('omlx-reviewer-memory').textContent).toContain('refused rather than replaced');
    });
    it('labels failed discovery as unknown rather than a missing model', async () => {
        const f = fixture(); await f.load(); f.field('omlx-reviewer').value = 'new/build'; await f.save(); f.failInventory(); await f.load();
        expect(f.field('omlx-reviewer').selectedOptions[0].textContent).toContain('Availability unknown');
        expect(f.field('omlx-reviewer-memory').textContent).toContain('unknown');
        expect(f.field('omlx-reviewer-memory').textContent).not.toContain('refused');
    });
});

it("round trips four explicit host choices without overwriting the routine roles", async () => {
    const f = fixture(), w = f.dom.window as any, original = w.fetch;
    let saved: Record<string, string> = {};
    w.fetch = async (url: string, init: any) => {
        if (url.endsWith("/task-hosts")) {
            const body = JSON.parse(init.body);
            expect(body.revision).toBe("host-revision");
            saved = body.assignments;
            return { ok: true, json: async () => ({saved:true}) };
        }
        const response = await original(url, init);
        const data = await response.json();
        if (data.revisions) { data.revisions.taskHosts = "host-revision"; data.taskHosts = saved; }
        return { ok:true, json:async () => data };
    };
    await f.load();
    const selects = Array.from(w.document.querySelectorAll("#task-hosts-form select")) as HTMLSelectElement[];
    expect(selects).toHaveLength(4);
    for (const select of selects) {
        expect(select.disabled).toBe(false);
        expect(select.options).toHaveLength(2);
        select.value = "b".repeat(64);
        select.dispatchEvent(new w.Event("change", {bubbles:true}));
    }
    await w.saveTaskHosts({preventDefault(){}});
    expect(Object.keys(saved).sort()).toEqual(["complex_coder","critical_coder","milestone_reviewer","second_opinion"]);
    await f.load();
    expect(selects.every(s => s.value === "b".repeat(64))).toBe(true);
    expect(f.posts).toEqual([]);
    expect(w.document.getElementById("task-hosts-status").textContent).toContain("Saved");
});
