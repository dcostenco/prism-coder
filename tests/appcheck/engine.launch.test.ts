/** channel resolution and launch control with a fake launcher (no browser): no_executor, launch_denied, timeout, cancellation, late browsers closed. */
import { describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright-core";
import { launchInstalledBrowser, type LaunchFn } from "../../src/appcheck/engine.js";

const fakeBrowser = () => { const close = vi.fn(async () => {}); return { b: { version: () => "159.0.8154.59", close } as unknown as Browser, close }; };
const notFound = (ch: string) => new Error(`browserType.launch: Chromium distribution '${ch}' is not found at /Applications/X.app`);

describe("launchInstalledBrowser", () => {
    it("uses the first installed channel", async () => {
        const { b } = fakeBrowser();
        const launch = vi.fn<LaunchFn>(async o => { if (o.channel === "chrome") throw notFound("chrome"); return b; });
        const r = await launchInstalledBrowser({ deadlineAt: Date.now() + 1000, launch });
        expect(r).toMatchObject({ status: "ok", channel: "msedge", browser_version: "159.0.8154.59" });
        expect(launch.mock.calls.map(c => c[0])).toEqual([{ channel: "chrome", headless: true }, { channel: "msedge", headless: true }]);
    });
    it("no installed channel → no_executor naming what was tried; nothing else is attempted", async () => {
        const launch = vi.fn<LaunchFn>(async o => { throw notFound(o.channel); });
        expect(await launchInstalledBrowser({ deadlineAt: Date.now() + 1000, launch })).toEqual({ status: "no_executor", tried: ["chrome", "msedge"] });
    });
    it("any other launch failure → launch_denied, without trying another channel or retrying", async () => {
        const launch = vi.fn<LaunchFn>(async () => { throw new Error("Target page, context or browser has been closed: sandbox denied"); });
        expect(await launchInstalledBrowser({ deadlineAt: Date.now() + 1000, launch })).toEqual({ status: "launch_denied", channel: "chrome" });
        expect(launch).toHaveBeenCalledTimes(1);
    });
    it("an already expired deadline → timeout without any launch", async () => {
        const launch = vi.fn<LaunchFn>(async () => fakeBrowser().b);
        expect(await launchInstalledBrowser({ deadlineAt: Date.now() - 1, launch })).toEqual({ status: "timeout" });
        expect(launch).not.toHaveBeenCalled();
    });
    it("a launch slower than the deadline → timeout, and the late browser is closed when it arrives", async () => {
        const { b, close } = fakeBrowser();
        let arrive!: (v: Browser) => void;
        const launch: LaunchFn = () => new Promise(r => { arrive = r; });
        expect(await launchInstalledBrowser({ deadlineAt: Date.now() + 30, launch })).toEqual({ status: "timeout" });
        arrive(b); await new Promise(r => setTimeout(r, 10));
        expect(close).toHaveBeenCalledTimes(1);
    });
    it("cancellation before the launch resolves → cancelled, and the late browser is closed", async () => {
        const { b, close } = fakeBrowser();
        let arrive!: (v: Browser) => void;
        const ac = new AbortController();
        const pending = launchInstalledBrowser({ deadlineAt: Date.now() + 5000, signal: ac.signal, launch: () => new Promise(r => { arrive = r; }) });
        ac.abort();
        expect(await pending).toEqual({ status: "cancelled" });
        arrive(b); await new Promise(r => setTimeout(r, 10));
        expect(close).toHaveBeenCalledTimes(1);
    });
    it("an already-cancelled signal launches nothing", async () => {
        const launch = vi.fn<LaunchFn>();
        const ac = new AbortController(); ac.abort();
        expect(await launchInstalledBrowser({ deadlineAt: Date.now() + 1000, signal: ac.signal, launch })).toEqual({ status: "cancelled" });
        expect(launch).not.toHaveBeenCalled();
    });
});
