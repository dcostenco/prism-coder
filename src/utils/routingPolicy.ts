/**
 * The no-routing-policy table (thin client; owner: everything to the host). Routing is decided only with both routing kinds verified:
 *
 *   routing-safety  routing-feature  result
 *   absent          either           host
 *   present         absent           host; the hard boundary is computed (its complexity)
 *   present         present          full routing
 *
 * In every row without full routing there is no delegation recommendation, experience adjustment or second opinion; the rationale is
 * ROUTING_POLICY_ABSENT_RATIONALE; needs_history is false. The router, direct prism_infer and Factory read this before any routing value.
 */
import { activePolicyScoped, capturePolicySnapshot, getRoutingFeaturePolicy, getThinSafetyPolicy, loadPlanPolicies } from "./inferencePolicy.js";
import { entitlementsExpired, getEntitlements, peekEntitlements, permitted, portalConfigured, type PrismEntitlements } from "./entitlements.js";

export const ROUTING_POLICY_ABSENT_RATIONALE = "routing policy not loaded";
/** The complexity reported when routing-safety is absent too (the value previous releases reported for a handoff). */
export const ROUTING_POLICY_ABSENT_COMPLEXITY = 5;

/** Before an operation captures its snapshot: a routing kind that is not in memory is read from the verified disk cache or asked of the
 *  portal once, bounded by the load deadline. The routing feature is asked for only by an account entitled to it (an unentitled one is
 *  refused, and asking would spend the account's policy requests). A process that has not read the plan yet (a fresh CLI, a server's first
 *  call) reads it first, so an entitled account is never handed to the host for want of a cached plan. Never throws. */
export async function loadRoutingPolicies(): Promise<void> {
    if (activePolicyScoped()) return;
    const now = capturePolicySnapshot();
    await Promise.all([
        now.routing_safety ? null : getThinSafetyPolicy("routing_safety").catch(() => null),
        now.model_catalogue ? null : getThinSafetyPolicy("model_catalogue").catch(() => null),
        // Which of the routing feature and the plan policies this account may use is served with its entitlements. A verified copy on disk
        // is read first (it exists only while the account was permitted: a denial removes it), so a restart with no connection keeps it;
        // the portal is asked only by a permitted account. A feature held in memory: its cached entitlements decide, read again once
        // expired, or when none is cached and a portal is configured (it was read from disk while offline); a downgrade then drops it
        // before this snapshot. A feature read from disk (a restart) always resolves them, so its plan policies load and a downgrade while
        // Prism was stopped drops it.
        now.routing_feature
            ? (entitlementsExpired() || (peekEntitlements() === null && portalConfigured()) ? servedEntitlements() : Promise.resolve(peekEntitlements())).then((plan) =>
                permitted(plan, "plan_policies") ? loadPlanPolicies() : null)
            : getRoutingFeaturePolicy({ cacheOnly: true }).catch(() => null).then((held) => servedEntitlements().then((plan) => Promise.all([
                !held && permitted(plan, "routing_feature") ? getRoutingFeaturePolicy().catch(() => null) : null,
                permitted(plan, "plan_policies") ? loadPlanPolicies() : null,
            ]))),
    ]);
}

async function servedEntitlements(): Promise<PrismEntitlements | null> {
    if (entitlementsExpired()) return getEntitlements().catch(() => null);
    return peekEntitlements() ?? await getEntitlements().catch(() => null);
}
