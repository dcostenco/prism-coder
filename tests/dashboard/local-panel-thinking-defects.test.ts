/** Coder thinking on the page: next to a slow tuning save (neither section may erase or lock the other), and On with a model that cannot think. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closePanels, openPanel } from "../fixtures/localPanel.js";
import { closeOllamaShow, ollamaShow } from "../fixtures/ollamaShow.js";

afterEach(async () => { await closePanels(); await closeOllamaShow(); });

describe("Coder thinking beside a tuning save", () => {
    it("a refused thinking save keeps its message and choice when a delayed tuning save finishes", async () => {
        const p = await openPanel();
        p.choose("local-coder-thinking-select", "on");
        p.type("local-tuning-primaryRetryCount", "2");
        const tuning = p.hold("after", "/tuning-preferences");
        p.click("tuning"); await tuning.reached();
        await p.store("thinking", { coder: "off" });
        p.click("thinking");
        await vi.waitFor(() => expect(p.status("thinking")).toContain("Preferences changed"));
        await tuning.release(); await p.idle();
        expect(p.status("thinking")).toContain("Preferences changed");
        expect(p.el("local-coder-thinking-select").value).toBe("on");
    });
    it("a thinking refusal while tuning's own read is delayed does not leave tuning locked", async () => {
        const p = await openPanel();
        p.choose("local-coder-thinking-select", "on");
        p.type("local-tuning-primaryRetryCount", "2");
        const saved = p.hold("after", "/tuning-preferences");
        p.click("tuning"); await saved.reached();
        const read = p.hold("after", "", "GET");
        await saved.release(); await read.reached();
        await p.store("thinking", { coder: "off" });
        p.click("thinking");
        await vi.waitFor(() => expect(p.status("thinking")).toContain("Preferences changed"));
        await read.release(); await p.idle();
        expect(p.saveButton("tuning").disabled).toBe(false);
        p.type("local-tuning-primaryRetryCount", "0");
        expect((await p.save("tuning")).status).toBe(200);
        expect(p.status("thinking")).toContain("Preferences changed");
    });
});

describe("Coder thinking On with a saved Ollama coder model that cannot think", () => {
    it("the page names the model, keeps the choice on screen and stores nothing", async () => {
        const model = "synthetic-plain-coder:7b", ollama = await ollamaShow({ [model]: ["completion"] });
        vi.stubEnv("PRISM_LOCAL_LLM_URL", ollama.url);   // before openPanel: the address is read when the modules load
        const p = await openPanel({ coding: { backend: "ollama", source: "existing", models: { ollama: { coder: model } } } });
        p.choose("local-coder-thinking-select", "on");
        expect((await p.save("thinking")).status).toBe(400);
        expect(p.status("thinking")).toContain(model);
        expect(p.status("thinking")).toContain("On was not saved");
        expect(p.el("local-coder-thinking-select").value).toBe("on");
        expect(await p.raw("thinking")).toBe("<absent>");
        p.choose("local-coder-thinking-select", "off");
        expect((await p.save("thinking")).status).toBe(200);
        expect(p.status("thinking")).toBe("Saved. No models were loaded.");
    });
});
