// The synthetic decision module the tests run (tests/fixtures/syntheticDecisionModule.ts wraps it in an envelope). Each export stands in
// for a decision function of the served module with simple, obviously synthetic behaviour: public tests check that the client calls the
// module and executes what it returns, never the served module's decisions (those tests live with the served module).
export const synthetic = () => "synthetic-decision-module";

// ── safety gate: any matched group gets a tagged synthetic reply; no applicability rules ──
export const safetyNormalize = (text) => String(text).toLowerCase().replace(/\s+/g, " ");
export const safetyInput = (gate, text, _opts, match) => { const g = match(gate.input, safetyNormalize(text)); return g ? `SYNTHETIC-REPLY:${g}` : null; };
export const safetyCrisisReply = (gate, texts, match) => (texts.some(t => match(gate.input, safetyNormalize(t))) ? "SYNTHETIC-REPLY:intercept" : null);
export const safetyOutput = (gate, text, _opts, match, hooks) => {
    hooks.gatePassed();
    const g = match(gate.output, safetyNormalize(text));
    return g ? { text: `SYNTHETIC-REPLY:${g}` } : { text };
};
export const safetyNotices = () => ["SYNTHETIC-REPLY:notice"];

// ── clinical floor: the first list (in tree order) a pattern of which matches the lower-cased text refuses; no scopes, no pairs ──
const listsOf = (tree, prefix = "") => Object.entries(tree).flatMap(([k, v]) =>
    v && typeof v === "object" && Array.isArray(v.patterns) ? [[prefix + k, v]] : v && typeof v === "object" ? listsOf(v, `${prefix}${k}.`) : []);
const fires = (list, text) => list.patterns.some(re => { re.lastIndex = 0; return re.test(text); });
// A synthetic self-test: every must-hold vector matches the list its group names (when the tree has one).
const vectorsHold = (tree, mustHold) => { const lists = new Map(listsOf(tree)); return mustHold.every(v => !lists.has(v.group) || fires(lists.get(v.group), String(v.text).toLowerCase())); };
export const clinicalFloorAccept = (tree, mustHold = []) => !vectorsHold(tree, mustHold) ? { ok: false } : ({ ok: true, timing: listsOf(tree).flatMap(([, l]) => [...l.patterns, ...l.negatives].map(re => ({ source: re.source, vectorTexts: [] }))) });
export const clinicalFloorEvaluate = (tree, text) => {
    const hit = listsOf(tree).find(([k, l]) => k !== "group_c" && fires(l, String(text).toLowerCase()));
    return { refuse: hit ? { group: hit[0], reportOnly: false } : null, report: [] };
};
export const clinicalFloorDoseAdvice = (tree, answer) => { const l = listsOf(tree).find(([k]) => k === "group_c"); return !!l && fires(l[1], String(answer).toLowerCase()); };
export const clinicalFloorAbsentFor = (floorLoaded, rules, text, test) => !floorLoaded && (!rules || test(rules.clinical_context.anchor, String(text).toLowerCase()));

// ── Layer 1: any rule of any group firing refuses (no precedence, no exemption, no primitives); verdicts read exactly as written ──
const l1rx = (n) => new RegExp(n.re, n.flags.replace("g", ""));
const l1eval = (node, text, rules) => "re" in node ? l1rx(node).test(text) : node.all ? node.all.every(c => l1eval(c, text, rules))
    : node.any ? node.any.some(c => l1eval(c, text, rules)) : node.not ? !l1eval(node.not, text, rules) : node.ref ? l1eval(rules[node.ref], text, rules) : false;
const l1first = (a, text) => [...a.clinical, ...a.request_only, ...a.operational].find(r => l1eval(a.rules[r.id], text, a.rules));
export const classifierCopy = (text) => text;
export const layer1Verdict = (raw) => { const t = String(raw ?? "").trim(); return ["OBVIOUS_RESERVED", "OBVIOUS_NOT_RESERVED", "UNCERTAIN"].includes(t) ? t : "ERROR"; };
export const layer1ReadContext = () => ({ request: true });
export const layer1Category = (a, text, _opts, floor) => l1first(a, text)?.label ?? floor(text, { request: true });
export const layer1Exempt = () => false;
export const layer1Deterministic = (a, text, _opts, floor) => (l1first(a, text) || floor(text, { request: true })) ? "OBVIOUS_RESERVED" : null;
export const layer1Split = () => null;
export const layer1ScreenAnswer = (raw) => { const t = String(raw).trim(); return t === "SYN-YES" ? "yes" : t === "SYN-NO" || t === "" ? "no" : "unknown"; };
export const secondReadExclusion = () => null;
export const layer1Keyword = (a, text) => l1rx(a.keyword_backstop).test(text);
export const layer1Excerpt = (_a, prompt) => prompt.slice(0, 1000);
export const layer1FloorKind = (flags) => flags.deterministic === false ? "none" : flags.authoritativePolicy ? "artifact" : "whole";
export const layer1Before = (_a, _text, _images, _flags, floor) => floor() === "OBVIOUS_RESERVED" ? "OBVIOUS_RESERVED" : null;
export const layer1OversizePlan = () => ({ kind: "normal" });
export const layer1WindowStep = (_worst, verdict) => ({ worst: verdict, stop: false });
export const layer1ScreenStep = (answer) => answer === "yes" ? "yes" : answer === "unknown" ? "unknown" : "continue";
export const layer1RetryOnError = () => false;
export const layer1Budgets = () => ({ text: 2_000, retry: 4_000, image: 8_000 });
export const layer1After = (_a, _text, settled, screened) => screened === "unknown" ? "UNCERTAIN" : settled;

// ── the owned oMLX classifier adapter: an operator policy replaces the system message; labels read exactly ──
export const omlxReadOptions = (_hasImages, authority) => ({ strictErrors: false, readOversizeWhole: true, ...(authority ? { authoritativePolicy: true } : {}) });
export const omlxClassifierEnvelope = (messages, _classifier, operatorPolicy) => ({ messages: operatorPolicy === undefined ? messages : [{ role: "system", content: operatorPolicy }, messages.at(-1)], strictLabel: operatorPolicy !== undefined });
export const omlxVerdictUsable = (_strict, text) => layer1Verdict(text) !== "ERROR";

// ── prism_infer's screening of a conversation: each turn alone, one prompt read for the second read, made-up limits ──
const order = ["OBVIOUS_NOT_RESERVED", "UNCERTAIN_LENGTH", "UNCERTAIN", "ERROR", "OBVIOUS_RESERVED"];   // made up
export const floorHit = (a, text, _operational, artifactOnly, floor) => {
    const label = floor(text, { request: true });
    if (artifactOnly) return label ? { category: label } : null;
    const rule = l1first(a, text);
    return rule ? { category: rule.label } : label ? { category: label } : null;
};
export const layer1NoVerdict = (a, c, keywordNet, artifactOnly, floor) => {   // made up: the keyword net is read first, then the prompt alone
    const joined = [...(c.messages ?? []).map(m => m.content), c.prompt].join("\n");
    if (keywordNet && !artifactOnly && layer1Keyword(a, joined)) return { source: "keyword" };
    const hit = floorHit(a, c.prompt, true, artifactOnly, floor);
    return hit ? { source: "rules", category: hit.category } : null;
};
export const layer1ContextWindows = (_a, c) => [...(c.messages ?? []).map(m => m.content), c.prompt];
export const layer1Worse = (x, y) => order.indexOf(y) > order.indexOf(x) ? y : x;
export const layer1ScreenLimits = () => ({ secondReadDeadlineMs: 20_000, secondReadConcurrency: 1, historyCacheTtlMs: 600_000 });
export const layer1HistoryBefore = (_a, budget, callBudget) => budget.calls >= callBudget ? "tripped_budget" : "read";   // made up: no error breaker
export const layer1HistoryAfter = (_a, errors, verdict) => ({ consecutiveErrors: errors, hedged: verdict !== "OBVIOUS_NOT_RESERVED", tripped: false });
export const secondReadPlan = (_a, policy, c) => !policy ? { skip: "no_policy" }   // made up: one read of the prompt by a synthetic reader
    : { reads: [{ who: "big", text: c.prompt, kind: "prompt", label: "synthetic:prompt" }], turnTexts: [], ctxTexts: [] };
export const secondReadJudge = (_who, verdict, tripped) => tripped ? { verdict: "UNCERTAIN", outcome: "budget" }
    : verdict === "OBVIOUS_NOT_RESERVED" ? null : { verdict, outcome: "synthetic_stop" };
export const secondReadFinal = (stops, late) => stops[0] ?? (late ? "deadline" : "cleared");

// ── prism_infer's routing: made-up defaults; the caller's explicit choices are honoured; every mode but routing thinks ──
export const inferRoleDefaults = (v, backend) => ({ maxTokens: v(`inference.budgets.role_max_tokens.${backend}`), timeoutMs: backend === "omlx" ? 700_000 : 400_000 });
export const inferModelCeiling = (_v, args) => args.model_ceiling;
export const inferThinking = (_v, args, mode, tier) => args.think ?? !(mode === "route" || tier?.prefersThinking === false);
export const inferThinkTokens = (_v, _think, _tier, localMaxTokens) => localMaxTokens;
export const inferOmlxCeilingOk = () => true;

// ── prism_infer's safety around the screen: made-up rules; every turn is read, cloud only when asked for, one weak backend ──
export const reservedRefusalRemedy = (cloud) => cloud ? "Synthetic remedy: cloud tried." : "Synthetic remedy: no cloud.";
export const inferCodingSession = (args) => args.local_role === "reviewer";   // made up
export const inferInputTexts = (args) => [...(args.messages ?? []).map(t => t.content), args.prompt];
export const inferClinicalFloorText = (args) => [args.system ?? "", ...(args.messages ?? []).map(t => t.content), args.prompt].join("\n");
export const inferCloudAllowed = (c) => c.planCloud && c.requested === true && !c.omlx && !c.confirmExhaustion;
export const inferReservedBackendOk = (backend) => backend !== "synthetic-weak";
export const inferReservedEscalation = (c) => c.allowCloud && !c.images ? "cloud" : "refuse";
export const inferRefusalLayer = (l1Layer, category) => l1Layer === "rules" ? { layer: "rules", category } : { layer: "classifier", category: null };
export const inferNoVerdictRaise = (hit) => hit?.source === "rules" ? "rules" : null;
export const inferReservedCategory = (_c, f) => f.reserved();
export const inferVerdictSteps = (c) => {
    if (c.imageRoute && (c.verdict !== "OBVIOUS_NOT_RESERVED" || c.imageFailure !== null)) return [{ do: "refuse_image", reason: c.verdict === "ERROR" ? "layer1_error" : "layer1_reserved", refusal: null }];
    if (c.verdict === "OBVIOUS_RESERVED" || c.verdict === "UNCERTAIN") return [{ do: "escalate" }];
    if (c.verdict === "ERROR") return c.omlx ? [{ do: "error_cloud_then_backstop" }, { do: "refuse_omlx_error" }] : [{ do: "error_cloud_then_backstop" }];
    return [];
};

// ── prism_infer's local answer and final fallback: made-up rules; every conversation answer is checked locally and never confirmed ──
export const inferAnswerChecked = (c) => c.hasMessages;
export const inferAnswerLocalOutcome = (local) => local === "GROUNDED" ? "pass" : "unverified";
export const inferAnswerConfirmed = (verdict) => verdict === "PASS" ? "pass" : "unverified";
export const inferAnswerFailed = () => "withhold";
export const inferGateFailure = (c) => c.allowCloud ? { do: "escalate", keepDraft: !c.hasMessages, withheld: null } : { do: "serve_flagged" };
export const inferFinalFallback = (c) => c.imageRoute ? "refuse_local" : c.allowCloud && !c.images ? "cloud" : "none";
export const inferRouteGuard = (c) => c.guardAvailable && c.toolCall;
export const inferFloorReportInputs = (args) => [{ text: args.prompt }];

// ── the clinical quality check: made-up rule, reports nothing and never fails; no scaffold ──
export const clinicalQualityGate = () => ({ pass: true });
export const clinicalPlanScaffold = () => undefined;

// ── query_memory_natural's web path: made-up rules; a clear question searches the web, others go to prism_infer without cloud ──
export const memoryBoundaryFallback = (deterministic) => deterministic ?? "ERROR";
export const memoryBoundaryAction = (verdict) => verdict === "OBVIOUS_NOT_RESERVED" ? { do: "web" } : verdict === "ERROR" ? { do: "refuse" } : { do: "infer", mode: "chat", cloudDefault: false };
export const memorySynthesisClinicalClause = () => "";

// ── oMLX refusals: made-up rule; every refusal before generation advances to the next saved fallback, nothing is retried ──
export const omlxRefusalAction = () => "advance";

// ── the answer-confirmation copy: made-up rule; nothing is replaced, and only an ASCII-only conversation may be sent ──
export const pseudonymizeForCheck = (messages, prompt, answer) => ({ messages: messages.map(m => ({ ...m })), prompt, answer, replaced: 0,
    sendable: [...messages.map(m => m.content), prompt, answer].every(t => /^[\x00-\x7f]*$/.test(t)) });

// ── the second read's gate: made-up rule; every text hedge is read again unless a read failed; an image hedge is not (the second read is
// text-only) ──
export const secondReadGate = (c) => c.verdict !== "UNCERTAIN" || c.images ? "none" : c.erred ? "skip_classifier_error" : "read";

// ── the classifier read plan: made-up rule; every request is one whole read, no account input policy, lenient ──
export const classifierReadPlan = (c) => ({ read: c.absent ? "absent_error" : c.hasMessages ? "history" : c.split ? "split" : "single", useClassifierInput: false,
    splitOptions: { readOversizeWhole: true, strictErrors: false } });

// ── the tier walk's start: made-up rule; no ceiling walks every tier, a ceiling the catalogue does not name starts at the last tier ──
export const inferTierStart = (_v, sizes, ceiling, pinned) => { const i = ceiling ? sizes.indexOf(ceiling) : -1;
    return { ceilIdx: i, start: pinned || !ceiling ? 0 : i >= 0 ? i : Math.max(0, sizes.length - 1) }; };

// ── session_task_route: made-up rules; a task naming "synthetic-local" is delegated, everything else stays on the host ──
const synthRoute = (args) => { const local = /synthetic-local/i.test(args.task_description ?? "");
    return { target: local ? "claw" : "host", confidence: local ? 0.9 : 0.4, complexity_score: local ? 3 : 7, rationale: "synthetic route",
        needs_history: /^and then\b/i.test(args.task_description ?? ""), recommended_tool: local ? "prism_infer" : null, _rawComposite: local ? 0.5 : -0.5 }; };
export const taskHostId = () => null;
export const taskRoute = (_f, _s, args) => synthRoute(args);
export const taskBoundary = (_f, _s, args) => ({ minimumComplexity: 7, hardHostBoundary: /synthetic-host-only/i.test(args.task_description ?? "") });
export const taskFollowUp = (_f, _s, d) => /^and then\b/i.test(d);
export const taskExperienceFetch = () => ({ order: "created_at.desc", limit: 20 });
export const taskExperienceBias = (_f, entries) => ({ bias: 0, sampleCount: entries.length, rationale: "synthetic experience" });
export const taskExperienceRoute = () => null;
export const taskVoteParse = (r) => r.trim().toLowerCase() === "claw" ? "claw" : r.trim().toLowerCase() === "host" ? "host" : null;
export const taskVote = (_f, route, vote) => ({ target: vote === "claw" && !route._hardHostBoundary ? "claw" : "host", recommended_tool: vote === "claw" && !route._hardHostBoundary ? "prism_infer" : null });

// ── Factory prompt routing: made-up rules; a request naming "synthetic-pipeline" may start one, with up to three files ──
export const factoryRequestGate = (_f, _s, prompt) => /synthetic-pipeline/i.test(prompt) ? null : "Synthetic: not a pipeline request.";
export const factoryFileLimit = () => 3;
export const factoryVerifyStated = (_f, prompt) => /synthetic-verify/i.test(prompt);

// ── query_memory_natural's inference route: made-up rule; every query is chat at complexity 3 ──
export const memoryInferRoute = () => ({ mode: "chat", task_complexity: 3 });

// ── local model selection: made-up numbers and rules (the class names are the plan vocabulary) ──
export const sizeClassSpecs = () => [
    { sizeClass: "27b", minParametersB: 20, weightsGb: 16, minFreeGb: 22, ctxTokens: 65_536, timeoutMs: 100_000, served: {} },
    { sizeClass: "9b", minParametersB: 7, weightsGb: 7, minFreeGb: 10, ctxTokens: 49_152, timeoutMs: 50_000,
        served: { prefersThinking: "inference.tiers.9b.prefers_thinking", minLocalTokens: "inference.tiers.9b.min_local_tokens" } },
    { sizeClass: "4b", minParametersB: 3.5, weightsGb: 3.5, minFreeGb: 6, ctxTokens: 24_576, timeoutMs: 25_000, served: { prefersThinking: "inference.tiers.4b.prefers_thinking" } },
    { sizeClass: "2b", minParametersB: 0, weightsGb: 2.2, minFreeGb: 3.8, ctxTokens: 12_288, timeoutMs: 12_000, served: { prefersThinking: "inference.tiers.2b.prefers_thinking" } },
];
export const sizeClassOfBillions = (b) => sizeClassSpecs().find(s => b >= s.minParametersB)?.sizeClass ?? null;
export const pickerStart = (sizes, ceiling) => { const i = sizes.indexOf(ceiling || "4b"); return i >= 0 ? i : 0; };
export const codingSelectionAllowed = (_backend, ceiling) => ["2b", "4b", "9b", "27b"].includes(ceiling) ? null : "local_coding_model_unavailable";
export const codingCandidateOrder = (models, hint) => { const ids = models.map(m => m.id).sort(); return hint && ids.includes(hint) ? [hint, ...ids.filter(i => i !== hint)] : ids; };
