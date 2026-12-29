import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { configuredOmlxModel, detectOmlx, hasOmlxControl, inspectOmlx, inspectOmlxControl, inspectOmlxCodingModels, inspectOmlxImageModels, inspectOmlxImageInput, OmlxError } from "../utils/omlxProvider.js";
import { localCodingBackendOverride, localCodingPreference } from "../utils/localCodingPreference.js";
import { readLocalCodingSettings, saveLocalCodingSettings, resolveLocalCodingModel } from "../utils/localCodingSettings.js";
import { omlxSetup, OmlxSetupError } from "../utils/omlxSetup.js";
import { inspectOllamaCodingModels, inspectOllamaImageModels } from "../utils/ollamaCodingModels.js";
import { isLocalCodingModelId } from "../utils/localCodingSettings.js";
import { getReclaimableMemoryBytes } from "../utils/availableMemory.js";
import { readLocalImageSettings } from "../utils/localImageSettings.js";
import { activateLocalAiSource, inspectLocalAiSource, localAiAssignments, localAiSnapshot, saveLocalAiModels, saveLocalAiImages, saveExecutionRoles, saveTaskHosts,
    saveLocalAiFallbacks, saveLocalAiTuning, saveLocalAiClassifier, saveLocalAiOllamaClassifier, saveLocalAiThinking, saveLocalAiKeepLoaded, LocalAiConflict, LocalAiInputError, LocalAiLocked } from "./localAiActions.js";
import { OMLX_CLASSIFIER_MODEL_INVALID, OMLX_CLASSIFIER_NOT_CONFIGURED, migrateOmlxClassifierSetting, omlxClassifierChange, omlxClassifierEnvironmentOverride, qualifiedOmlxClassifierIds,
    resolveOmlxClassifierModel } from "../utils/omlxClassifierSetting.js";
import { omlxFallbackPrimary } from "../utils/omlxFallbackPrimary.js";
import { LOCAL_CODING_FALLBACKS_STORED_MAX, LOCAL_CODING_KEEP_LOADED_DEFAULT, LOCAL_CODING_KEEP_LOADED_INPUT_MAX, LOCAL_CODING_KEEP_LOADED_STORED_MAX, LOCAL_CODING_TUNING_BOUNDS, LOCAL_CODING_TUNING_DEFAULTS, OMLX_MAX_CALL_MS, OMLX_RESERVE_FLOOR_BYTES } from "../utils/localCodingTuning.js";
import { OMLX_CLASSIFIER_NEXT_STEPS, isOmlxClassifierReason } from "../utils/omlxClassifierReasons.js";
import { migrateOllamaClassifierSetting } from "../utils/ollamaClassifierSetting.js";
import { ollamaCatalogueTags, ollamaPullCommand } from "../utils/ollamaCatalogue.js";
import { coderOnlyReviewBlocked, readCoderOnlyModels, configuredHostProfiles } from "../utils/executionRoles.js";
import { getEntitlements } from "../utils/entitlements.js";
import { PRISM_LOCAL_LLM_URL } from "../config.js";

const MAX_BODY_BYTES = 4096;
// Two roles of the longest allowed list of the longest allowed model IDs (quoted, with a comma), plus the envelope.
const MAX_FALLBACK_BODY_BYTES = 2 * LOCAL_CODING_FALLBACKS_STORED_MAX * (256 + 3) + 1024;
// The longest allowed keep-loaded record: model IDs, each with its quoted key and `{"keepLoaded":false}`.
const MAX_KEEP_LOADED_BODY_BYTES = LOCAL_CODING_KEEP_LOADED_INPUT_MAX * (256 + 30) + 1024;
const CLASSIFIER_CONFIGURATION_ERROR = "Invalid oMLX safety model configuration. Check PRISM_OMLX_CLASSIFIER_MODEL.";
const CLASSIFIER_NOT_CONFIGURED_ERROR = "No oMLX safety model is selected. Choose one under Safety model before using oMLX coding or review.";
// Public synthetic 32x32 red square. Contains no user image or metadata.
const LOCAL_AI_TEST_PNG = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==";
const LOCAL_AI_TEST_REFERENCE = Object.freeze({ source: "builtin-diagnostic", description: "Solid red square", width: 32, height: 32,
    format: "PNG", sha256: createHash("sha256").update(Buffer.from(LOCAL_AI_TEST_PNG, "base64")).digest("hex") });
export interface LocalCodingRouterDeps {
    setup: Pick<typeof omlxSetup, "status" | "install" | "start"> & { restart?: () => Promise<unknown> };
    snapshot: typeof localAiSnapshot;
    inspectSource: typeof inspectLocalAiSource;
    activateSource: typeof activateLocalAiSource;
    saveModels: typeof saveLocalAiModels;
    saveRoles: typeof saveExecutionRoles;
    saveFallbacks: typeof saveLocalAiFallbacks;
    saveTuning: typeof saveLocalAiTuning;
    saveClassifier: typeof saveLocalAiClassifier;
    saveKeepLoaded: typeof saveLocalAiKeepLoaded;
    saveOllamaClassifier: typeof saveLocalAiOllamaClassifier;
    saveThinking: typeof saveLocalAiThinking;
    /** Whether Ollama reports the thinking capability for a model (the check inference uses; it loads no model). */
    ollamaCanThink: (model: string) => Promise<boolean>;
    classifierModel: typeof resolveOmlxClassifierModel;
    migrateClassifier: typeof migrateOmlxClassifierSetting;
    hostProfiles: typeof configuredHostProfiles;
    cloudStatus: () => Promise<"entitled" | "not_in_plan" | "unknown">;
    infer: (args: unknown) => Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean }>;
    settings: typeof readLocalCodingSettings;
    save: typeof saveLocalCodingSettings;
    preference: typeof localCodingPreference;
    inspect: typeof inspectOmlx;
    detect: typeof detectOmlx;
    control: typeof hasOmlxControl;
    connectionControl: typeof inspectOmlxControl;
    configuredModel: typeof configuredOmlxModel;
    omlxModels: typeof inspectOmlxCodingModels;
    ollamaModels: typeof inspectOllamaCodingModels;
    availableMemory: () => number;
    imageSettings: typeof readLocalImageSettings;
    saveImageSettings: (value: unknown) => Promise<void>;
    omlxImageModels: typeof inspectOmlxImageModels;
    omlxImageInput: typeof inspectOmlxImageInput;
    ollamaImageModels: typeof inspectOllamaImageModels;
}
const defaults: LocalCodingRouterDeps = { setup: omlxSetup, settings: readLocalCodingSettings, save: saveLocalCodingSettings,
    preference: localCodingPreference, inspect: inspectOmlx, detect: detectOmlx, control: hasOmlxControl, connectionControl: inspectOmlxControl, configuredModel: configuredOmlxModel,
    omlxModels: inspectOmlxCodingModels, ollamaModels: inspectOllamaCodingModels, availableMemory: getReclaimableMemoryBytes,
    snapshot: localAiSnapshot, inspectSource: inspectLocalAiSource, activateSource: activateLocalAiSource, saveModels: saveLocalAiModels,
    saveRoles: saveExecutionRoles, hostProfiles: configuredHostProfiles,
    saveFallbacks: saveLocalAiFallbacks, saveTuning: saveLocalAiTuning, saveClassifier: saveLocalAiClassifier, saveKeepLoaded: saveLocalAiKeepLoaded, saveOllamaClassifier: saveLocalAiOllamaClassifier, saveThinking: saveLocalAiThinking, classifierModel: resolveOmlxClassifierModel, migrateClassifier: migrateOmlxClassifierSetting,
    cloudStatus: async () => { const e = await getEntitlements(); return e.source === "fallback_free" ? "unknown" : e.features.cloud_fallback ? "entitled" : "not_in_plan"; },
    infer: async args => (await import("../tools/prismInferHandler.js")).prismInferHandler(args),
    ollamaCanThink: async model => (await import("../tools/prismInferHandler.js")).probeThinking(PRISM_LOCAL_LLM_URL, model),
    imageSettings: readLocalImageSettings, saveImageSettings: saveLocalAiImages,
    omlxImageModels: inspectOmlxImageModels, omlxImageInput: inspectOmlxImageInput, ollamaImageModels: inspectOllamaImageModels };
function json(res: ServerResponse, status: number, value: unknown) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "private, no-store" });
    res.end(JSON.stringify(value));
}
function loopback(req: IncomingMessage) {
    return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
}
/** The classifier in force, or why none is: unset and invalid are different fixes. */
async function dashboardClassifier(deps: LocalCodingRouterDeps): Promise<{ model: string | null; reason?: string; message?: string }> {
    try { return { model: await deps.classifierModel() }; }
    catch (error) {
        if (error instanceof Error && error.message === OMLX_CLASSIFIER_NOT_CONFIGURED)
            return { model: null, reason: OMLX_CLASSIFIER_NOT_CONFIGURED, message: CLASSIFIER_NOT_CONFIGURED_ERROR };
        return { model: null, reason: OMLX_CLASSIFIER_MODEL_INVALID, message: CLASSIFIER_CONFIGURATION_ERROR };
    }
}
async function readBody(req: IncomingMessage, requireBody = false, limit = MAX_BODY_BYTES): Promise<unknown> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const data of req) {
        const chunk = Buffer.from(data); size += chunk.length;
        if (size > limit) throw new Error("invalid_body");
        chunks.push(chunk);
    }
    if (requireBody && size === 0) throw new Error("invalid_body");
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
/** Mounted only after the dashboard's Host, token and authentication gates. */
export async function handleLocalCodingRoutes(url: URL, req: IncomingMessage, res: ServerResponse, overrides: Partial<LocalCodingRouterDeps> = {}): Promise<boolean> {
    if (url.pathname !== "/api/local-coding" && !url.pathname.startsWith("/api/local-coding/")) return false;
    const deps = { ...defaults, ...overrides };
    try {
        if (req.method === "GET" && url.pathname === "/api/local-coding/connection-preview") {
            const source = url.searchParams.get("source");
            if (source !== "existing" && source !== "managed") { json(res, 400, { error: "Choose an existing or managed connection." }); return true; }
            const snapshot = await deps.snapshot();
            const observation = await deps.inspectSource(source);
            const managed = source === "managed" ? await deps.setup.status() : undefined;
            const preference = await deps.preference().catch(() => undefined);
            json(res, 200, { source, revision: snapshot.revision, activeSource: snapshot.settings.source,
                effective: { codingBackend: preference?.effective ?? "unknown", backendOverride: preference?.envOverride ?? null,
                    existingEndpointOverride: source === "existing" && Boolean(process.env.OMLX_BASE_URL),
                    existingAuthOverride: source === "existing" && Boolean(process.env.OMLX_API_KEY), imageBackend: snapshot.image.backend ?? "legacy" },
                connection: observation, canActivate: observation.control && (source !== "managed" || managed?.server.owned === true),
                assignments: localAiAssignments(snapshot.settings, snapshot.image).map(item => ({ ...item,
                    available: item.model ? observation.models.includes(item.model) : null })),
                sharedScope: "This connection is used by all oMLX coding, review and image tasks. Saved model IDs are preserved." }); return true;
        }
        if (req.method === "GET" && url.pathname === "/api/local-coding/image-models") {
            const selectedId = url.searchParams.get("ollamaModel") || undefined;
            const selectedOmlx = url.searchParams.get("omlxModel") || undefined;
            if ([selectedId, selectedOmlx].some(id => id !== undefined && !isLocalCodingModelId(id))) { json(res, 400, { error: "Invalid image model ID." }); return true; }
            const settings = await deps.imageSettings();
            const omlxModel = url.searchParams.has("omlxModel") ? selectedOmlx : settings.models?.omlx;
            const [inventories, omlxInput] = await Promise.all([
                Promise.allSettled([deps.omlxImageModels(), deps.ollamaImageModels(url.searchParams.has("ollamaModel") ? selectedId : settings.models?.ollama)]),
                omlxModel ? deps.omlxImageInput(omlxModel).catch(() => ({ model: omlxModel, state: "unknown" as const }))
                    : Promise.resolve({ state: "not_selected" as const }),
            ]);
            json(res, 200, { settings, selectionApplied: false, canManage: loopback(req), availableMemoryBytes: deps.availableMemory(),
                omlxInput,
                discovered: { omlx: inventories[0].status === "fulfilled" ? inventories[0].value : [],
                    ollama: inventories[1].status === "fulfilled" ? inventories[1].value : [] },
                discoveryErrors: { omlx: inventories[0].status === "rejected" ? "oMLX image inventory unavailable." : null,
                    ollama: inventories[1].status === "rejected" ? "Ollama image inventory unavailable." : null } }); return true;
        }
        if (req.method === "GET" && url.pathname === "/api/local-coding/image-preferences") {
            json(res, 200, { settings: await deps.imageSettings(), selectionApplied: false }); return true;
        }
        if (req.method === "GET" && url.pathname === "/api/local-coding") {
            // Reading the page never writes. Everything below derives from one snapshot, and every oMLX lookup uses its
            // connection source, so a source switch cannot pair old settings with a newer inventory.
            const snapshot = await deps.snapshot(), settings = snapshot.settings;
            // The classifier in force, resolved as inference resolves it (operator policy only locks the choice):
            // a valid environment override; an invalid one (never the saved value); else a saved valid model ID; else none.
            const override = omlxClassifierEnvironmentOverride();
            const classifier: { model: string | null; reason?: string; message?: string } = override.set
                ? override.valid ? { model: override.model! } : { model: null, reason: OMLX_CLASSIFIER_MODEL_INVALID, message: CLASSIFIER_CONFIGURATION_ERROR }
                : isLocalCodingModelId(snapshot.classifier) ? { model: snapshot.classifier }
                : { model: null, reason: OMLX_CLASSIFIER_NOT_CONFIGURED, message: CLASSIFIER_NOT_CONFIGURED_ERROR };
            const hosts = loopback(req) ? await deps.hostProfiles().catch(() => null) : [];
            const cloud = await deps.cloudStatus().catch(() => "unknown");
            let preference, preferenceError: string | undefined;
            try { preference = await deps.preference("coder", undefined, true, undefined, true, { settings, assignments: snapshot.assignments, omlx: snapshot.omlx }); }
            catch {
                preferenceError = "Backend preference inspection failed. You can change the saved settings below; check PRISM_LOCAL_CODING_BACKEND if an environment override is set.";
                // Recovery controls remain available. Inference still refuses a
                // broken configuration rather than silently changing backend.
                // A valid operator backend override stays reported (and keeps restricting the backend selector).
                const envOverride = localCodingBackendOverride();
                preference = { saved: settings.backend, effective: envOverride ?? settings.backend, envOverride, configured: false };
            }
            const managed = await deps.setup.status();
            const inventories = await Promise.allSettled([deps.omlxModels(snapshot.omlx), deps.ollamaModels()]);
            const discovered = { omlx: inventories[0].status === "fulfilled" ? inventories[0].value : [],
                ollama: inventories[1].status === "fulfilled" ? inventories[1].value : [] };
            const discoveryErrors = { omlx: inventories[0].status === "rejected" ? "oMLX model metadata unavailable; memory requirements unknown." : null,
                ollama: inventories[1].status === "rejected" ? "Ollama model inventory unavailable. Check the configured server." : null };
            let connection: { connected: boolean; control: boolean; model?: string; models: string[]; error?: string; adminUrl?: string } = { connected: false, control: false, models: [] };
            try {
                const observation = await deps.inspect(snapshot.omlx);
                connection = { connected: true, control: await deps.connectionControl(snapshot.omlx), models: observation.advertised_models, adminUrl: new URL(observation.url).origin + "/admin" };
                const model = resolveLocalCodingModel(settings, "omlx", "coder") ?? await deps.configuredModel(undefined, snapshot.omlx);
                if (model) connection.model = model;
            } catch (error) { connection.error = error instanceof OmlxError ? error.reason : "Connection check unavailable."; }
            const requiredClassifier = classifier.model;
            const change = omlxClassifierChange();
            const primary = (role: "coder" | "reviewer") => omlxFallbackPrimary(settings, snapshot.assignments, role);
            json(res, 200, { settings, preference, preferenceError, managed, connection, discovered, discoveryErrors,
                revision: snapshot.revision, revisions: snapshot.revisions, assignments: snapshot.assignments,
                ...(loopback(req) ? { taskHosts: snapshot.taskHosts, taskHostsInvalid: snapshot.taskHostsInvalid } : {}),
                fallbacks: { value: snapshot.fallbacks.omlx ?? {}, invalid: snapshot.fallbacksInvalid,
                    limit: snapshot.tuning.maxFallbacks, primaries: { coder: primary("coder"), reviewer: primary("reviewer") } },
                thinking: { value: snapshot.thinking, invalid: snapshot.thinkingInvalid },
                keepLoaded: { value: snapshot.keepLoaded.omlx ?? {}, ollama: snapshot.keepLoaded.ollama ?? {}, invalid: snapshot.keepLoadedInvalid, default: LOCAL_CODING_KEEP_LOADED_DEFAULT,
                    limit: LOCAL_CODING_KEEP_LOADED_STORED_MAX },
                ollamaClassifier: { saved: snapshot.ollamaClassifier || null, invalid: !!snapshot.ollamaClassifier && !isLocalCodingModelId(snapshot.ollamaClassifier), registered: discovered.ollama.map(model => model.id),
                    qualified: ollamaCatalogueTags("classifier"), install: ollamaCatalogueTags("classifier").map(ollamaPullCommand)[0] ?? null,
                    unavailable: !!snapshot.ollamaClassifier && discoveryErrors.ollama === null && !discovered.ollama.some(model => model.id === snapshot.ollamaClassifier) },
                tuning: { value: snapshot.tuning, defaults: LOCAL_CODING_TUNING_DEFAULTS, bounds: LOCAL_CODING_TUNING_BOUNDS,
                    reserveFloorBytes: OMLX_RESERVE_FLOOR_BYTES, invalid: snapshot.tuningInvalid },
                classifier: { saved: snapshot.classifier || null, invalid: !!snapshot.classifier && !isLocalCodingModelId(snapshot.classifier), effective: requiredClassifier, registered: discovered.omlx.map(model => model.id),
                    // Qualification is data (the installer's classifier entries); any registered model can still be chosen by hand.
                    qualified: qualifiedOmlxClassifierIds(),
                    // The model in force is not among those the server lists: reported, never replaced.
                    unavailable: requiredClassifier ? discoveryErrors.omlx === null && !discovered.omlx.some(model => model.id === requiredClassifier) : false,
                    locked: change.allowed ? null : change.reason, ...(classifier.reason ? { reason: classifier.reason } : {}) },
                executionCatalog: { schema: 1, hosts, cloud: { runtime: "synalux", status: cloud, model: null, effort: null,
                    billing: "Synalux plan; developer subscriptions do not provide API credits" } },
                availableMemoryBytes: deps.availableMemory(), canManage: loopback(req),
                requiredClassifier, classifierError: classifier.message }); return true;
        }
        if (req.method !== "POST") { json(res, 405, { error: "Method not allowed" }); return true; }
        // Installing packages is a local operator action. A configured remote
        // dashboard origin and cross-port browser requests do not authorize it.
        // A dashboard save may fill an absent safety model once, after the save itself:
        // reading the page never writes, and the coding, role, fallback, tuning and
        // connection forms reload after saving. An image save and a thinking save never do.
        const done = async (value: unknown) => {
            await deps.migrateClassifier({ registered: options => deps.omlxModels(options) }).catch(() => null);
            await migrateOllamaClassifierSetting(async () => new Set((await deps.ollamaModels()).map(model => model.id))).catch(() => null); json(res, 200, value); return true; };
        const origin = req.headers.origin;
        let sameOrigin = !origin;
        try { if (origin) sameOrigin = new URL(origin).host === req.headers.host; } catch { sameOrigin = false; }
        if (!loopback(req) || !sameOrigin || !req.headers["content-type"]?.startsWith("application/json")) {
            json(res, 403, { error: "Open this dashboard on this Mac to change local coding setup." }); return true;
        }
        const family = ["/api/local-coding/fallback-preferences", "/api/local-coding/tuning-preferences", "/api/local-coding/classifier-preference",
            "/api/local-coding/keep-loaded-preferences", "/api/local-coding/ollama-classifier-preference", "/api/local-coding/thinking-preferences"].includes(url.pathname);
        const body = await readBody(req, url.pathname === "/api/local-coding/image-preferences" || family,
            url.pathname === "/api/local-coding/fallback-preferences" ? MAX_FALLBACK_BODY_BYTES
            : url.pathname === "/api/local-coding/keep-loaded-preferences" ? MAX_KEEP_LOADED_BODY_BYTES : MAX_BODY_BYTES);
        if (family) {
            const value = body as Record<string, unknown>;
            const field = url.pathname.endsWith("fallback-preferences") ? "fallbacks" : url.pathname.endsWith("tuning-preferences") ? "tuning"
                : url.pathname.endsWith("keep-loaded-preferences") ? "keepLoaded" : url.pathname.endsWith("thinking-preferences") ? "thinking" : "model";
            const ollamaClassifier = url.pathname.endsWith("ollama-classifier-preference");
            if (!value || Array.isArray(value) || typeof value !== "object" || Object.keys(value).some(key => key !== field && key !== "revision")
                || !Object.hasOwn(value, field)) throw new LocalAiInputError("This action accepts only its own fields and a revision.");
            // The thinking save answers without done(): its classifier fill would change the record a prepared host task is bound to.
            if (field === "thinking") { await deps.saveThinking(value.thinking, value.revision, deps.ollamaCanThink); json(res, 200, { saved: true }); return true; }
            // oMLX inventory is read after the save's snapshot, from that snapshot's connection source.
            const omlxInventory = (options: Parameters<typeof deps.omlxModels>[0]) => deps.omlxModels(options).catch(() => []);
            if (field === "fallbacks") await deps.saveFallbacks(value.fallbacks, value.revision, omlxInventory);
            else if (field === "tuning") await deps.saveTuning(value.tuning, value.revision);
            else if (field === "keepLoaded") await deps.saveKeepLoaded(value.keepLoaded, value.revision, omlxInventory, await deps.ollamaModels().catch(() => []));
            else if (ollamaClassifier) await deps.saveOllamaClassifier(value.model, value.revision, await deps.ollamaModels().catch(() => []));
            else await deps.saveClassifier(value.model, value.revision, omlxInventory);
            return done({ saved: true });
        }
        if (url.pathname === "/api/local-coding/image-preferences") {
            await deps.saveImageSettings(body);
            json(res, 200, { saved: true, selectionApplied: false }); return true;
        }
        if (url.pathname === "/api/local-coding/preferences") {
            const value = body as { settings?: unknown; revision?: string };
            await deps.saveModels(value?.settings, value?.revision); return done({ saved: true });
        }
        if (url.pathname === "/api/local-coding/model-preferences") {
            const value = body as { settings?: unknown; revision?: string };
            await deps.saveModels(value?.settings, value?.revision); return done({ saved: true });
        }
        if (url.pathname === "/api/local-coding/task-hosts") {
            const value = body as Record<string, unknown>;
            if (!value || Object.keys(value).some(k => !["assignments", "revision"].includes(k))) throw new Error("execution_assignment_invalid");
            await saveTaskHosts(value.assignments, value.revision, deps.hostProfiles);
            json(res, 200, { saved: true }); return true;
        }
        if (url.pathname === "/api/local-coding/role-preferences") {
            const value = body as Record<string, unknown>;
            if (!value || Object.keys(value).some(k => !["assignments", "revision"].includes(k))) throw new Error("execution_assignment_invalid");
            await deps.saveRoles(value.assignments, value.revision); return done({ saved: true });
        }
        if (url.pathname === "/api/local-coding/activate-connection") {
            const value = body as Record<string, unknown>;
            if (!value || Array.isArray(value) || Object.keys(value).some(key => !["source", "revision"].includes(key))
                || (value.source !== "existing" && value.source !== "managed") || typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)) {
                json(res, 400, { error: "Refresh the connection preview before activation." }); return true;
            }
            const observation = await deps.inspectSource(value.source);
            if (!observation.control || (value.source === "managed" && (await deps.setup.status()).server.owned !== true)) {
                json(res, 409, { error: "The server is not ready or managed ownership is unproven. Saved preferences were preserved." }); return true;
            }
            await deps.activateSource(value.source, value.revision); return done({ saved: true, source: value.source });
        }
        if (url.pathname === "/api/local-coding/test") {
            const value = body as Record<string, unknown>;
            if (!value || Array.isArray(value) || Object.keys(value).some(key => !["purpose", "backend"].includes(key))
                || !["coder", "reviewer", "image"].includes(String(value.purpose)) || !["omlx", "ollama"].includes(String(value.backend))) {
                json(res, 400, { error: "Choose a local backend and purpose to test." }); return true;
            }
            const backend = value.backend as "omlx" | "ollama", purpose = value.purpose as "coder" | "reviewer" | "image";
            const coding = await deps.settings(), images = await deps.imageSettings();
            const model = purpose === "image" ? images.models?.[backend] : resolveLocalCodingModel(coding, backend, purpose);
            if (!model) { json(res, 200, { status: "blocked", reason: "model_not_selected", message: "Choose and save a model before testing." }); return true; }
            if (purpose === "reviewer" && coderOnlyReviewBlocked(await readCoderOnlyModels(), model)) {
                json(res, 200, { status: "blocked", reason: "coder_only_review_refused", message: "This model is reserved for coding. Choose another reviewer." });
                return true;
            }
            if (purpose !== "image" && backend === "omlx") {
                // Unset or invalid: blocked before any request reaches a model.
                const classifier = await dashboardClassifier(deps);
                if (classifier.model === null) {
                    json(res, 200, { status: "blocked", reason: classifier.reason, message: classifier.message }); return true;
                }
                if (!(await deps.inspect()).advertised_models.includes(classifier.model)) {
                    json(res, 200, { status: "blocked", reason: "classifier_missing", message: "The required coding/review safety model is not installed. Image tasks do not require the coding pack." }); return true;
                }
            }
            // A cold safety model needs its load allowance on top of the diagnostic's own 60 seconds (never past the call limit).
            const loadAllowanceMs = purpose !== "image" && backend === "omlx"
                ? (await deps.snapshot().then(snapshot => snapshot.tuning?.classifierLoadTimeoutMs, () => undefined)) ?? LOCAL_CODING_TUNING_DEFAULTS.classifierLoadTimeoutMs : 0;
            const args = { mode: "code", max_tokens: 48, think: false, timeout_ms: Math.min(60_000 + loadAllowanceMs, OMLX_MAX_CALL_MS), cloud_fallback: false, verify: false,
                strict_entitlements: true, route_guard: "local", escalation: "report",
                ...(purpose === "image" ? { prompt: "Name the shape and color shown, in one short sentence.", images: [LOCAL_AI_TEST_PNG], image_backend: backend, image_model: model }
                    : { prompt: "Reply exactly LOCAL_READY for this local connection diagnostic.", local_backend: backend, local_role: purpose, local_model: model }) };
            const result = await deps.infer(args), data = result.structuredContent;
            if (data?.status === "host_authorization_required") {
                json(res, 200, { status: "blocked", purpose, backend, model, reason: "host_authorization_required",
                    message: "This host requires review before local execution. Prepare the diagnostic through prism_infer, review its task packet, and execute it with prism local run --host-task <file> --approve." }); return true;
            }
            const reportedBackend = data?.backend;
            // The normal inference result labels Ollama with its served tier
            // or exact selected ID (for example ollama-4b).
            const backendMatches = reportedBackend === backend || backend === "ollama" && typeof reportedBackend === "string"
                && reportedBackend.startsWith("ollama-") && reportedBackend.length > "ollama-".length;
            const passed = !result.isError && backendMatches && data?.model_picked === model && data.used_cloud === false
                && typeof data.output === "string" && data.output.length > 0
                && (data.gate_outcome as { status?: string } | undefined)?.status === "success";
            const refusedReason = passed ? undefined : (data?.gate_outcome as { reason?: string } | undefined)?.reason ?? "local_test_refused";
            // A safety-model failure says what to do about that failure instead of the general advice.
            json(res, 200, { status: passed ? "passed" : "blocked", purpose, backend, model,
                reason: refusedReason,
                message: passed ? "Local request completed. This verifies execution, not model accuracy or future RAM fit."
                    : isOmlxClassifierReason(refusedReason) ? OMLX_CLASSIFIER_NEXT_STEPS[refusedReason]
                    : "Local test was refused. Check capability, safety dependencies, account entitlement and current resources.",
                output: passed ? data?.output : undefined,
                reference: passed && purpose === "image" ? LOCAL_AI_TEST_REFERENCE : undefined }); return true;
        }
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
            json(res, 400, { error: "This action accepts no custom setup arguments." }); return true;
        }
        if (url.pathname === "/api/local-coding/install") { json(res, 202, await deps.setup.install()); return true; }
        if (url.pathname === "/api/local-coding/install-server") { json(res, 202, await deps.setup.install({ models: false })); return true; }
        if (url.pathname === "/api/local-coding/start") { json(res, 202, await deps.setup.start()); return true; }
        if (url.pathname === "/api/local-coding/restart" && deps.setup.restart) { json(res, 202, await deps.setup.restart()); return true; }
        json(res, 404, { error: "Unknown local coding action" }); return true;
    } catch (error) {
        if (error instanceof LocalAiConflict || error instanceof LocalAiLocked) { json(res, 409, { error: error.message }); return true; }
        if (error instanceof LocalAiInputError) { json(res, 400, { error: error.message }); return true; }
        const message = error instanceof OmlxSetupError ? error.message : "Local coding setup unavailable. Check the saved settings or local setup log and retry.";
        json(res, 400, { error: message }); return true;
    }
}
