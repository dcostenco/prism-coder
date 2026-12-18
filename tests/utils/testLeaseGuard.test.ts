/** The test setup keeps unit tests off the machine-wide device lease: the injected lease survives a module reset, and binding its port fails. */
import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:net";

describe("the machine-wide device lease in tests", () => {
    it("binding the lease port fails the test, however it is asked", () => {
        for (const args of [[19438], [{ port: 19438, host: "127.0.0.1", exclusive: true }], ["19438"]]) {
            const server = createServer();
            expect(() => (server.listen as (...a: unknown[]) => unknown)(...args)).toThrow(/device lease port 19438/);
        }
    });
    it("another port is not touched by the guard", async () => {
        const server = createServer();
        await new Promise<void>(resolve => server.listen({ port: 0, host: "127.0.0.1" }, resolve));
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    it("the injected lease survives a module reset: a fresh copy of the provider never reaches the real lease", async () => {
        vi.resetModules();
        const provider = await import("../../src/utils/omlxProvider.js");
        let used = 0;
        provider._setOrdinaryLeaseForTest(async () => { used++; return async () => {}; });
        vi.resetModules();
        const fresh = await import("../../src/utils/omlxProvider.js");
        expect(await fresh.withOllamaResourceLease(async () => "ran")).toBe("ran");
        expect(used).toBe(1);
        fresh._setOrdinaryLeaseForTest(async () => async () => {});
    });
});
