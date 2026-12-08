/** Test-only access to the pinned safety policies' slots and loaders. The product code exposes no way to unload or re-pin them. */
import { POLICY_SLOT_TEST_HOOKS, type PolicySlot, type PolicySlotTestHooks } from "../../src/utils/policyCache.js";
import { clinicalFloorSlot } from "../../src/utils/clinicalFloor.js";
import { classifierAddendaSlot } from "../../src/utils/classifierAddenda.js";

const hooksOf = (holder: unknown): PolicySlotTestHooks => (holder as Record<symbol, PolicySlotTestHooks>)[POLICY_SLOT_TEST_HOOKS];
const slotHooks = (slot: PolicySlot<unknown>) => hooksOf(slot);

export const resetClinicalFloor = (): void => slotHooks(clinicalFloorSlot() as PolicySlot<unknown>).reset();
/** A synthetic artifact's hash stands in for the release pin. */
export const setClinicalFloorPin = (sha: string | null): void => slotHooks(clinicalFloorSlot() as PolicySlot<unknown>).setPin(sha);
export const resetClassifierAddenda = (): void => slotHooks(classifierAddendaSlot() as PolicySlot<unknown>).reset();
export const setClassifierAddendaPin = (sha: string | null): void => slotHooks(classifierAddendaSlot() as PolicySlot<unknown>).setPin(sha);
/** Forgets both loaders' in-flight load and backoff, and both slots. (The loader module is imported lazily: the global test setup loads
 *  this file, and a test's own mocks of the portal configuration must still apply to the first import of the loader.) */
export const resetSafetyLoaders = async (): Promise<void> => {
    const loader = await import("../../src/utils/inferencePolicy.js");
    hooksOf(loader.getClinicalFloorPolicy).reset();
    hooksOf(loader.getClassifierAddendaPolicy).reset();
};
