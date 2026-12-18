import { describe, expect, it, vi } from "vitest";
import { callLayer1 } from "../../src/utils/layer1.js";

/** The kept-loaded classifier asks Ollama to keep it resident; any other classifier read sends no keep_alive. */
describe("a kept-loaded Ollama classifier", () => {
    const run = async (opts: { keepLoaded?: boolean }) => {
        const fetcher = vi.fn(async (url: any, _init?: RequestInit) => new Response(JSON.stringify(String(url).endsWith("/api/show") ? {}
            : { done: true, done_reason: "stop", message: { content: "OBVIOUS_NOT_RESERVED" } })));
        await callLayer1("write a function that sorts a list of numbers", "http://local", "classifier:tag", fetcher as unknown as typeof fetch, undefined,
            { deterministic: false, ...opts });
        return fetcher.mock.calls.filter(([url]) => String(url).endsWith("/api/chat")).map(([, init]) => JSON.parse(String(init!.body)));
    };
    it("sends keep_alive -1 on every classifier read when its Keep loaded setting is on", async () => {
        const reads = await run({ keepLoaded: true });
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.every(body => body.keep_alive === -1)).toBe(true);
    });
    it("sends no keep_alive otherwise", async () => {
        const reads = await run({});
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.some(body => "keep_alive" in body)).toBe(false);
    });
});
