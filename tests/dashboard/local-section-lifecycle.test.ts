/**
 * The shared save lifecycle of the local AI panel sections, run in JSDOM with two small synthetic sections and
 * requests the test answers one by one, so every delivery order is explicit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { MODEL_SAVE_CONFLICT } from "../../src/dashboard/localAiActions.js";
import { LOCAL_SECTION_COPY, LOCAL_SETTINGS_DEADLINE_MS, localSectionScript } from "../../src/dashboard/localSectionLifecycle.js";

const windows: JSDOM[] = [];
afterEach(() => { vi.useRealTimers(); windows.splice(0).forEach(dom => dom.window.close()); });
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

interface Pending { path: string; body: any; ok: (data: unknown) => Promise<void>; refuse: (status: number, body?: unknown) => Promise<void>; drop: () => Promise<void> }
function fixture() {
    const form = (key: string) => `<form id="${key}-form"><input id="${key}-value"><select id="${key}-add" data-local-prospective><option>x</option></select><button id="${key}-save" type="submit">Save</button></form><p id="${key}-status"></p>`;
    const dom = new JSDOM(form("a") + form("b") + '<p id="error"></p>', { url: "http://127.0.0.1", runScripts: "dangerously" }); windows.push(dom);
    const requests: Pending[] = [], w = dom.window as any;
    w.fetch = (url: string, init: any) => new Promise((resolve, reject) => {
        const answer = (ok: boolean, status: number, body: unknown) => { resolve({ ok, status, json: async () => { if (body === undefined) throw new SyntaxError("not JSON"); return structuredClone(body); } }); return flush(); };
        requests.push({ path: String(url).replace("/api/local-coding", ""), body: init.body ? JSON.parse(init.body) : undefined,
            ok: data => answer(true, 200, data), refuse: (status, body) => answer(false, status, body), drop: () => { reject(new TypeError("network")); return flush(); } });
    });
    dom.window.eval(`var localCodingReadSequence = 0;` + localSectionScript() + `
        function loadLocalCoding(origin) {
            var sequence = ++localCodingReadSequence;
            if (origin === 'reload') localReloadAt = sequence;
            return localCodingRequest('', undefined, localSettingsDeadlineMs).then(function(data) {
                if (sequence === localCodingReadSequence) localSectionsApply(data, sequence);
            }).catch(function() {
                if (sequence === localCodingReadSequence && localSectionsReadFailed(sequence)) document.getElementById('error').textContent = localSectionCopy.reloadFailed;
            });
        }
        ['a','b'].forEach(function(key) {
            localSectionDefine(key, {form:key + '-form',status:key + '-status',path:'/' + key,field:'value',
                invalid:function(data) { return !!data.invalid && data.invalid.indexOf(key) >= 0; },
                stored:function(data) { return data.values[key]; },
                note:function(data) { return data.invalid && data.invalid.indexOf(key) >= 0 ? 'unreadable' : ''; },
                render:function(data, held) { if (!held) document.getElementById(key + '-value').value = data.values[key]; },
                controls:function() { ['value','save'].forEach(function(name) { document.getElementById(key + '-' + name).disabled = localSectionDisabled(key); }); }});
        });`);
    const el = (id: string) => dom.window.document.getElementById(id) as HTMLInputElement;
    const stored = (a: string, b: string, extra: object = {}) => ({ canManage: true, values: { a, b }, revisions: { a: "v-" + a, b: "v-" + b }, ...extra });
    return { w, requests, el, stored, status: (key: string) => el(key + "-status").textContent,
        last: () => requests[requests.length - 1],
        type: (key: string, value: string) => { el(key + "-value").value = value; el(key + "-value").dispatchEvent(new w.Event("input", { bubbles: true })); },
        read: async (data: unknown, origin?: string) => { w.loadLocalCoding(origin); await requests[requests.length - 1].ok(data); },
        save: (key: string) => { const value = el(key + "-value").value; w.localSectionSave(key, value, value); return requests[requests.length - 1]; } };
}

describe("holding edits", () => {
    it("an edit survives an automatic read and keeps its version; the other section adopts the read", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "draft");
        await f.read(f.stored("a2", "b2"));
        expect(f.el("a-value").value).toBe("draft");
        expect(f.el("b-value").value).toBe("b2");
        expect(f.save("a").body).toEqual({ value: "draft", revision: "v-a1" });
        expect(f.save("b").body).toEqual({ value: "b2", revision: "v-b2" });
    });
    it("choosing a prospective model to add is not an edit", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.el("a-add").dispatchEvent(new f.w.Event("change", { bubbles: true }));
        await f.read(f.stored("a2", "b1"));
        expect(f.el("a-value").value).toBe("a2");
    });
    it("a refusal survives a sibling's save and its reload", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "draft");
        await f.save("a").refuse(409, { error: "Preferences changed." });
        f.type("b", "b2");
        await f.save("b").ok({ saved: true });
        await f.last().ok(f.stored("a9", "b2"));
        expect(f.status("a")).toBe("Preferences changed.");
        expect(f.el("a-value").value).toBe("draft");
        expect(f.status("b")).toBe(LOCAL_SECTION_COPY.saved);
    });
});

describe("saving and settling", () => {
    it("locks only its own section, sends once, then settles from its read with the new version", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "a2");
        const post = f.save("a"), count = f.requests.length;
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saving);
        expect(f.el("a-save").disabled).toBe(true);
        expect(f.el("b-save").disabled).toBe(false);
        f.save("a");
        expect(f.requests).toHaveLength(count);
        await post.ok({ saved: true });
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saving);
        await f.last().ok(f.stored("a2", "b1"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saved);
        expect(f.el("a-save").disabled).toBe(false);
        expect(f.save("a").body.revision).toBe("v-a2");
    });
    it.each([
        ["a JSON refusal", (p: Pending) => p.refuse(409, { error: "Changed." }), "Changed."],
        ["an expired session with no JSON body", (p: Pending) => p.refuse(401), "Local coding request failed."],
        ["a network error", (p: Pending) => p.drop(), "network"],
    ])("%s restores the section with its draft and version", async (_name, answer, text) => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "draft");
        await answer(f.save("a"));
        expect(f.status("a")).toBe(text);
        expect(f.el("a-save").disabled).toBe(false);
        expect(f.el("a-value").value).toBe("draft");
        expect(f.save("a").body.revision).toBe("v-a1");
    });
    it("a stored value that differs from the save is shown, never reported as saved", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "mine");
        await f.save("a").ok({ saved: true });
        await f.last().ok(f.stored("theirs", "b1"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.changedElsewhere);
        expect(f.el("a-value").value).toBe("theirs");
        f.type("a", "again");
        expect(f.status("a")).toBe("");
    });
    it("its own read is discarded when a newer one starts; the newer one settles it, in either delivery order", async () => {
        for (const ownFirst of [true, false]) {
            const f = fixture();
            await f.read(f.stored("a1", "b1"));
            f.type("a", "a2");
            await f.save("a").ok({ saved: true });
            const own = f.last();
            f.w.loadLocalCoding();
            const newer = f.last();
            if (ownFirst) { await own.ok(f.stored("a2", "b1")); expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saving); }
            await newer.ok(f.stored("a2", "b3"));
            if (!ownFirst) await own.ok(f.stored("a2", "b1"));
            expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saved);
            expect(f.el("b-value").value).toBe("b3");
        }
    });
    it("a newer read that fails settles it without a read: draft and old version kept, never locked", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "a2");
        await f.save("a").ok({ saved: true });
        const own = f.last();
        f.w.loadLocalCoding();
        await f.last().drop();
        await own.ok(f.stored("a2", "b1"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.reloadFailedAfterSave);
        expect(f.el("a-save").disabled).toBe(false);
        await f.read(f.stored("a9", "b1"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.reloadFailedAfterSave);
        expect(f.el("a-value").value).toBe("a2");
        expect(f.save("a").body.revision).toBe("v-a1");
    });
    it("a save without an edit whose own read fails is held too, until a Reload", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        await f.save("a").ok({ saved: true });
        await f.last().drop();
        await f.read(f.stored("a9", "b1"));
        expect(f.el("a-value").value).toBe("a1");
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.reloadFailedAfterSave);
        await f.read(f.stored("a9", "b1"), "reload");
        expect(f.el("a-value").value).toBe("a9");
        expect(f.status("a")).toBe("");
    });
    it("a read that cannot be drawn never gives a section the version of values it does not show", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        const definition = f.w.localSections.a.definition, render = definition.render;
        definition.render = () => { throw new Error("cannot draw"); };
        await f.read(f.stored("a2", "b1"));
        definition.render = render;
        expect(f.el("a-value").value).toBe("a1");
        expect(f.save("a").body.revision).toBe("v-a1");
    });
    it("two accepted saves settle from one read", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "a2"); f.type("b", "b2");
        const a = f.save("a"), b = f.save("b");
        await a.ok({ saved: true }); await b.ok({ saved: true });
        await f.last().ok(f.stored("a2", "b2"));
        expect([f.status("a"), f.status("b")]).toEqual([LOCAL_SECTION_COPY.saved, LOCAL_SECTION_COPY.saved]);
    });
    it("a read started before the save was accepted cannot settle it", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "a2");
        const post = f.save("a");
        f.w.loadLocalCoding();
        const before = f.last();
        await before.ok(f.stored("a1", "b1"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saving);
        await post.ok({ saved: true });
        await f.last().ok(f.stored("a2", "b1"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saved);
    });
    it("a request that never answers is released by the deadline", async () => {
        vi.useFakeTimers();
        const f = fixture();
        f.w.setTimeout = setTimeout; f.w.clearTimeout = clearTimeout;
        await f.read(f.stored("a1", "b1"));
        f.type("a", "draft");
        f.save("a");
        await vi.advanceTimersByTimeAsync(LOCAL_SETTINGS_DEADLINE_MS - 1);
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saving);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.noAnswer);
        // Reload discards the edit, so it is only the way out when the second save is refused.
        const advice = f.status("a")!;
        expect(advice).toMatch(/save again/i);
        expect(advice.search(/save again/i)).toBeLessThan(advice.indexOf("Reload saved choices"));
        expect(advice).toMatch(/only if that save is refused, use Reload saved choices/i);
        expect(advice).toMatch(/discards unsaved edits/);
        expect(f.el("a-save").disabled).toBe(false);
        expect(f.el("a-value").value).toBe("draft");
    });
});

describe("outcomes", () => {
    async function saved() {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "a2");
        await f.save("a").ok({ saved: true });
        return f;
    }
    it("an unreadable record never confirms a save, even with equal substituted values, and drops an earlier Saved", async () => {
        const f = await saved();
        await f.last().ok(f.stored("a2", "b1", { invalid: ["a"] }));
        expect(f.status("a")).toBe("unreadable");
        const g = await saved();
        await g.last().ok(g.stored("a2", "b1"));
        await g.read(g.stored("a2", "b1", { invalid: ["a"] }));
        expect(g.status("a")).toBe("unreadable");
    });
    it("Saved stays while the stored value does, and goes on an edit or a different stored value", async () => {
        const f = await saved();
        await f.last().ok(f.stored("a2", "b1"));
        await f.read(f.stored("a2", "b2"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.saved);
        await f.read(f.stored("a3", "b2"));
        expect(f.status("a")).toBe("");
        const g = await saved();
        await g.last().ok(g.stored("a2", "b1"));
        g.type("a", "a4");
        expect(g.status("a")).toBe("");
    });
    it("a refusal and the failed-reload message stay after an edit, until a Reload", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        await f.save("a").refuse(409, { error: "Changed." });
        f.type("a", "more");
        expect(f.status("a")).toBe("Changed.");
        await f.read(f.stored("a2", "b1"), "reload");
        expect(f.status("a")).toBe("");
        expect(f.el("a-value").value).toBe("a2");
    });
});

describe("messages that name Reload", () => {
    it("say that it discards unsaved edits, and to save the other sections' edits first", () => {
        for (const text of [LOCAL_SECTION_COPY.reloadFailedAfterSave, MODEL_SAVE_CONFLICT]) {
            expect(text).toMatch(/save your other edits/i);
            expect(text.search(/save your other edits/i)).toBeLessThan(text.indexOf("Reload saved choices"));
            expect(text).toMatch(/discards unsaved edits/);
        }
    });
});

describe("Reload saved choices", () => {
    it("releases edits made before it, not edits or refusals after it", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "before");
        f.w.loadLocalCoding("reload");
        f.type("b", "after");
        await f.last().ok(f.stored("a2", "b2"));
        expect(f.el("a-value").value).toBe("a2");
        expect(f.el("b-value").value).toBe("after");
    });
    it("a refusal that arrives after the click is kept, with its draft", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "draft");
        const post = f.save("a");
        f.w.loadLocalCoding("reload");
        const reload = f.last();
        await post.refuse(409, { error: "Changed." });
        await reload.ok(f.stored("a2", "b1"));
        expect(f.status("a")).toBe("Changed.");
        expect(f.el("a-value").value).toBe("draft");
    });
    it("still releases when a newer read overtakes it, and is used up by that read", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "before");
        f.w.loadLocalCoding("reload");
        await f.read(f.stored("a2", "b1"));
        expect(f.el("a-value").value).toBe("a2");
        f.type("a", "later");
        await f.read(f.stored("a3", "b1"));
        expect(f.el("a-value").value).toBe("later");
    });
    it("does not release a section that is saving; the read that uses it up still settles a different stored value", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "mine");
        await f.save("a").ok({ saved: true });
        await f.read(f.stored("theirs", "b1"), "reload");
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.changedElsewhere);
    });
    it("is used up once applied: later reads neither clear new messages nor report a failed Reload", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"), "reload");
        f.type("a", "mine");
        await f.save("a").ok({ saved: true });
        await f.last().ok(f.stored("theirs", "b1"));
        await f.read(f.stored("theirs", "b2"));
        expect(f.status("a")).toBe(LOCAL_SECTION_COPY.changedElsewhere);
        f.w.loadLocalCoding();
        await f.last().drop();
        expect(f.el("error").textContent).toBe("");
    });
    it("a failed Reload keeps edits, says so, and never arms a later read", async () => {
        const f = fixture();
        await f.read(f.stored("a1", "b1"));
        f.type("a", "draft");
        f.w.loadLocalCoding("reload");
        await f.last().drop();
        expect(f.el("error").textContent).toBe(LOCAL_SECTION_COPY.reloadFailed);
        await f.read(f.stored("a2", "b1"));
        expect(f.el("a-value").value).toBe("draft");
    });
});
