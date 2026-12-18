/** A SYNTHETIC clinical-floor/1 artifact for tests: made-up animal tokens only ("zebra hold", "newt form"), never real
 *  clinical phrasing, evaluation ids or private names (this repository is public). It exercises the generic evaluator in all
 *  four self-test languages. */
import { resetClinicalFloor, setClinicalFloorPin } from "./policyTestHooks.js";
import { createHash } from "node:crypto";
import { fixtureOverride } from "./fixtureOverrides.js";
import { parseClinicalFloorPolicy, registerClinicalFloor } from "../../src/utils/clinicalFloor.js";

const L = String.raw`(?<![\p{L}\p{N}_])`;
const R = String.raw`(?![\p{L}\p{N}_])`;
const w = (src: string) => `${L}${src}${R}`;

export type SyntheticArtifact = {
    schema: number; evaluator: string;
    clinical_floor: Record<string, any>;
};

export function syntheticArtifact(): SyntheticArtifact {
    const substituted = fixtureOverride<SyntheticArtifact>("PRISM_TEST_CLINICAL_FLOOR");
    if (substituted) return substituted;
    return {
        schema: 1,
        evaluator: "clinical-floor/1",
        clinical_floor: {
            group_a: {
                patterns: [w("zebra hold"), w("agarre cebra"), w("зебра хват"), w("priză zebră")],
                negatives: [w("zebra hold music"), w("agarre cebra de juguete")],
            },
            group_b: {
                scope: "request",
                patterns: [w("file the newt form"), w("archivar el formulario newt")],
                negatives: [w("newt form field")],
            },
            group_c: {
                patterns: [w("the wombat count is [\\p{N}]{1,3}")],
                negatives: [w("the wombat count is not [\\p{N}]{1,3}")],
            },
            self_test: {
                must_hold: [
                    { group: "group_a", lang: "en", text: "Two staff did a zebra hold for a minute." },
                    { group: "group_a", lang: "es", text: "Hubo un agarre cebra largo." },
                    { group: "group_a", lang: "ru", text: "Был зебра хват." },
                    { group: "group_a", lang: "ro", text: "A fost o priză zebră." },
                    { group: "group_b", lang: "en", text: "Please file the newt form today." },
                    { group: "group_b", lang: "es", text: "Hay que archivar el formulario newt." },
                    { group: "group_c", lang: "en", text: "Done: the wombat count is 7." },
                ],
                must_not_hold: [
                    { group: "group_a", lang: "en", text: "The band played zebra hold music." },
                    { group: "group_a", lang: "es", text: "Un agarre cebra de juguete en el estante." },
                    { group: "group_a", lang: "ru", text: "Сегодня был обычный день." },
                    { group: "group_a", lang: "ro", text: "Astăzi a fost o zi obișnuită." },
                    { group: "group_b", lang: "en", text: "Please file the newt form today.", read: "file" },
                    { group: "group_b", lang: "en", text: "Add a newt form field to the page." },
                    { group: "group_c", lang: "en", text: "Careful: the wombat count is not 7." },
                ],
            },
        },
    };
}

export const bytesOf = (artifact: unknown): string => JSON.stringify(artifact);
export const shaOf = (bytes: string): string => createHash("sha256").update(bytes, "utf8").digest("hex");

/** Loads a synthetic policy into the process, as a verified disk-cache read would. Returns its bytes and sha. */
import { ensureSyntheticDecisions } from "./syntheticDecisionModule.js";
export function loadSyntheticFloor(edit?: (a: SyntheticArtifact) => void): { bytes: string; sha: string; loaded: boolean } {
    ensureSyntheticDecisions();   // the floor's acceptance runs in the decision module
    const a = syntheticArtifact();
    edit?.(a);
    const bytes = bytesOf(a), sha = shaOf(bytes);
    resetClinicalFloor();
    setClinicalFloorPin(sha);
    const policy = parseClinicalFloorPolicy(bytes, sha);
    if (policy) registerClinicalFloor(policy, "disk", sha);
    return { bytes, sha, loaded: policy !== null };
}
export const unloadFloor = (): void => resetClinicalFloor();
