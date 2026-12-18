/** An unload that outlives the caller's deadline is still running in Ollama: a request that wants the model waits for it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { beginOllamaUse, unloadServedOllamaModels } from "../../src/utils/ollamaUnload.js";

const URL_LOCAL = "http://127.0.0.1:11434", MODEL = "fixture-coder:md";
const keepNothing = async () => ({ keepLoaded: {}, raw: "", invalid: false });
afterEach(() => { vi.useRealTimers(); });

describe("the unload marker lasts as long as the unload", () => {
    it("after the caller's deadline passes, a new user of the model still waits for the running unload", async () => {
        vi.useFakeTimers();
        let finish!: () => void;
        const unload = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
        await beginOllamaUse(URL_LOCAL, MODEL);                                    // the request that served the model
        const reports = unloadServedOllamaModels(URL_LOCAL, [MODEL], keepNothing, unload);
        await vi.advanceTimersByTimeAsync(10 * 60_000);                            // well past any unload deadline
        expect(await reports).toEqual([expect.objectContaining({ model: MODEL, unloaded: false, reason: "timeout" })]);
        let started = false;
        const next = beginOllamaUse(URL_LOCAL, MODEL).then(() => { started = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(started).toBe(false);                                               // Ollama is still unloading it
        finish();
        await next;
        expect(started).toBe(true);
    });
    it("two cleanups unloading the same model: the marker lasts until both unloads have settled, whichever settles first", async () => {
        const A = "fixture-coder:sm", B = "fixture-coder:lg";
        const pending: Array<{ model: string; finish: () => void }> = [];
        const unload = vi.fn((_url: string, model: string) => new Promise<void>(resolve => { pending.push({ model, finish: resolve }); }));
        const flush = () => new Promise(resolve => setTimeout(resolve, 0));
        await beginOllamaUse(URL_LOCAL, A); await beginOllamaUse(URL_LOCAL, B);   // request one uses A and B
        const one = unloadServedOllamaModels(URL_LOCAL, [A, B], keepNothing, unload);
        await flush();
        expect(pending.map(p => p.model)).toEqual([A]);                           // request one is unloading A; B is next
        await beginOllamaUse(URL_LOCAL, B);                                       // request two uses B, then finishes
        const two = unloadServedOllamaModels(URL_LOCAL, [B], keepNothing, unload);
        await flush();
        expect(pending.map(p => p.model)).toEqual([A, B]);                        // request two is unloading B
        pending[0].finish(); await flush();                                       // A settles: request one unloads B as well
        expect(pending.map(p => p.model)).toEqual([A, B, B]);
        pending[2].finish(); await one;                                           // the later B unload settles first
        let entered = false;
        const three = beginOllamaUse(URL_LOCAL, B).then(() => { entered = true; });
        await flush();
        expect(entered).toBe(false);                                              // the earlier B unload is still running
        pending[1].finish(); await two; await three;
        expect(entered).toBe(true);
    });
});
