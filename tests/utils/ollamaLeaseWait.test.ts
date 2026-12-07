/** An ordinary Ollama call waits for the device, bounded, while another process unloads what it used, instead of failing at once. Real leases on a port of their own. */
import { describe, expect, it } from "vitest";
import { createServer } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOmlxLease, withOllamaResourceLease, _setOrdinaryLeaseForTest } from "../../src/utils/omlxProvider.js";
import { callLayer1 } from "../../src/utils/layer1.js";

async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise<void>(resolve => server.close(() => resolve()));
    return port;
}
describe("waiting for the device", () => {
    it("runs once the holder lets go, within the wait", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        let ran = false;
        const waiting = withOllamaResourceLease(async () => { ran = true; return "served"; }, port, stateDirectory, 5_000);
        await new Promise(resolve => setTimeout(resolve, 250));
        expect(ran).toBe(false);
        await holder();
        expect(await waiting).toBe("served");
        expect(ran).toBe(true);
    });
    it("gives up as busy (not as a timeout) when the holder never does, and runs nothing", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        let ran = false;
        const started = Date.now();
        await expect(withOllamaResourceLease(async () => { ran = true; }, port, stateDirectory, 300)).rejects.toThrow("omlx_resource_busy");
        expect(ran).toBe(false);
        expect(Date.now() - started).toBeLessThan(2_000);
        await holder();
    });
    it("never waits past the caller's own deadline, and says busy", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        let ran = false;
        const started = Date.now();
        // The default wait is 6 s; the caller has 300 ms.
        await expect(withOllamaResourceLease(async () => { ran = true; }, port, stateDirectory, undefined, { deadlineMs: Date.now() + 300 }))
            .rejects.toMatchObject({ reason: "omlx_resource_busy" });
        expect(ran).toBe(false);
        expect(Date.now() - started).toBeLessThan(2_000);
        await holder();
    });
    it("ends the wait when the caller cancels, as cancelled", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        const controller = new AbortController();
        const started = Date.now();
        const waiting = withOllamaResourceLease(async () => "never", port, stateDirectory, undefined, { signal: controller.signal });
        setTimeout(() => controller.abort(), 200);
        await expect(waiting).rejects.toMatchObject({ reason: "omlx_task_cancelled" });
        expect(Date.now() - started).toBeLessThan(2_000);
        await holder();
    });
    it("a joiner's wait is its own: with a shorter deadline it gives up alone, and the first caller keeps waiting and runs", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        const ran: string[] = [];
        const first = withOllamaResourceLease(async () => { ran.push("first"); return "first"; }, port, stateDirectory, 5_000);
        const began = Date.now();
        const joiner = withOllamaResourceLease(async () => { ran.push("joiner"); }, port, stateDirectory, 5_000, { deadlineMs: Date.now() + 250 });
        await expect(joiner).rejects.toMatchObject({ reason: "omlx_resource_busy" });
        expect(Date.now() - began).toBeLessThan(2_000);
        // The first caller is still waiting, and gets the device when the holder lets go.
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(ran).toEqual([]);
        await holder();
        expect(await first).toBe("first");
        expect(ran).toEqual(["first"]);
    });
    it("the first caller giving up does not end a joiner's wait either", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        const first = withOllamaResourceLease(async () => "first", port, stateDirectory, 5_000, { deadlineMs: Date.now() + 200 });
        const joiner = withOllamaResourceLease(async () => "joiner", port, stateDirectory, 5_000);
        await expect(first).rejects.toMatchObject({ reason: "omlx_resource_busy" });
        await holder();
        expect(await joiner).toBe("joiner");
    });
    it("when every waiter has given up, the acquisition is given up too: the device is free for the next taker", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        await expect(withOllamaResourceLease(async () => "never", port, stateDirectory, 5_000, { deadlineMs: Date.now() + 150 })).rejects.toMatchObject({ reason: "omlx_resource_busy" });
        await holder();
        await new Promise(resolve => setTimeout(resolve, 300));
        // Nothing left holding the port: a plain acquisition succeeds at once.
        const release = await acquireOmlxLease(port, { stateDirectory });
        await release();
    });
    it("a Layer 1 read with a short deadline gets busy promptly, and sends nothing", async () => {
        let sent = false;
        const fetchImpl = (async () => { sent = true; return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
        // The device never comes (another process holds it).
        _setOrdinaryLeaseForTest(() => new Promise(() => undefined));
        try {
            const began = Date.now();
            await expect(callLayer1("Which of those is the darkest?", "http://127.0.0.1:11434", "synthetic:4b", fetchImpl, undefined,
                { deterministic: false, leaseDeadlineMs: Date.now() + 250 })).rejects.toMatchObject({ reason: "omlx_resource_busy" });
            expect(Date.now() - began).toBeLessThan(2_000);
            expect(sent).toBe(false);
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 150);
            await expect(callLayer1("Which of those is the darkest?", "http://127.0.0.1:11434", "synthetic:4b", fetchImpl, undefined,
                { deterministic: false, leaseSignal: controller.signal })).rejects.toMatchObject({ reason: "omlx_task_cancelled" });
            expect(sent).toBe(false);
        } finally { _setOrdinaryLeaseForTest(async () => async () => {}); }
    });
    it("the default wait is the unload window", async () => {
        const { OMLX_UNLOAD_WINDOW_MS } = await import("../../src/utils/omlxProvider.js");
        expect(OMLX_UNLOAD_WINDOW_MS).toBe(6_000);
    });
});
