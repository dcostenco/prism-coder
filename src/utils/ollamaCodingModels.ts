import { PRISM_LOCAL_LLM_URL } from "../config.js";
import { isLocalCodingModelId } from "./localCodingSettings.js";
import type { ModelChoice } from "./modelPicker.js";
import { advertisedImageCapability, type LocalImageModelObservation } from "./localImageModels.js";
import { modelCatalogue } from "./ollamaCatalogue.js";
import { getSetting, setSetting } from "../storage/configStorage.js";

const GIB = 1024 ** 3;
const MAX_MODELS = 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
const CODING_CONTEXT_LIMIT = 4096;
export interface LocalCodingModelObservation {
    id: string;
    weightBytes?: number;
    loadedBytes?: number;
    loadedVramBytes?: number;
    residentEstimateBytes?: number;
    loaded: boolean;
    contextTokens?: number;
    digest?: string;
}
/** What Ollama reported the model using when it was last loaded, for this exact build (digest). */
export interface OllamaFootprint { digest: string; bytes: number }
export interface LocalModelProbeOptions { deadlineMs?: number; signal?: AbortSignal; requestedContextTokens?: number; track?: (promise: Promise<unknown>) => void;
    /** The owner's chosen model with no explicit caller ceiling, on a plan at the top class: no parameter cap, as on oMLX. */
    uncapped?: boolean; measured?: OllamaFootprint }
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function ollamaLoadedMemory(model?: { size?: unknown; size_vram?: unknown }): { loadedBytes?: number; loadedVramBytes?: number } {
    const vram = model?.size_vram;
    return {
        ...(positive(model?.size) ? { loadedBytes: model.size } : {}),
        ...(vram === 0 || positive(vram) ? { loadedVramBytes: vram } : {}),
    };
}

/** Read-only metadata probes; never pulls or loads a model. */
async function metadata(url: string, fetchImpl: typeof fetch, model?: string, options: LocalModelProbeOptions = {}): Promise<Record<string, any>> {
    const check = () => { if (options.signal?.aborted || (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs)) throw new Error("ollama_model_probe_deadline"); };
    check();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let response: Response | undefined;
    let cancellation: Promise<void> | undefined;
    const cancelBody = () => {
        const body = reader ?? response?.body;
        if (!body) return Promise.resolve();
        // Abort and the work's finally must await the same teardown, rather
        // than a second cancel() that may resolve before the first finishes.
        return cancellation ??= Promise.resolve().then(() => body.cancel()).catch(() => undefined);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineFired = false;
    const work = async () => {
        try {
            check();
            signal.throwIfAborted();
            response = await fetchImpl(url, { ...(model === undefined ? {} : {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }),
            }), redirect: "error", signal });
            check();
            signal.throwIfAborted();
            if (!response.ok || !response.body) throw new Error("ollama_model_metadata_unavailable");
            reader = response.body.getReader();
            const chunks: Uint8Array[] = []; let size = 0;
            for (;;) {
                check();
                const part = await reader.read();
                check();
                signal.throwIfAborted();
                if (part.done) break;
                size += part.value.byteLength;
                if (size > MAX_METADATA_BYTES) throw new Error("ollama_model_metadata_invalid");
                chunks.push(part.value);
            }
            const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            check();
            signal.throwIfAborted();
            if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("ollama_model_metadata_invalid");
            return data as Record<string, any>;
        } finally {
            await cancelBody();
        }
    };
    let onAbort: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
            void cancelBody();
            if (deadlineFired) { reject(new Error("ollama_model_probe_deadline")); return; }
            try { check(); } catch (error) { reject(error); return; }
            reject(new Error("ollama_model_metadata_unavailable"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
    });
    try {
        const remaining = options.deadlineMs === undefined ? Infinity : options.deadlineMs - Date.now();
        const deadlineBound = remaining <= 3000;
        const timeout = Math.min(3000, Math.max(1, Math.ceil(remaining)));
        timer = setTimeout(() => { deadlineFired = deadlineBound; controller.abort(); }, timeout);
        const pending = work();
        // A rejected timeout race is not evidence that the HTTP/body work
        // settled. Let the request owner retain its lease through that work.
        options.track?.(pending.catch(() => undefined));
        return await Promise.race([pending, aborted]);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort!);
        controller.abort();
    }
}

/** At most two concurrent inventory probes then one exact selected-ID show.
 * No cache: every refresh observes the current server, even after model replacement. */
export async function inspectOllamaImageModels(selectedId?: string, url = PRISM_LOCAL_LLM_URL,
    fetchImpl: typeof fetch = fetch): Promise<LocalImageModelObservation[]> {
    if (selectedId !== undefined && !isLocalCodingModelId(selectedId)) throw new Error("ollama_model_id_invalid");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
        const [tags, ps] = await Promise.all([metadata(`${url}/api/tags`, fetchImpl, undefined, { signal: controller.signal }),
            metadata(`${url}/api/ps`, fetchImpl, undefined, { signal: controller.signal })]);
        if (!Array.isArray(tags.models) || tags.models.length > MAX_MODELS || !Array.isArray(ps.models) || ps.models.length > MAX_MODELS) throw new Error("ollama_model_inventory_invalid");
        const ids = new Set<string>();
        const models: LocalImageModelObservation[] = tags.models.map((entry: any) => {
            if (!entry || !isLocalCodingModelId(entry.name) || ids.has(entry.name)) throw new Error("ollama_model_inventory_invalid");
            ids.add(entry.name);
            const loaded = ps.models.find((row: any) => row && (row.name === entry.name || row.model === entry.name));
            return { id: entry.name, loaded: Boolean(loaded), capability: advertisedImageCapability("ollama", {}),
                ...(positive(entry.size) ? { weightBytes: entry.size } : {}),
                ...ollamaLoadedMemory(loaded) };
        });
        const selected = models.find(model => model.id === selectedId);
        if (selected) {
            try { selected.capability = advertisedImageCapability("ollama", await metadata(`${url}/api/show`, fetchImpl, selected.id, { signal: controller.signal })); }
            catch { /* Exact model remains installed; failed capability inspection stays unknown. */ }
        }
        return models;
    } finally { clearTimeout(timer); controller.abort(); }
}

export async function inspectOllamaCodingModels(url = PRISM_LOCAL_LLM_URL, fetchImpl: typeof fetch = fetch, options: LocalModelProbeOptions = {}): Promise<LocalCodingModelObservation[]> {
    const [tags, ps] = await Promise.all([metadata(`${url}/api/tags`, fetchImpl, undefined, options), metadata(`${url}/api/ps`, fetchImpl, undefined, options)]);
    if (!Array.isArray(tags.models) || tags.models.length > MAX_MODELS || !Array.isArray(ps.models) || ps.models.length > MAX_MODELS) throw new Error("ollama_model_inventory_invalid");
    const ids = new Set<string>();
    return tags.models.map((model: any) => {
        if (!model || !isLocalCodingModelId(model.name) || ids.has(model.name)) throw new Error("ollama_model_inventory_invalid");
        ids.add(model.name);
        const loaded = ps.models.find((entry: any) => entry && (entry.name === model.name || entry.model === model.name));
        return { id: model.name, loaded: Boolean(loaded),
            ...(positive(model.size) ? { weightBytes: model.size } : {}),
            ...(typeof model.digest === "string" && /^[a-f0-9]{12,128}$/.test(model.digest) ? { digest: model.digest } : {}),
            ...ollamaLoadedMemory(loaded),
            ...(positive(loaded?.context_length) ? { contextTokens: loaded.context_length } : {}) };
    });
}

/** A selected model gets one exact attempt, not a walk through named tiers.
 * Sizes plus overhead are an estimate, not a guarantee about peak RAM. */
export async function selectedOllamaCodingModel(url: string, id: string, ceiling: string,
    fetchImpl: typeof fetch = fetch, options: LocalModelProbeOptions = {}): Promise<ModelChoice & { supportsTools?: boolean; measured?: OllamaFootprint }> {
    if (!isLocalCodingModelId(id)) throw new Error("ollama_model_id_invalid");
    const models = await inspectOllamaCodingModels(url, fetchImpl, options);
    const selected = models.find(model => model.id === id);
    if (!selected) throw new Error("ollama_model_not_installed");
    const show = await metadata(`${url}/api/show`, fetchImpl, id, options);
    const info = show.model_info;
    const params = info?.["general.parameter_count"];
    const architecture = info?.["general.architecture"];
    const nativeContext = typeof architecture === "string" ? info?.[`${architecture}.context_length`] : undefined;
    if (!selected.weightBytes || !positive(params) || !positive(nativeContext)
        || !Array.isArray(show.capabilities) || !show.capabilities.includes("completion")) throw new Error("ollama_model_metadata_incomplete");
    // A ceiling names its size: "9b" allows a model of at most nine billion parameters (rounded). A ceiling the served catalogue does not
    // list allows nothing. Generic arithmetic on the public size-class name, so an explicit model needs no decision module (local first).
    // The caller decides `uncapped` (the owner's model, no explicit ceiling, plan at the top class); automatic choices stay capped.
    const maxBillions = (modelCatalogue()?.ceiling_size_classes ?? []).includes(ceiling) ? Number(ceiling.slice(0, -1)) : 0;
    if (!maxBillions || (!options.uncapped && Math.round(params / 1e9) > maxBillions)) throw new Error("ollama_model_ceiling");
    const requestedContext = options.requestedContextTokens;
    if (requestedContext !== undefined && (!positive(requestedContext) || requestedContext > nativeContext))
        throw new Error("ollama_model_context_insufficient");
    // The context is at least the model's configured num_ctx (as oMLX uses its model's window; project memory is fitted later and was
    // refused at a fixed 4096) and never below 4096. A measured request size rounds up in 4096 steps for stable sizes across nearby
    // turns. Never above the declared native limit.
    const configured = Number(/^\s*num_ctx\s+(\d+)\s*$/m.exec(typeof show.parameters === "string" ? show.parameters : "")?.[1]);
    const base = Math.min(nativeContext, Math.max(CODING_CONTEXT_LIMIT, positive(configured) ? configured : 0));
    const ctxTokens = requestedContext === undefined ? base
        : Math.min(nativeContext, Math.max(base, Math.ceil(requestedContext / CODING_CONTEXT_LIMIT) * CODING_CONTEXT_LIMIT));
    const layers = info[`${architecture}.block_count`], heads = info[`${architecture}.attention.head_count_kv`];
    const embedding = info[`${architecture}.embedding_length`], attentionHeads = info[`${architecture}.attention.head_count`];
    if (![layers, heads, embedding, attentionHeads].every(positive)) throw new Error("ollama_model_memory_unknown");
    const rawKeyLength = info[`${architecture}.attention.key_length`], rawValueLength = info[`${architecture}.attention.value_length`];
    if ((rawKeyLength !== undefined && !positive(rawKeyLength)) || (rawValueLength !== undefined && !positive(rawValueLength))) throw new Error("ollama_model_memory_unknown");
    // Some architectures declare independent K/V dimensions. Never shrink the
    // fp16 estimate below either the declared or the derived head dimension.
    const derivedHead = embedding / attentionHeads;
    const keyLength = Math.max(derivedHead, rawKeyLength ?? derivedHead), valueLength = Math.max(derivedHead, rawValueLength ?? derivedHead);
    const kvBytes = layers * heads * (keyLength + valueLength) * ctxTokens * 2;
    // A model already loaded at this context holds its memory: only the reserve is needed. A cold load needs the weights it will
    // hold: what Ollama reported for this exact build (same digest) the last time it was loaded, else the whole file (a 34 GB file
    // measured 12 GB loaded, so the file size is only the conservative bound), plus the context cache and the reserve.
    const resident = selected.loaded && (selected.contextTokens === undefined || selected.contextTokens >= ctxTokens);
    const measured = options.measured && selected.digest && options.measured.digest === selected.digest && positive(options.measured.bytes)
        ? options.measured.bytes : undefined;
    const requiredBytes = resident ? 2 * GIB : (measured ?? selected.weightBytes) + kvBytes + 2 * GIB;
    if (!Number.isFinite(requiredBytes) || requiredBytes <= 0) throw new Error("ollama_model_memory_unknown");
    return { tag: id, weightsGb: selected.weightBytes / GIB, minFreeGb: requiredBytes / GIB, ctxTokens,
        prefersThinking: show.capabilities.includes("thinking"), supportsTools: show.capabilities.includes("tools"),
        ...(selected.loaded && selected.digest && positive(selected.loadedBytes) ? { measured: { digest: selected.digest, bytes: selected.loadedBytes } } : {}) };
}

const FOOTPRINT_KEY = "ollama_model_footprints_v1", FOOTPRINT_MAX = 64;
function footprints(raw: string): Record<string, OllamaFootprint> {
    try {
        const value = JSON.parse(raw);
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch { return {}; }
}
/** The last measured footprint of a model; none when unrecorded or unreadable. */
export async function readOllamaFootprint(id: string): Promise<OllamaFootprint | undefined> {
    const entry = footprints(await getSetting(FOOTPRINT_KEY, "{}"))[id];
    return entry && typeof entry.digest === "string" && positive(entry.bytes) ? { digest: entry.digest, bytes: entry.bytes } : undefined;
}
/** Record what Ollama reports a loaded model using; at most 64 models are kept, the newest last. */
export async function recordOllamaFootprint(id: string, footprint: OllamaFootprint): Promise<void> {
    if (!isLocalCodingModelId(id) || !positive(footprint.bytes)) return;
    const all = footprints(await getSetting(FOOTPRINT_KEY, "{}"));
    delete all[id];
    const kept = Object.entries(all).slice(-(FOOTPRINT_MAX - 1));
    await setSetting(FOOTPRINT_KEY, JSON.stringify(Object.fromEntries([...kept, [id, footprint]])));
}
