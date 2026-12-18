/** Test-only access to the pinned safety policies' slots and loaders. The product code exposes no way to unload or re-pin them. */
import { policySlotTestHooks } from "../../src/utils/policyCache.js";
import { clinicalFloorSlot } from "../../src/utils/clinicalFloor.js";
import { classifierAddendaSlot } from "../../src/utils/classifierAddenda.js";

export const resetClinicalFloor = (): void => policySlotTestHooks(clinicalFloorSlot()).reset();
/** A synthetic artifact's hash stands in for the release pin. */
export const setClinicalFloorPin = (sha: string | null): void => policySlotTestHooks(clinicalFloorSlot()).setPin!(sha);
export const resetClassifierAddenda = (): void => policySlotTestHooks(classifierAddendaSlot()).reset();
export const setClassifierAddendaPin = (sha: string | null): void => policySlotTestHooks(classifierAddendaSlot()).setPin!(sha);
/** Forgets both loaders' in-flight load and backoff, and both slots. (The loader module is imported lazily: the global test setup loads
 *  this file, and a test's own mocks of the portal configuration must still apply to the first import of the loader.) */
export const resetSafetyLoaders = async (): Promise<void> => {
    const loader = await import("../../src/utils/inferencePolicy.js");
    policySlotTestHooks(loader.getClinicalFloorPolicy).reset();
    policySlotTestHooks(loader.getClassifierAddendaPolicy).reset();
    resetClinicalFloor(); resetClassifierAddenda();
};
