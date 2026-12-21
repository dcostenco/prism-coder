/** Coder thinking next to a slow tuning save: neither section may erase or lock the other. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closePanels, openPanel } from "../fixtures/localPanel.js";

afterEach(closePanels);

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
