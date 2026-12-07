/** Applying the keep-loaded setting to the models a request served. Shared by every path that unloads (oMLX, Ollama, the memory query). */
import { keepsLoaded, readLocalCodingKeepLoaded, type KeepLoadedBackend, type StoredLocalCodingKeepLoaded } from "./localCodingFallbacks.js";
import { unloadAfterUse, type OmlxRuntime, type OmlxTarget, type OmlxUnloadReport } from "./omlxProvider.js";

/** Apply every served model's keep-loaded setting, in the order given. A record that cannot be read enables nothing:
 *  the models are unloaded and each report says the setting was unreadable. Never throws. */
export async function unloadServedOmlxModels(runtime: Pick<OmlxRuntime, "unloadIdle">, served: Iterable<OmlxTarget>,
    read: () => Promise<StoredLocalCodingKeepLoaded> = readLocalCodingKeepLoaded, backend: KeepLoadedBackend = "omlx"): Promise<OmlxUnloadReport[]> {
    let stored: StoredLocalCodingKeepLoaded;
    try { stored = await read(); }
    catch { stored = { keepLoaded: {}, raw: "", invalid: true }; }
    return unloadAfterUse(runtime, served, model => keepsLoaded(stored, model, backend), { settingUnreadable: stored.invalid }).catch(() => []);
}

