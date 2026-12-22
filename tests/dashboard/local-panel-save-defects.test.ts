/** Lost edits, lost messages and wrong conflicts on the local AI panel, each as a user meets it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closePanels, MODELS, openPanel, PRIMARY } from "../fixtures/localPanel.js";

afterEach(closePanels);
const CONFLICT = "Preferences changed";

describe("local AI panel saves", () => {
    it("a refused fallback save keeps its message and draft when a delayed tuning save finishes", async () => {
        const p = await openPanel();
        p.addFallback("coder", MODELS[0]);
        p.type("local-tuning-primaryRetryCount", "2");
        const tuning = p.hold("after", "/tuning-preferences");
        p.click("tuning"); await tuning.reached();
        await p.store("fallbacks", { omlx: { reviewer: [MODELS[3]] } });
        p.click("fallbacks");
        await vi.waitFor(() => expect(p.status("fallbacks")).toContain(CONFLICT));
        await tuning.release(); await p.idle();
        expect(p.status("fallbacks")).toContain(CONFLICT);
        expect(p.fallbacks("coder")).toEqual([MODELS[0]]);
    });
    it("Check saved connection overtaking a tuning save's own read leaves tuning usable for the next save", async () => {
        const p = await openPanel();
        p.type("local-tuning-primaryRetryCount", "2");
        const saved = p.hold("after", "/tuning-preferences");
        p.click("tuning"); await saved.reached();
        const own = p.hold("after", "", "GET");
        await saved.release(); await own.reached();
        const check = p.hold("after", "", "GET");
        p.button("Check saved connection").click(); await check.reached(); await check.release();
        await own.release(); await p.idle();
        expect(p.saveButton("tuning").disabled).toBe(false);
        p.type("local-tuning-primaryRetryCount", "0");
        expect((await p.save("tuning")).status).toBe(200);
        expect(await p.raw("tuning")).toMatchObject({ primaryRetryCount: 0 });
    });
    it("a fallback list naming the primary coding model is refused by name, not silently shortened", async () => {
        const p = await openPanel();
        const reply = await p.postDirect("/fallback-preferences", "fallbacks", { fallbacks: { omlx: { coder: [PRIMARY, MODELS[0]] } } });
        expect(reply.status).toBe(400);
        expect(reply.data.error).toContain(PRIMARY);
        expect(await p.raw("fallbacks")).toBe("<absent>");
    });
    it("a fallback list naming the model an execution role assigns is refused", async () => {
        const p = await openPanel({ stored: { roles: { coder: { runtime: "omlx", model: MODELS[1] } } } });
        const reply = await p.postDirect("/fallback-preferences", "fallbacks", { fallbacks: { omlx: { coder: [MODELS[1]] } } });
        expect(reply.status).toBe(400);
        expect(reply.data.error).toContain(MODELS[1]);
        expect(await p.raw("fallbacks")).toBe("<absent>");
    });
    it("two sections edited on the same page both save", async () => {
        const p = await openPanel();
        p.addFallback("coder", MODELS[0]);
        p.type("local-tuning-primaryRetryCount", "2");
        const tuning = p.hold("after", "/tuning-preferences");
        p.click("tuning"); await tuning.reached();
        const fallback = p.click("fallbacks");
        await vi.waitFor(() => expect(fallback.status).toBeDefined());
        await tuning.release(); await p.idle();
        expect(fallback.status).toBe(200);
        expect(await p.raw("fallbacks")).toEqual({ omlx: { coder: [MODELS[0]] } });
        expect(await p.raw("tuning")).toMatchObject({ primaryRetryCount: 2 });
    });
    it("unticking a kept model the server no longer lists survives another section's save and is stored", async () => {
        const p = await openPanel({ stored: { keepLoaded: { omlx: { "synthetic-gone": { keepLoaded: true } } } } });
        p.box("synthetic-gone").click();
        p.type("local-tuning-primaryRetryCount", "2");
        await p.save("tuning");
        expect(p.box("synthetic-gone").checked).toBe(false);
        const post = await p.save("keepLoaded");
        expect(post.body.keepLoaded.omlx["synthetic-gone"]).toEqual({ keepLoaded: false });
        expect(JSON.stringify(await p.raw("keepLoaded"))).not.toContain("synthetic-gone");
    });
    it("the automatic safety model is not stored from a connection that was switched away meanwhile", async () => {
        const p = await openPanel();
        p.world.omlx = [{ id: PRIMARY, loaded: false }, { id: p.qualified, loaded: false }];
        p.world.duringOmlxInventory = async () => {
            p.world.duringOmlxInventory = undefined; p.world.omlx = [{ id: PRIMARY, loaded: false }];
            await p.store("models", { backend: "omlx", source: "managed", models: { omlx: { coder: PRIMARY } } });
        };
        p.type("local-tuning-primaryRetryCount", "2");
        expect((await p.save("tuning")).status).toBe(200);
        expect(await p.raw("classifier")).toBe("<absent>");
    });
});
