/** An ordinary Ollama call waits for the device, bounded, while another process unloads what it used, instead of failing at once. Real leases on a port of their own. */
import { describe, expect, it } from "vitest";
import { createServer } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOmlxLease, withOllamaResourceLease } from "../../src/utils/omlxProvider.js";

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
    it("gives up with the deadline error when the holder never does, and runs nothing", async () => {
        const port = await freePort(), stateDirectory = await mkdtemp(join(tmpdir(), "ollama-lease-wait-"));
        const holder = await acquireOmlxLease(port, { stateDirectory });
        let ran = false;
        const started = Date.now();
        await expect(withOllamaResourceLease(async () => { ran = true; }, port, stateDirectory, 300)).rejects.toThrow("omlx_task_deadline_exceeded");
        expect(ran).toBe(false);
        expect(Date.now() - started).toBeLessThan(2_000);
        await holder();
    });
    it("the default wait is the unload window", async () => {
        const { OMLX_UNLOAD_WINDOW_MS } = await import("../../src/utils/omlxProvider.js");
        expect(OMLX_UNLOAD_WINDOW_MS).toBe(6_000);
    });
});
