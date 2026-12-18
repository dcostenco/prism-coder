/** Unloading Ollama models after a request: which models in this process are in use, the unload itself, and who may unload.
 * Ollama requests share the device (they do not exclude each other), so a request unloads a model only when it is the last
 * request of this process using it; the last user unloads, following the keep-loaded rule. Another process cannot overlap: the
 * device lease excludes it while this one holds it, so what another process left warm is unknown to this one (see docs/omlx.md). */
import { OmlxError, loopbackUrl, type OmlxTarget, type OmlxUnloadReport } from "./omlxProvider.js";
import { unloadServedOmlxModels } from "./keepLoadedUnload.js";
import type { StoredLocalCodingKeepLoaded } from "./localCodingFallbacks.js";

const users = new Map<string, number>();
/** Unloads that are running, by model: a request that wants to use the model waits for it instead of meeting a half-unloaded one. */
const unloading = new Map<string, Promise<unknown>>();
/** One key for one Ollama: the host in lower case, this machine under any of its names, no trailing slash. */
function keyOf(url: string, model: string): string {
    let place: string;
    try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        place = `${parsed.protocol}//${["localhost", "127.0.0.1", "::1"].includes(host) ? "loopback" : host}:${parsed.port || (parsed.protocol === "https:" ? "443" : "80")}${parsed.pathname.replace(/\/+$/, "")}`;
    } catch { place = url.trim().toLowerCase().replace(/\/+$/, ""); }
    return `${place}\u0000${model}`;
}
/** How many requests of this process are using the model now. */
export const ollamaUsers = (url: string, model: string): number => users.get(keyOf(url, model)) ?? 0;
/** A request is about to send work to the model. Waits for an unload of it that is running. Call `endOllamaUse` once when the request settles. */
export async function beginOllamaUse(url: string, model: string): Promise<void> {
    const key = keyOf(url, model);
    for (let pending = unloading.get(key); pending; pending = unloading.get(key)) await pending.catch(() => undefined);
    users.set(key, (users.get(key) ?? 0) + 1);
}
/** The request that used the model has settled. Returns how many requests still use it. */
export function endOllamaUse(url: string, model: string): number {
    const key = keyOf(url, model), left = Math.max(0, (users.get(key) ?? 0) - 1);
    if (left === 0) users.delete(key); else users.set(key, left);
    return left;
}
/** Whether the Ollama URL is this machine: nothing is unloaded on another host. */
export function isLoopbackOllama(url: string): boolean {
    try { loopbackUrl(url, ""); return true; } catch { return false; }
}

/** The Ollama unload is a request to Ollama, and the one module that talks to it is the infer handler: it registers its unload here
 * when it loads, so the other callers (the memory query's safety read) use the same one. */
export type OllamaUnloader = (url: string, model: string, fetchImpl?: typeof fetch) => Promise<void>;
let registered: OllamaUnloader | undefined;
export const registerOllamaUnloader = (unload: OllamaUnloader): void => { registered = unload; };
export const unloadOllamaModel: OllamaUnloader = (url, model, fetchImpl) =>
    registered ? registered(url, model, fetchImpl) : Promise.reject(Object.assign(new OmlxError("omlx_ollama_unload_failed"), { detail: "unavailable" }));

/** After a request: release its use of every model it served, then unload each one that no other request of this process uses,
 * unless its keep-loaded setting keeps it. Reports in the order given: `in_use` for a model another request still uses (its last
 * user unloads it), `remote` when Ollama is not on this machine (nothing is sent), `kept`, or the unload's own outcome. Never throws. */
export async function unloadServedOllamaModels(url: string, models: readonly string[], read: (() => Promise<StoredLocalCodingKeepLoaded>) | undefined,
    unload: typeof unloadOllamaModel): Promise<OmlxUnloadReport[]> {
    const stillUsed = new Set(models.filter(model => endOllamaUse(url, model) > 0));
    if (!isLoopbackOllama(url)) return models.map(model => ({ model, unloaded: false, reason: "remote" }));
    const runtime = { unloadIdle: async (target: OmlxTarget, deadlineMs: number) => {
        const key = keyOf(url, target.model);
        // Checked and claimed without a pause in between: a request that starts now waits for this unload.
        if (ollamaUsers(url, target.model) > 0) return { unloaded: false, reason: "in_use" };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const underway = unload(url, target.model);
        // A request that wants the model waits for the unload itself (bounded by its own transport timeout), not for this caller's
        // deadline: an unload that outlives the deadline is still running in Ollama.
        // Another unload of this model may still be running (a request that started its cleanup earlier): the marker covers both.
        const earlier = unloading.get(key);
        const settled: Promise<unknown> = Promise.all([earlier?.catch(() => undefined), underway.then(() => undefined, () => undefined)]);
        unloading.set(key, settled);
        void settled.then(() => { if (unloading.get(key) === settled) unloading.delete(key); });
        const run = Promise.race([underway, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new OmlxError("timeout")), Math.max(0, deadlineMs - Date.now())); })]);
        try { await run; return { unloaded: true }; }
        catch (error) {
            // The cause the unload helper saw (a status such as http_500, timeout, unconfirmed, network), else a plain failure.
            const detail = (error as { detail?: unknown } | undefined)?.detail;
            return { unloaded: false, reason: error instanceof OmlxError && error.reason === "timeout" ? "timeout" : typeof detail === "string" ? detail : "failed" };
        }
        finally { clearTimeout(timer); }
    } };
    const targets = models.filter(model => !stillUsed.has(model)).map(model => ({ url, model, contextTokens: 0 }) as OmlxTarget);
    const done = await unloadServedOmlxModels(runtime, targets, read, "ollama");
    return models.map(model => stillUsed.has(model) ? { model, unloaded: false, reason: "in_use" } : done.find(report => report.model === model) ?? { model, unloaded: false, reason: "failed" });
}
