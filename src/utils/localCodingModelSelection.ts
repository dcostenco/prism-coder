import { decide } from "./thinPolicy.js";
import { DecisionModuleUnavailable } from "./decisionModule.js";
import { localCodingRecommendation } from "./localCodingRecommendation.js";
import { configuredOmlxModel, inspectOmlxCodingModels } from "./omlxProvider.js";
import { inspectOllamaCodingModels, selectedOllamaCodingModel, type LocalCodingModelObservation } from "./ollamaCodingModels.js";
import { isLocalCodingModelId, type LocalCodingRole } from "./localCodingSettings.js";

export const LOCAL_CODING_SELECTION_MS = 2000;
export interface LocalCodingSelection {
    backend: "omlx" | "ollama";
    role: LocalCodingRole;
    ceiling: string;
    ollamaUrl: string;
    deadlineMs: number;
    signal?: AbortSignal;
    track?: (promise: Promise<unknown>) => void;
}
interface SelectionDependencies {
    recommend: typeof localCodingRecommendation;
    omlxModels: typeof inspectOmlxCodingModels;
    omlxDefault: typeof configuredOmlxModel;
    ollamaModels: typeof inspectOllamaCodingModels;
    ollamaChoice: typeof selectedOllamaCodingModel;
}
const defaults: SelectionDependencies = { recommend: localCodingRecommendation,
    omlxModels: inspectOmlxCodingModels, omlxDefault: configuredOmlxModel,
    ollamaModels: inspectOllamaCodingModels, ollamaChoice: selectedOllamaCodingModel };
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** Local selection of an unassigned coding model: which ceilings allow it and the order candidates are tried are the decision module's;
 *  discovery, probes and cancellation are the client's. */
export async function selectUnassignedCodingModel(options: LocalCodingSelection,
    overrides: Partial<SelectionDependencies> = {}): Promise<string> {
    const refused = decide<string | null>("codingSelectionAllowed", options.backend, options.ceiling);
    if (refused !== null) throw new Error(refused);
    const deps = { ...defaults, ...overrides };
    const deadline = Math.min(options.deadlineMs, Date.now() + LOCAL_CODING_SELECTION_MS);
    if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new Error("local_coding_selection_timeout");
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
        if (controller.signal.aborted || Date.now() >= deadline) throw new Error("local_coding_selection_timeout");
    };
    const work = async () => {
        check();
        let models: LocalCodingModelObservation[];
        const probe = { deadlineMs: deadline, signal: controller.signal, track: options.track };
        if (options.backend === "omlx") {
            const configured = await deps.omlxDefault();
            check();
            if (configured !== undefined) {
                if (!isLocalCodingModelId(configured)) throw new Error("local_coding_model_unavailable");
                return configured;
            }
            models = await deps.omlxModels(probe);
        } else models = await deps.ollamaModels(options.ollamaUrl, undefined, probe);
        check();
        const ids = new Set<string>();
        if (!Array.isArray(models) || models.length > 1024) throw new Error("local_coding_model_unavailable");
        models = models.filter(model => {
            if (!model || !isLocalCodingModelId(model.id) || ids.has(model.id) || typeof model.loaded !== "boolean")
                throw new Error("local_coding_model_unavailable");
            ids.add(model.id);
            return positive(model.weightBytes) && (options.backend !== "omlx" || positive(model.contextTokens));
        });
        if (!models.length) throw new Error("local_coding_model_unavailable");
        const hint = await deps.recommend(options.backend, options.role, { deadlineMs: deadline, signal: controller.signal }).catch(() => undefined);
        check();
        const eligible = async (id: string) => {
            check();
            if (options.backend === "omlx") return true;
            try { await deps.ollamaChoice(options.ollamaUrl, id, options.ceiling, undefined, probe); check(); return true; }
            catch (e) { if (e instanceof DecisionModuleUnavailable) throw e; check(); return false; }   // a failed decision is not a rejected candidate
        };
        // The order candidates are tried in is the decision module's; each is probed here.
        const ordered = decide<string[]>("codingCandidateOrder", models.map(m => ({ id: m.id, loaded: m.loaded, weightBytes: m.weightBytes! })), hint);
        for (const id of ordered) {
            check();
            if (await eligible(id)) return id;
        }
        throw new Error("local_coding_model_unavailable");
    };
    try {
        const pending = work();
        options.track?.(pending.catch(() => undefined));
        return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error("local_coding_selection_timeout")); }, deadline - Date.now());
        })]);
    } finally { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); controller.abort(); }
}
