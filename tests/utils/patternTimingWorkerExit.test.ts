/** A timing worker that dies without a verdict is a failed timing at once, not a wait for the hard timeout. */
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("node:worker_threads", () => ({
    Worker: class extends EventEmitter {
        constructor() { super(); setImmediate(() => this.emit("exit", 1)); }
        terminate() { return Promise.resolve(0); }
    },
}));

describe("patternsAreFastAsync", () => {
    it("resolves false when the worker exits without a verdict, long before the hard timeout", async () => {
        // the global test setup already imported the real module: load a fresh copy that sees the mocked worker
        vi.resetModules();
        const { patternsAreFastAsync } = await import("../../src/utils/patternTiming.js");
        const began = Date.now();
        expect(await patternsAreFastAsync([{ source: "zebra", strings: ["zebra"] }], 50, 30_000)).toBe(false);
        expect(Date.now() - began).toBeLessThan(2_000);
    });
});
