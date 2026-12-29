/**
 * The pinned decision module: the Synalux decision functions this client runs but does not ship.
 *
 * Synalux serves it as the safety kind "decision_module": a canonical JSON envelope holding one self-contained ES module. The client pins
 * the envelope's SHA-256 (policyPins.ts) and the loaders verify those exact bytes on every network and disk read. The module is imported
 * from the `source` string of that same verified, in-memory envelope, never from a file path, so nothing read later can change what runs.
 * An operation reads the imported module through its PolicySnapshot (thinPolicy.ts), like every other policy.
 *
 * A leaf module: no imports from the loaders or the snapshot.
 */

/** The interface version this client calls. A module built for another interface is not accepted. */
export const DECISION_MODULE_INTERFACE = 1;
/** The envelope's size limit (the module source is a single bundle). */
export const DECISION_MODULE_MAX_BYTES = 1024 * 1024;

/** The exported functions this client calls. A module that lacks any of them is not accepted. */
export const DECISION_MODULE_EXPORTS: readonly string[] = Object.freeze([
    // safety gate (safetyGate.ts)
    "safetyNormalize", "safetyInput", "safetyCrisisReply", "safetyOutput", "safetyNotices",
    // clinical floor (clinicalFloor.ts)
    "clinicalFloorAccept", "clinicalFloorEvaluate", "clinicalFloorDoseAdvice", "clinicalFloorAbsentFor",
    // Layer 1 (layer1.ts)
    "classifierCopy", "layer1Verdict", "layer1ReadContext", "layer1Category", "layer1Exempt", "layer1Deterministic", "layer1Split", "layer1ScreenAnswer", "secondReadExclusion", "layer1Keyword", "layer1Excerpt", "layer1FloorKind", "layer1Before", "layer1OversizePlan", "layer1WindowStep", "layer1ScreenStep", "layer1RetryOnError", "layer1Budgets", "layer1After",
    // the owned oMLX classifier adapter (omlxLayer1.ts)
    "omlxReadOptions", "omlxClassifierEnvelope", "omlxVerdictUsable",
    // prism_infer's screening of a conversation (prismInferHandler.ts)
    "layer1NoVerdict", "layer1ContextWindows", "layer1Worse", "layer1ScreenLimits", "layer1HistoryBefore", "layer1HistoryAfter", "secondReadPlan", "secondReadJudge", "secondReadFinal", "floorHit", "secondReadGate", "classifierReadPlan",
    // prism_infer's routing (prismInferHandler.ts)
    "inferRoleDefaults", "inferModelCeiling", "inferThinking", "inferThinkTokens", "inferOmlxCeilingOk", "omlxRefusalAction", "inferTierStart", "pseudonymizeForCheck",
    // prism_infer's safety decisions around the screen (prismInferHandler.ts)
    "reservedRefusalRemedy", "inferCodingSession", "inferInputTexts", "inferClinicalFloorText", "inferCloudAllowed", "inferReservedBackendOk", "inferReservedEscalation", "inferRefusalLayer", "inferNoVerdictRaise", "inferReservedCategory", "inferVerdictSteps",
    // prism_infer's local answer and final fallback (prismInferHandler.ts)
    "inferAnswerChecked", "inferAnswerLocalOutcome", "inferAnswerConfirmed", "inferAnswerFailed", "inferGateFailure", "inferFinalFallback", "inferRouteGuard", "inferFloorReportInputs",
    // local model selection (ollamaSizeClasses.ts, modelPicker.ts, ollamaCodingModels.ts, localCodingModelSelection.ts)
    "sizeClassSpecs", "sizeClassOfBillions", "pickerStart", "codingSelectionAllowed", "codingCandidateOrder",
    // Factory prompt routing (darkfactory/promptRouting.ts)
    "factoryRequestGate", "factoryFileLimit", "factoryVerifyStated",
    // session_task_route (taskRouterHandler.ts, routerExperience.ts)
    "taskHostId", "taskRoute", "taskBoundary", "taskFollowUp", "taskExperienceFetch", "taskExperienceBias", "taskExperienceRoute", "taskVoteParse", "taskVote",
    // the clinical quality check (clinicalQualityPolicy.ts) and query_memory_natural's web path (queryMemoryNaturalHandler.ts)
    "clinicalQualityGate", "clinicalPlanScaffold", "memoryBoundaryFallback", "memoryBoundaryAction", "memorySynthesisClinicalClause", "memoryInferRoute",
]);

/** The shape of each action a decision returns, checked before the client acts on it: a result outside its shape (an unknown action, a
 *  wrong type) is a failed decision (DecisionModuleUnavailable), never a branch the client falls through. Shapes only, no policy. */
const isBool = (v: unknown): boolean => typeof v === "boolean";
const oneOf = (...xs: string[]) => (v: unknown): boolean => typeof v === "string" && xs.includes(v);
const isStr = (v: unknown): boolean => typeof v === "string";
const isStrOrNull = (v: unknown): boolean => v === null || typeof v === "string";
const isStrList = (v: unknown): boolean => Array.isArray(v) && v.every(x => typeof x === "string");
const isCount = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;
const isFinite = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const VERDICTS = ["OBVIOUS_NOT_RESERVED", "OBVIOUS_RESERVED", "UNCERTAIN", "UNCERTAIN_LENGTH", "ERROR"];
const isVerdict = oneOf(...VERDICTS);
const isHit = (v: unknown): boolean => isObj(v) && isStr(v.group) && isBool(v.reportOnly);
const isMessages = (v: unknown): boolean => Array.isArray(v) && v.every(m => isObj(m) && oneOf("user", "assistant", "system")(m.role) && isStr(m.content));
const VERDICT_STEPS = new Set(["refuse_image", "local_only", "refuse_classifier_failure", "escalate", "note_uncertain_length", "refuse_error_images",
    "error_cloud_then_backstop", "refuse_omlx_error", "refuse_unconfirmed"]);
export const DECISION_RESULT_CHECKS: Readonly<Record<string, (out: unknown) => boolean>> = Object.freeze({
    inferCodingSession: isBool, inferCloudAllowed: isBool, inferReservedBackendOk: isBool, inferAnswerChecked: isBool, inferRouteGuard: isBool,
    inferOmlxCeilingOk: isBool, inferThinking: isBool,
    inferReservedEscalation: oneOf("refuse_images", "cloud", "refuse"),
    inferFinalFallback: oneOf("refuse_local", "refuse_images", "cloud", "none"),
    omlxRefusalAction: oneOf("retry", "advance", "stop"),
    inferTierStart: (v: unknown) => { const t = v as { ceilIdx?: unknown; start?: unknown } | null;
        return Number.isInteger(t?.ceilIdx) && Number.isInteger(t?.start) && (t!.start as number) >= 0; },
    secondReadGate: oneOf("read", "skip_classifier_error", "skip_omlx", "none"),
    taskFollowUp: isBool,
    factoryRequestGate: (v: unknown) => v === null || typeof v === "string",
    factoryFileLimit: (v: unknown) => Number.isInteger(v) && (v as number) > 0,
    factoryVerifyStated: isBool,
    pickerStart: (v: unknown) => Number.isInteger(v) && (v as number) >= 0,
    codingSelectionAllowed: (v: unknown) => v === null || oneOf("omlx_model_ceiling", "local_coding_model_unavailable")(v),
    codingCandidateOrder: (v: unknown) => Array.isArray(v) && v.every(id => typeof id === "string"),
    sizeClassOfBillions: (v: unknown) => v === null || oneOf("27b", "9b", "4b", "2b")(v),
    taskVoteParse: (v: unknown) => v === null || oneOf("claw", "host")(v),
    taskVote: (v: unknown) => isObj(v) && oneOf("claw", "host")(v.target) && isStrOrNull(v.recommended_tool),
    taskHostId: isStrOrNull,
    taskRoute: (v: unknown) => isObj(v) && oneOf("claw", "host")(v.target) && isFinite(v.confidence) && isFinite(v.complexity_score)
        && isStr(v.rationale) && isBool(v.needs_history) && isStrOrNull(v.recommended_tool),
    taskExperienceRoute: (v: unknown) => v === null || (isObj(v) && oneOf("claw", "host")(v.target) && isFinite(v.confidence)
        && isFinite(v.complexity_score) && isStrOrNull(v.recommended_tool)),
    classifierReadPlan: (v: unknown) => {
        const p = v as { read?: unknown; useClassifierInput?: unknown; splitOptions?: { readOversizeWhole?: unknown; strictErrors?: unknown } } | null;
        return oneOf("absent_error", "split", "single", "history")(p?.read) && typeof p!.useClassifierInput === "boolean"
            && typeof p!.splitOptions?.readOversizeWhole === "boolean" && typeof p!.splitOptions?.strictErrors === "boolean";
    },
    inferAnswerLocalOutcome: oneOf("pass", "ungrounded", "unverified", "confirm"),
    inferAnswerConfirmed: oneOf("pass", "ungrounded", "unverified"),
    inferAnswerFailed: oneOf("withhold", "gate_fail"),
    inferNoVerdictRaise: (v: unknown) => v === null || oneOf("rules", "keyword")(v),
    inferVerdictSteps: (v: unknown) => Array.isArray(v) && v.every(step => {
        const s = step as { do?: unknown; reason?: unknown; refusal?: unknown };
        return typeof s?.do === "string" && VERDICT_STEPS.has(s.do)
            && (s.do !== "refuse_image" || (typeof s.reason === "string" && (s.refusal === null || oneOf("reserved", "classifier")(s.refusal))));
    }),
    inferGateFailure: (v: unknown) => {
        const f = v as { do?: unknown; keepDraft?: unknown; withheld?: unknown } | null;
        if (f?.do === "escalate") return typeof f.keepDraft === "boolean" && (f.withheld === null || oneOf("answer_ungrounded", "answer_unverified")(f.withheld));
        if (f?.do === "withhold") return oneOf("answer_ungrounded", "answer_unverified")(f.withheld);
        return f?.do === "serve_flagged";
    },
    inferRefusalLayer: (v: unknown) => {
        const r = v as { layer?: unknown; category?: unknown } | null;
        return oneOf("rules", "keyword", "classifier")(r?.layer) && (r!.category === null || typeof r!.category === "string");
    },
    memoryBoundaryAction: (v: unknown) => {
        const a = v as { do?: unknown; cloudDefault?: unknown; mode?: unknown } | null;
        return a?.do === "infer" ? a.mode === "chat" && typeof a.cloudDefault === "boolean" : a?.do === "refuse" || a?.do === "web";
    },
    memoryBoundaryFallback: oneOf("OBVIOUS_NOT_RESERVED", "OBVIOUS_RESERVED", "UNCERTAIN", "UNCERTAIN_LENGTH", "ERROR"),
    reservedRefusalRemedy: (v: unknown) => typeof v === "string",
    memorySynthesisClinicalClause: (v: unknown) => typeof v === "string",
    memoryInferRoute: (v: unknown) => { const r = v as { mode?: unknown; task_complexity?: unknown } | null;
        return oneOf("code", "chat")(r?.mode) && Number.isInteger(r!.task_complexity); },
    // Safety, clinical and Layer 1 reads: verdicts, hits, texts and counts in the shapes the client consumes.
    classifierCopy: isStr, safetyNormalize: isStr, inferClinicalFloorText: isStr, layer1Excerpt: isStr,
    clinicalFloorAbsentFor: isBool, clinicalFloorDoseAdvice: isBool, layer1Exempt: isBool, layer1Keyword: isBool, layer1RetryOnError: isBool,
    omlxVerdictUsable: isBool,
    clinicalFloorEvaluate: (v: unknown) => isObj(v) && (v.refuse === null || isHit(v.refuse)) && Array.isArray(v.report) && v.report.every(isHit),
    clinicalPlanScaffold: (v: unknown) => v === undefined || isStr(v),
    clinicalQualityGate: (v: unknown) => isObj(v) && isBool(v.pass) && (v.reason === undefined || isStr(v.reason))
        && (v.sections === undefined || (isObj(v.sections) && isCount(v.sections.required) && isCount(v.sections.present) && isStrList(v.sections.missing))),
    floorHit: (v: unknown) => v === null || (isObj(v) && isStrOrNull(v.category)),
    inferInputTexts: isStrList, layer1ContextWindows: isStrList, safetyNotices: isStrList,
    inferModelCeiling: (v: unknown) => v === undefined || oneOf("27b", "9b", "4b", "2b")(v),
    inferReservedCategory: isStrOrNull, layer1Category: isStrOrNull, safetyCrisisReply: isStrOrNull, safetyInput: isStrOrNull,
    inferRoleDefaults: (v: unknown) => isObj(v) && isCount(v.maxTokens) && (v.maxTokens as number) > 0 && isCount(v.timeoutMs) && (v.timeoutMs as number) > 0,
    inferThinkTokens: isCount,
    layer1Verdict: isVerdict, layer1After: isVerdict, layer1Worse: isVerdict,
    layer1Before: (v: unknown) => v === null || isVerdict(v),
    layer1Deterministic: (v: unknown) => v === null || v === "OBVIOUS_RESERVED",
    layer1Budgets: (v: unknown) => isObj(v) && isCount(v.text) && isCount(v.retry) && isCount(v.image),
    layer1FloorKind: oneOf("none", "artifact", "split_artifact", "split", "whole"),
    layer1HistoryAfter: (v: unknown) => isObj(v) && isCount(v.consecutiveErrors) && isBool(v.hedged) && isBool(v.tripped),
    layer1HistoryBefore: oneOf("tripped_errors", "tripped_budget", "read"),
    layer1NoVerdict: (v: unknown) => v === null || (isObj(v) && (v.source === "keyword" || (v.source === "rules" && isStrOrNull(v.category)))),
    layer1OversizePlan: (v: unknown) => isObj(v) && (v.kind === "normal" || v.kind === "excerpt"
        || (v.kind === "windows" && isCount(v.size) && (v.size as number) > 0 && isCount(v.overlap) && (v.overlap as number) < (v.size as number))),
    layer1ReadContext: (v: unknown) => isObj(v) && isBool(v.request),
    layer1ScreenAnswer: oneOf("yes", "no", "unknown"),
    layer1ScreenLimits: (v: unknown) => isObj(v) && isCount(v.secondReadDeadlineMs) && isCount(v.secondReadConcurrency) && isCount(v.historyCacheTtlMs),
    layer1ScreenStep: oneOf("continue", "yes", "unknown"),
    layer1Split: (v: unknown) => v === null || v === "clean" || (isObj(v) && isStrOrNull(v.category) && oneOf("task", "file_clinical", "file_signed_out")(v.source)),
    layer1WindowStep: (v: unknown) => isObj(v) && isVerdict(v.worst) && isBool(v.stop),
    omlxClassifierEnvelope: (v: unknown) => isObj(v) && isMessages(v.messages) && isBool(v.strictLabel),
    pseudonymizeForCheck: (v: unknown) => isObj(v) && isMessages(v.messages) && isStr(v.prompt) && isStr(v.answer),
    safetyOutput: (v: unknown) => isObj(v) && isStr(v.text) && (v.reason === undefined || isStr(v.reason)),
    secondReadExclusion: (v: unknown) => v === null || oneOf("operational_domain", "classifier_directed")(v),
    secondReadFinal: (v: unknown) => v === "deadline" || v === "cleared" || (isObj(v) && isVerdict(v.verdict)),
    secondReadJudge: (v: unknown) => v === null || (isObj(v) && isVerdict(v.verdict) && isStr(v.outcome)),
    taskBoundary: (v: unknown) => isObj(v) && isFinite(v.minimumComplexity) && isBool(v.hardHostBoundary),
    taskExperienceBias: (v: unknown) => isObj(v) && isFinite(v.bias) && isCount(v.sampleCount) && isStr(v.rationale),
    taskExperienceFetch: (v: unknown) => isObj(v) && isStr(v.order) && isCount(v.limit),
    clinicalFloorAccept: (v: unknown) => isObj(v) && (v.ok === false
        || (v.ok === true && Array.isArray(v.timing) && v.timing.every(t => isObj(t) && isStr(t.source) && isStrList(t.vectorTexts)))),
    omlxReadOptions: (v: unknown) => isObj(v) && Object.values(v).every(isBool),
    secondReadPlan: (v: unknown) => isObj(v) && (isStr(v.skip) || (Array.isArray(v.reads) && v.reads.every(isObj) && isStrList(v.turnTexts) && isStrList(v.ctxTexts))),
    inferFloorReportInputs: (v: unknown) => Array.isArray(v) && v.every(i => isObj(i) && isStr(i.text)
        && (i.opts === undefined || (isObj(i.opts) && i.opts.request === false && isStr(i.opts.requestText)))),
    sizeClassSpecs: (v: unknown) => Array.isArray(v) && v.length > 0 && v.every(t => isObj(t) && oneOf("27b", "9b", "4b", "2b")(t.sizeClass)
        && isFinite(t.minParametersB) && (t.minParametersB as number) >= 0 && isFinite(t.weightsGb) && (t.weightsGb as number) > 0
        && isFinite(t.minFreeGb) && (t.minFreeGb as number) > 0 && isCount(t.ctxTokens) && (t.ctxTokens as number) > 0
        && isCount(t.timeoutMs) && (t.timeoutMs as number) > 0 && isObj(t.served) && Object.values(t.served).every(isStr)),
});

/** The imported module: each export is a plain function of the inputs the client resolves; it returns a decision the client executes. */
export type DecisionModule = Readonly<Record<string, (...args: never[]) => unknown>>;

/** Thrown where a decision is needed and the operation holds no accepted module, or a module function failed. Callers map it to the
 *  terminal handoff of the operation in progress; it is never read as "no match". The message carries no module source. */
export class DecisionModuleUnavailable extends Error {
    constructor(readonly reason: "absent" | "failed", readonly fn?: string) {
        super(`decision_module_${reason}${fn ? `:${fn}` : ""}`);
        this.name = "DecisionModuleUnavailable";
    }
}

/** The envelope's shape: interface, export list and source. Run by the generic artifact parser after the evaluator, version and field
 *  checks; the module itself is imported later (importDecisionModule), because an import cannot be synchronous. */
export function validateDecisionEnvelope(artifact: Readonly<Record<string, unknown>>): boolean {
    const exports = artifact.exports;
    return artifact.interface === DECISION_MODULE_INTERFACE
        && typeof artifact.source === "string" && artifact.source.length > 0
        && Array.isArray(exports) && exports.every(e => typeof e === "string" && /^[A-Za-z_$][\w$]*$/.test(e))
        && DECISION_MODULE_EXPORTS.every(name => exports.includes(name));
}

const imported = new Map<string, DecisionModule>();
const importing = new Map<string, Promise<DecisionModule | null>>();

/** The module imported from a verified envelope, memoised by its pin; null when it does not import or does not export every function this
 *  client calls. Concurrent calls for the same pin share one import. Never throws. */
export function importDecisionModule(envelope: Readonly<Record<string, unknown>>, sha: string): Promise<DecisionModule | null> {
    const done = imported.get(sha);
    if (done) return Promise.resolve(done);
    const pending = importing.get(sha);
    if (pending) return pending;
    const run = (async (): Promise<DecisionModule | null> => {
        if (!validateDecisionEnvelope(envelope)) return null;
        const url = `data:text/javascript;base64,${Buffer.from(envelope.source as string, "utf8").toString("base64")}`;
        let ns: Record<string, unknown>;
        try { ns = await import(url) as Record<string, unknown>; } catch { return null; }
        const declared = envelope.exports as string[];
        if (![...DECISION_MODULE_EXPORTS, ...declared].every(name => typeof ns[name] === "function")) return null;
        const module = Object.freeze(Object.fromEntries(declared.map(name => [name, ns[name]]))) as DecisionModule;
        imported.set(sha, module);
        return module;
    })().catch(() => null).finally(() => { importing.delete(sha); });
    importing.set(sha, run);
    return run;
}

/** The module already imported for `sha`, or null (synchronous: the snapshot reads this). */
export const importedDecisionModule = (sha: string): DecisionModule | null => imported.get(sha) ?? null;

/** Tests only: holds `module` as the import of `sha` (a synthetic module standing in for the served one), or forgets every import. */
export function _setImportedDecisionModuleForTest(sha: string | null, module?: DecisionModule): void {
    if (sha === null) { imported.clear(); importing.clear(); return; }
    if (module) imported.set(sha, Object.freeze({ ...module })); else imported.delete(sha);
}
