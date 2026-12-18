/**
 * Which policy state each safety DECISION of a request saw, stamped at the moment the decision is made (not when the result is built, by
 * which time a policy may have loaded). A request runs inside collectPolicyDecisions; each decision point records the clinical-floor and
 * classifier-addenda state it is about to act on. Bookkeeping only: nothing here changes an outcome.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { clinicalFloorProvenance } from "./clinicalFloor.js";
import { classifierAddendaProvenance } from "./classifierAddenda.js";
import type { PolicyProvenance } from "./policyCache.js";

/** g1: the clinical-context check; floor: the deterministic floor's start; classifier_read: a classifier read (and its addendum lookup); output_safety: the final-text check. */
export type PolicyDecisionPoint = "g1" | "floor" | "classifier_read" | "output_safety";
export interface PolicyDecision { decision: PolicyDecisionPoint; clinical_floor: PolicyProvenance; classifier_addenda: PolicyProvenance }

const MAX_DECISIONS = 32;
const store = new AsyncLocalStorage<PolicyDecision[]>();

const same = (a: PolicyProvenance, b: PolicyProvenance): boolean => a.sha === b.sha && a.source === b.source && a.loaded === b.loaded;

/** Records the state a decision sees. Outside a request it does nothing; a repeat of the same decision at the same state is not recorded twice. */
export function recordPolicyDecision(decision: PolicyDecisionPoint): void {
    const decisions = store.getStore();
    if (!decisions || decisions.length >= MAX_DECISIONS) return;
    const entry: PolicyDecision = { decision, clinical_floor: clinicalFloorProvenance(), classifier_addenda: classifierAddendaProvenance() };
    const last = decisions[decisions.length - 1];
    if (last && last.decision === decision && same(last.clinical_floor, entry.clinical_floor) && same(last.classifier_addenda, entry.classifier_addenda)) return;
    decisions.splice(decisions.length, 0, entry);
}

/** Runs one request and returns its result with `policy_decisions` attached (when any decision was recorded). */
export async function collectPolicyDecisions<T extends object | null>(run: () => Promise<T>): Promise<T> {
    const decisions: PolicyDecision[] = [];
    const result = await store.run(decisions, run);
    return result !== null && decisions.length > 0 ? Object.assign(result, { policy_decisions: decisions }) : result;
}
