/** How every settings section of the local AI panel holds edits, saves, settles and reloads, against the real router and store. */
import { afterEach, describe, expect, it } from "vitest";
import { closePanels, CODING, GIB, MODELS, OLLAMA, openPanel, PRIMARY } from "../fixtures/localPanel.js";

afterEach(closePanels);
type Panel = Awaited<ReturnType<typeof openPanel>>;
type Section = Parameters<Panel["save"]>[0];
const CONFLICT = "Preferences changed", SAVED = "Saved. No models were loaded.", SAVING = "Saving…", ELSEWHERE = "changed elsewhere";
const role = (runtime: string, model?: string) => JSON.stringify(model ? { runtime, model } : { runtime });

/** One ordinary edit per section: how a user makes it, how the page shows it, what is stored, and another client's change. */
const EDITS: Record<Section, { edit: (p: Panel) => void; shown: (p: Panel) => unknown; draft: unknown; stored: unknown; other: unknown; otherShown: unknown }> = {
    models: { edit: p => p.choose("local-coding-omlx-reviewer", MODELS[0]), shown: p => p.el("local-coding-omlx-reviewer").value, draft: MODELS[0],
        stored: { ...CODING, models: { omlx: { coder: PRIMARY, reviewer: MODELS[0] }, ollama: {} } }, other: { ...CODING, models: { omlx: { coder: PRIMARY, reviewer: MODELS[3] } } }, otherShown: MODELS[3] },
    roles: { edit: p => p.choose("execution-role-coder", role("omlx", MODELS[0])), shown: p => p.el("execution-role-coder").value, draft: role("omlx", MODELS[0]),
        stored: { coder: { runtime: "omlx", model: MODELS[0] }, reviewer: { runtime: "auto" } }, other: { coder: { runtime: "synalux" } }, otherShown: role("synalux") },
    fallbacks: { edit: p => p.addFallback("coder", MODELS[0]), shown: p => p.fallbacks("coder"), draft: [MODELS[0]],
        stored: { omlx: { coder: [MODELS[0]] } }, other: { omlx: { coder: [MODELS[3]] } }, otherShown: [MODELS[3]] },
    keepLoaded: { edit: p => p.box(MODELS[0]).click(), shown: p => p.box(MODELS[0]).checked, draft: true,
        stored: { omlx: { [MODELS[0]]: { keepLoaded: true } } }, other: { omlx: { [MODELS[3]]: { keepLoaded: true } } }, otherShown: false },
    tuning: { edit: p => p.type("local-tuning-primaryRetryCount", "2"), shown: p => p.el("local-tuning-primaryRetryCount").value, draft: "2",
        stored: expect.objectContaining({ primaryRetryCount: 2 }), other: { primaryRetryCount: 0 }, otherShown: "0" },
    classifier: { edit: p => p.choose("local-classifier-select", MODELS[0]), shown: p => p.el("local-classifier-select").value, draft: MODELS[0], stored: MODELS[0], other: MODELS[3], otherShown: MODELS[3] },
    ollamaClassifier: { edit: p => p.choose("local-ollama-classifier-select", OLLAMA[0]), shown: p => p.el("local-ollama-classifier-select").value, draft: OLLAMA[0], stored: OLLAMA[0], other: OLLAMA[1], otherShown: OLLAMA[1] },
    thinking: { edit: p => p.choose("local-coder-thinking-select", "off"), shown: p => p.el("local-coder-thinking-select").value, draft: "off", stored: { coder: "off" }, other: { coder: "on" }, otherShown: "on" },
};
const SECTIONS = Object.keys(EDITS) as Section[];
const sibling = (section: Section): Section => section === "tuning" ? "roles" : "tuning";

describe.each(SECTIONS)("%s", section => {
    const { edit, shown, draft, stored, other, otherShown } = EDITS[section];
    it("saves an edit, reports it, and saves again from the new version", async () => {
        const p = await openPanel();
        edit(p);
        expect((await p.save(section)).status).toBe(200);
        expect(await p.raw(section)).toEqual(stored);
        expect(p.status(section)).toBe(SAVED);
        expect(p.saveButton(section).disabled).toBe(false);
        expect((await p.save(section)).status).toBe(200);
    });
    it("keeps an unsaved edit through polling, a sibling's save and a failed read", async () => {
        const p = await openPanel();
        edit(p);
        await p.poll();
        EDITS[sibling(section)].edit(p);
        await p.save(sibling(section));
        p.failNextRead(); await p.poll();
        expect(shown(p)).toEqual(draft);
        expect(p.saveButton(section).disabled).toBe(false);
        expect((await p.save(section)).status).toBe(200);
        expect(await p.raw(section)).toEqual(stored);
    });
    it("refuses over another client's change, keeps the draft and message through a sibling's save, and Reload releases it", async () => {
        const p = await openPanel();
        edit(p);
        await p.store(section, other);
        await p.poll();
        expect((await p.save(section)).status).toBe(409);
        await p.save(sibling(section));
        expect(p.status(section)).toContain(CONFLICT);
        expect(shown(p)).toEqual(draft);
        expect(await p.raw(section)).toEqual(other);
        p.button("Reload saved choices").click(); await p.idle();
        expect(p.status(section)).not.toContain(CONFLICT);
        expect(shown(p)).toEqual(otherShown);
        edit(p);
        expect((await p.save(section)).status).toBe(200);
    });
    it("shows a clean section's stored change, and locks only itself while saving", async () => {
        const p = await openPanel();
        await p.store(section, other); await p.poll();
        expect(shown(p)).toEqual(otherShown);
        edit(p);
        const gate = p.hold("before", { models: "/model-preferences", roles: "/role-preferences", fallbacks: "/fallback-preferences", keepLoaded: "/keep-loaded-preferences", tuning: "/tuning-preferences", classifier: "/classifier-preference", ollamaClassifier: "/ollama-classifier-preference", thinking: "/thinking-preferences" }[section]);
        p.click(section); await gate.reached();
        expect(p.status(section)).toBe(SAVING);
        p.click(section, false);
        for (const one of SECTIONS) expect(p.saveButton(one).disabled, one).toBe(one === section);
        expect((p.button("Check saved connection") as HTMLButtonElement).disabled).toBe(false);
        expect((p.button("Reload saved choices") as HTMLButtonElement).disabled).toBe(false);
        await gate.release(); await p.idle();
        expect(p.status(section)).toBe(SAVED);
    });
    it("a value another client stored right after the save is shown, not reported as saved", async () => {
        const p = await openPanel();
        edit(p);
        const path = p.hold("before", "", "GET");
        p.click(section); await path.reached();
        await p.store(section, other);
        await path.release(); await p.idle();
        expect(p.status(section)).toContain(ELSEWHERE);
        expect(shown(p)).toEqual(otherShown);
    });
});

describe("unreadable stored records", () => {
    it.each([["fallbacks", "{\"omlx\":7}"], ["keepLoaded", "[]"], ["tuning", "{\"maxFallbacks\":\"x\"}"], ["classifier", "not a model id"], ["ollamaClassifier", "not a model id"], ["thinking", "{\"coder\":\"sometimes\"}"]] as const)(
        "%s: a record that turned unreadable is never reported as saved, and saving repairs it", async (section, broken) => {
            const p = await openPanel();
            EDITS[section].edit(p);
            await p.save(section);
            expect(p.status(section)).toBe(SAVED);
            await p.store(section, broken); await p.poll();
            expect(p.status(section)).not.toContain("Saved.");
            expect(p.status(section)).toMatch(/could not be read|not a valid model ID/);
            EDITS[section].edit(p);
            expect((await p.save(section)).status).toBe(200);
            expect(await p.raw(section)).toEqual(EDITS[section].stored);
        });
    it("a save whose own read finds the record unreadable is not reported as saved, even when the defaults equal it", async () => {
        const p = await openPanel();
        const read = p.hold("before", "", "GET");
        p.click("tuning"); await read.reached();
        await p.store("tuning", "{broken");
        await read.release(); await p.idle();
        expect(p.status("tuning")).toContain("could not be read");
    });
});

describe("shared data moves under a held draft", () => {
    it("fallbacks: the limit from a tuning save and the primary from a role change refresh around the draft", async () => {
        const p = await openPanel();
        p.addFallback("coder", MODELS[0]); p.addFallback("coder", MODELS[1]);
        p.type("local-tuning-maxFallbacks", "1"); await p.save("tuning");
        expect(p.fallbacks("coder")).toEqual([MODELS[0], MODELS[1]]);
        expect(p.el("local-fallback-coder-detail").textContent).toContain("over its limit");
        expect(p.el("local-fallback-coder-add").disabled).toBe(true);
        expect((await p.save("fallbacks")).status).toBe(400);
        p.fallbackButton("coder", "Move up", MODELS[1]).click();
        expect(p.fallbacks("coder")).toEqual([MODELS[1], MODELS[0]]);
        p.choose("execution-role-coder", role("omlx", MODELS[1])); await p.save("roles");
        p.fallbackButton("coder", "Remove", MODELS[0]).click();
        expect((await p.save("fallbacks")).status).toBe(400);
        expect(p.status("fallbacks")).toContain(MODELS[1] + " is the primary coder model");
        expect(p.el("local-fallback-coder-list").textContent).toContain("Remove it before saving");
        p.fallbackButton("coder", "Remove", MODELS[1]).click(); p.addFallback("coder", MODELS[0]);
        expect((await p.save("fallbacks")).status).toBe(200);
        expect(await p.raw("fallbacks")).toEqual({ omlx: { coder: [MODELS[0]] } });
    });
    it("fallbacks: the model chosen to add stays chosen across a read, without holding the list", async () => {
        const p = await openPanel();
        p.choose("local-fallback-coder-add", MODELS[2]);
        await p.store("fallbacks", { omlx: { coder: [MODELS[3]] } }); await p.poll();
        expect(p.fallbacks("coder")).toEqual([MODELS[3]]);
        expect(p.el("local-fallback-coder-add").value).toBe(MODELS[2]);
    });
    it("fallbacks: a role that runs elsewhere says when the list still applies, and every role says the primary is skipped", async () => {
        const p = await openPanel({ stored: { roles: { coder: { runtime: "ollama", model: OLLAMA[0] } } } });
        expect(p.el("local-fallback-coder-detail").textContent).toContain("uses another runtime");
        expect(p.el("local-fallback-reviewer-detail").textContent).not.toContain("uses another runtime");
        for (const one of ["coder", "reviewer"]) expect(p.el(`local-fallback-${one}-detail`).textContent).toContain("is always skipped");
        const auto = await openPanel({ coding: { backend: "ollama", source: "existing" }, stored: { roles: { coder: { runtime: "auto" }, reviewer: { runtime: "omlx", model: MODELS[0] } } } });
        expect(auto.el("local-fallback-coder-detail").textContent).toContain("uses another runtime");
        expect(auto.el("local-fallback-reviewer-detail").textContent).not.toContain("uses another runtime");
    });
    it("keep loaded: a new tick on a model that disappears stays visible and can be unticked", async () => {
        const p = await openPanel();
        p.box(MODELS[2]).click();
        p.world.omlx = [{ id: PRIMARY, loaded: false }]; await p.poll();
        expect(p.box(MODELS[2]).checked).toBe(true);
        expect(p.box(MODELS[2]).disabled).toBe(false);
        p.box(MODELS[2]).click();
        await p.save("keepLoaded");
        expect(await p.raw("keepLoaded")).toEqual({});
    });
    it("keep loaded: the same ID on both backends is two choices, and only changes are sent", async () => {
        const p = await openPanel({ stored: { keepLoaded: { omlx: { [MODELS[0]]: { keepLoaded: true } }, ollama: { constructor: { keepLoaded: true } } } } });
        p.world.ollama = [{ id: MODELS[0], loaded: false }, { id: "constructor", loaded: false }]; await p.poll();
        expect(p.box(MODELS[0], "ollama").checked).toBe(false);
        p.box(MODELS[0], "omlx").click(); p.box(MODELS[0], "ollama").click();
        const post = await p.save("keepLoaded");
        expect(post.body.keepLoaded).toEqual({ omlx: { [MODELS[0]]: { keepLoaded: false } }, ollama: { [MODELS[0]]: { keepLoaded: true }, constructor: { keepLoaded: true } } });
        expect(p.status("keepLoaded")).toBe(SAVED);
        expect(p.box("constructor", "ollama").checked).toBe(true);
    });
    it("keep loaded: a release still fits with the largest inventory the save accepts", async () => {
        const p = await openPanel({ stored: { keepLoaded: { omlx: { "synthetic-gone": { keepLoaded: true } } } } });
        p.world.omlx = Array.from({ length: 1024 }, (_v, index) => ({ id: "synthetic-many-" + index, loaded: false })); await p.poll();
        p.box("synthetic-gone").click();
        expect((await p.save("keepLoaded")).status).toBe(200);
        expect(await p.raw("keepLoaded")).toEqual({});
    });
    it("tuning: half-typed input survives a read, and an empty value is refused without sending", async () => {
        const p = await openPanel();
        p.type("local-tuning-reserveBytes", "6."); const typed = p.el("local-tuning-reserveBytes").value;
        await p.poll();
        expect(p.el("local-tuning-reserveBytes").value).toBe(typed);
        p.type("local-tuning-reserveBytes", "");
        p.click("tuning", false);
        expect(p.status("tuning")).toContain("Enter a number");
        p.type("local-tuning-reserveBytes", "6");
        await p.save("tuning");
        expect(await p.raw("tuning")).toMatchObject({ reserveBytes: 6 * GIB });
    });
    it("roles: a drafted model that disappears keeps its label and says so in the detail", async () => {
        const p = await openPanel({ stored: { roles: { coder: { runtime: "omlx", model: "synthetic-gone" } } } });
        expect(p.el("execution-role-coder-detail").textContent).toContain("Unavailable saved choice");
        p.choose("execution-role-coder", role("omlx", MODELS[2]));
        p.world.omlx = [{ id: PRIMARY, loaded: false }]; await p.poll();
        const select = p.el<HTMLSelectElement>("execution-role-coder");
        expect(select.value).toBe(role("omlx", MODELS[2]));
        expect(select.selectedOptions[0].textContent).toBe("omlx · " + MODELS[2]);
    });
    it("main form: a draft's memory text matches it, and a failed inventory says unknown rather than unavailable", async () => {
        const p = await openPanel();
        p.choose("local-coding-omlx-reviewer", MODELS[0]);
        p.world.omlx = [{ id: PRIMARY, loaded: false, weightBytes: GIB }]; await p.poll();
        const select = p.el<HTMLSelectElement>("local-coding-omlx-reviewer");
        expect(select.selectedOptions[0].textContent).toBe("Unavailable: " + MODELS[0]);
        expect(p.el("local-coding-omlx-reviewer-memory").textContent).toContain("unavailable");
        p.world.omlx = new Error("offline"); await p.poll();
        expect(select.selectedOptions[0].textContent).toBe("Availability unknown: " + MODELS[0]);
    });
});

describe("safety models", () => {
    it("the note describes the displayed choice and the current inventory", async () => {
        const p = await openPanel();
        p.choose("local-classifier-select", MODELS[0]);
        expect(p.el("local-classifier-detail").textContent).toContain("not qualified");
        p.world.omlx = [{ id: PRIMARY, loaded: false }]; await p.poll();
        expect(p.el("local-classifier-detail").textContent).toContain("The chosen safety model is not listed");
        expect(p.el("local-classifier-select").value).toBe(MODELS[0]);
    });
    it("an invalid environment override shows no model, never the saved one, and locks the choice", async () => {
        const p = await openPanel({ env: { PRISM_OMLX_CLASSIFIER_MODEL: "not a model id" }, stored: { classifier: MODELS[0] } });
        expect(p.el("local-classifier-select").value).toBe("");
        expect(p.el("local-classifier-select").disabled).toBe(true);
        expect(p.saveButton("classifier").disabled).toBe(true);
        expect(p.el("local-classifier-detail").textContent).toContain("PRISM_OMLX_CLASSIFIER_MODEL");
    });
    it("a policy lock shows the saved model and stays read-only while other sections save", async () => {
        const p = await openPanel({ env: { PRISM_OMLX_CLASSIFIER_POLICY_FILE: "/nonexistent/policy.txt", PRISM_OMLX_CLASSIFIER_POLICY_SHA256: "0".repeat(64) }, stored: { classifier: MODELS[0] } });
        expect(p.el("local-classifier-select").value).toBe(MODELS[0]);
        p.type("local-tuning-primaryRetryCount", "2"); await p.save("tuning");
        expect(p.saveButton("classifier").disabled).toBe(true);
        expect(p.status("tuning")).toBe(SAVED);
    });
    it("a namespaced Ollama model counts as installed and as the saved choice", async () => {
        const p = await openPanel({ stored: { ollamaClassifier: "vendor/" + OLLAMA[0] } });
        const select = p.el<HTMLSelectElement>("local-ollama-classifier-select");
        expect(select.selectedOptions[0].textContent).toBe("vendor/" + OLLAMA[0]);
        expect(p.el("local-ollama-classifier-detail").textContent).not.toContain("not installed");
        // Saving it unchanged is accepted, as the page says it is installed.
        expect((await p.save("ollamaClassifier")).status).toBe(200);
        expect(p.status("ollamaClassifier")).toBe(SAVED);
    });
    it("a draft chosen before another section's save filled the empty choice is refused, not stored over it", async () => {
        const o = await openPanel();
        o.world.ollama = [...(o.world.ollama as any[]), { id: o.qualifiedOllama, loaded: false }];
        o.choose("local-ollama-classifier-select", OLLAMA[0]);
        o.type("local-tuning-primaryRetryCount", "2"); await o.save("tuning");
        expect(await o.raw("ollamaClassifier")).toBe(o.qualifiedOllama);
        expect((await o.save("ollamaClassifier")).status).toBe(409);
        expect(o.el("local-ollama-classifier-select").value).toBe(OLLAMA[0]);
        const p = await openPanel();
        p.world.omlx = [...(p.world.omlx as any[]), { id: p.qualified, loaded: false }];
        p.choose("local-classifier-select", MODELS[0]);
        p.type("local-tuning-primaryRetryCount", "2"); await p.save("tuning");
        expect(await p.raw("classifier")).toBe(p.qualified);
        expect((await p.save("classifier")).status).toBe(409);
        expect(p.status("classifier")).toContain(CONFLICT);
        expect(p.el("local-classifier-select").value).toBe(MODELS[0]);
    });
    it("an empty choice is refused without sending, and a poll keeps the message", async () => {
        const p = await openPanel();
        p.click("classifier", false); p.click("ollamaClassifier", false);
        await p.poll();
        expect(p.status("classifier")).toContain("Without a choice");
        expect(p.status("ollamaClassifier")).toContain("Choose one of the models Ollama lists");
    });
});

describe("Reload saved choices, the connection and the environment", () => {
    it("Reload releases earlier edits but not one made after the click", async () => {
        const p = await openPanel();
        p.type("local-tuning-primaryRetryCount", "2");
        const reload = p.hold("before", "", "GET");
        p.button("Reload saved choices").click(); await reload.reached();
        p.choose("execution-role-coder", role("synalux"));
        await reload.release(); await p.idle();
        expect(p.el("local-tuning-primaryRetryCount").value).not.toBe("2");
        expect(p.el("execution-role-coder").value).toBe(role("synalux"));
    });
    it.each([["tuning", "/tuning-preferences"], ["thinking", "/thinking-preferences"]] as const)("%s: a refusal that arrives after Reload was clicked is kept with its draft", async (section, path) => {
        const p = await openPanel(), { edit, shown, draft, other } = EDITS[section];
        edit(p);
        await p.store(section, other);
        const save = p.hold("after", path), reload = p.hold("after", "", "GET");
        p.click(section); await save.reached();
        p.button("Reload saved choices").click(); await reload.reached();
        await save.release(); await reload.release(); await p.idle();
        expect(p.status(section)).toContain(CONFLICT);
        expect(shown(p)).toEqual(draft);
    });
    it("a thinking save never fills an empty safety model, unlike the other saves", async () => {
        const p = await openPanel();
        p.world.omlx = [{ id: p.qualified, loaded: false }];
        EDITS.thinking.edit(p); await p.save("thinking");
        expect(await p.raw("classifier")).toBe("<absent>");
        EDITS.tuning.edit(p); await p.save("tuning");
        expect(await p.raw("classifier")).toBe(p.qualified);
    });
    it("a failed Reload keeps edits, says so, leaves Save usable, and a later poll does not discard them", async () => {
        const p = await openPanel();
        p.type("local-tuning-primaryRetryCount", "2");
        p.failNextRead(); p.button("Reload saved choices").click(); await p.idle();
        expect(p.el("local-coding-error").textContent).toContain("your edits are kept");
        for (const one of SECTIONS) expect(p.saveButton(one).disabled, one).toBe(false);
        await p.poll();
        expect(p.el("local-tuning-primaryRetryCount").value).toBe("2");
    });
    it("a save's failed own read settles it: saved but not reloaded, usable, draft kept", async () => {
        const p = await openPanel();
        p.type("local-tuning-primaryRetryCount", "2");
        p.failNextRead(); await p.save("tuning");
        expect(p.status("tuning")).toContain("could not reload");
        expect(p.saveButton("tuning").disabled).toBe(false);
        expect(await p.raw("tuning")).toMatchObject({ primaryRetryCount: 2 });
        p.button("Reload saved choices").click(); await p.idle();
        expect(p.status("tuning")).toBe("");
        expect(p.el("local-tuning-primaryRetryCount").value).toBe("2");
    });
    it("the connection selector follows a switch made elsewhere, unless the user has chosen another server", async () => {
        const p = await openPanel();
        await p.store("models", { ...CODING, source: "managed" }); await p.poll();
        expect(p.el("local-coding-source").value).toBe("managed");
        p.choose("local-coding-source", "existing"); await p.poll();
        expect(p.el("local-coding-source").value).toBe("existing");
    });
    it("a switch made elsewhere while a preview is being checked ends that check instead of leaving it waiting", async () => {
        const p = await openPanel(), preview = p.hold("after", "/connection-preview?source=existing", "GET");
        p.el("local-ai-preview-button").click(); await preview.reached();
        expect(p.el("local-ai-preview").textContent).toContain("Checking connection");
        const read = p.hold("after", "", "GET");
        await p.store("models", { ...CODING, source: "managed" });
        p.w.loadLocalCoding(); await read.reached(); await read.release();
        await preview.release(); await p.idle();
        expect(p.el("local-coding-source").value).toBe("managed");
        expect(p.el("local-ai-preview").textContent).toContain("Preview the effect");
        expect(p.el("local-ai-activate").disabled).toBe(true);
    });
    it("a failed page read leaves a preview that is still being checked, and still removes a finished one", async () => {
        const p = await openPanel(), preview = p.hold("after", "/connection-preview?source=existing", "GET");
        p.el("local-ai-preview-button").click(); await preview.reached();
        p.failNextRead(); await p.w.loadLocalCoding();
        expect(p.el("local-coding-error").textContent).not.toBe("");
        expect(p.el("local-ai-preview").textContent).toContain("Checking connection");
        await preview.release(); await p.idle();
        expect(p.el("local-ai-preview").textContent).toContain("Ready to use");
        expect((p.el("local-ai-activate") as HTMLButtonElement).disabled).toBe(false);
        p.failNextRead(); await p.poll();
        expect(p.el("local-ai-preview").textContent).toContain("Preview the effect");
        expect((p.el("local-ai-activate") as HTMLButtonElement).disabled).toBe(true);
    });
    it("a late answer to an earlier preview does not remove the current one", async () => {
        const p = await openPanel(), earlier = p.hold("after", "/connection-preview?source=existing", "GET");
        p.el("local-ai-preview-button").click(); await earlier.reached();
        const current = p.hold("after", "/connection-preview?source=managed", "GET");
        p.choose("local-coding-source", "managed"); p.el("local-ai-preview-button").click();
        await current.reached(); await current.release();
        expect(p.el("local-ai-activate").disabled).toBe(false);
        await earlier.release(); await p.idle();
        expect(p.el("local-ai-activate").disabled).toBe(false);
    });
    it("a late failure of an earlier preview does not replace the current one's text", async () => {
        const p = await openPanel(), earlier = p.hold("after", "/connection-preview?source=existing", "GET");
        p.world.unreachableSource = "existing";
        p.el("local-ai-preview-button").click(); await earlier.reached();
        p.choose("local-coding-source", "managed");
        const current = p.hold("after", "/connection-preview?source=managed", "GET");
        p.el("local-ai-preview-button").click(); await current.reached(); await current.release();
        const text = p.el("local-ai-preview").textContent;
        expect(text).toContain("Effective coding backend");
        await earlier.release(); await p.idle();
        expect(p.el("local-ai-preview").textContent).toBe(text);
    });
    it("a late failure of an earlier preview of the same server does not replace the newer one", async () => {
        const p = await openPanel(), earlier = p.hold("after", "/connection-preview?source=existing", "GET");
        p.world.unreachableSource = "existing";
        p.el("local-ai-preview-button").click(); await earlier.reached();
        p.world.unreachableSource = undefined;
        const current = p.hold("after", "/connection-preview?source=existing", "GET");
        p.el("local-ai-preview-button").click(); await current.reached(); await current.release();
        const text = p.el("local-ai-preview").textContent;
        expect(text).toContain("Effective coding backend");
        await earlier.release(); await p.idle();
        expect(p.el("local-ai-preview").textContent).toBe(text);
        expect(p.el("local-ai-activate").disabled).toBe(false);
    });
    it("a setup error stays through automatic reads and goes with Reload", async () => {
        const p = await openPanel();
        await p.w.localCodingAction("no-such-action"); await p.idle();
        const error = p.el("local-coding-error").textContent;
        expect(error).toBeTruthy();
        await p.poll();
        expect(p.el("local-coding-error").textContent).toBe(error);
        p.button("Reload saved choices").click(); await p.idle();
        expect(p.el("local-coding-error").textContent).toBe("");
    });
    it("an image save never touches a coding version, and an older activation preview then needs refreshing", async () => {
        const p = await openPanel();
        await p.w.loadLocalImages(true);
        p.choose("local-coding-source", "managed"); p.el("local-ai-preview-button").click(); await p.idle();
        expect(p.el("local-ai-activate").disabled).toBe(false);
        p.type("local-tuning-primaryRetryCount", "2");
        p.el("local-image-backend").value = "omlx"; await p.w.saveLocalImages({ preventDefault() {} }); await p.idle();
        p.el("local-ai-activate").click(); await p.idle();
        expect(p.el("local-ai-preview").textContent).toContain("Refresh the connection preview");
        expect((await p.save("tuning")).status).toBe(200);
    });
    it("activating a connection keeps unsaved edits, and a later model save keeps the activated source", async () => {
        const p = await openPanel();
        p.type("local-tuning-primaryRetryCount", "2");
        p.choose("local-coding-source", "managed"); p.el("local-ai-preview-button").click(); await p.idle();
        await p.poll();
        expect(p.el("local-ai-activate").disabled).toBe(false);
        p.el("local-ai-activate").click(); await p.idle();
        expect(await p.raw("models")).toMatchObject({ source: "managed" });
        expect(p.el("local-tuning-primaryRetryCount").value).toBe("2");
        p.choose("local-coding-omlx-reviewer", MODELS[0]);
        expect((await p.save("models")).status).toBe(200);
        expect(await p.raw("models")).toMatchObject({ source: "managed", models: { omlx: { reviewer: MODELS[0] } } });
    });
    it("a backend override that conflicts with an exact choice restricts only the backend selector; a held model draft can be saved", async () => {
        const p = await openPanel({ env: { PRISM_LOCAL_CODING_BACKEND: "omlx" }, coding: { backend: "ollama", source: "existing", models: { ollama: { coder: OLLAMA[0] } } } });
        expect(p.el("local-coding-error").textContent).toContain("Backend preference inspection failed");
        expect(p.el("local-coding-backend").disabled).toBe(true);
        p.choose("local-coding-ollama-coder", ""); await p.poll();
        expect(p.el("local-coding-ollama-coder").value).toBe("");
        expect(p.el("local-coding-saved").textContent).toContain("Environment override: omlx");
        expect((await p.save("models")).status).toBe(200);
        expect(p.el("local-coding-error").textContent).toBe("");
    });
    it("the main form reports in its own status line, not among setup errors", async () => {
        const p = await openPanel();
        p.choose("local-coding-omlx-reviewer", MODELS[0]);
        await p.store("models", { ...CODING, models: { omlx: { coder: MODELS[1] } } });
        await p.save("models");
        expect(p.status("models")).toContain(CONFLICT);
        expect(p.el("local-coding-error").textContent).toBe("");
    });
});
