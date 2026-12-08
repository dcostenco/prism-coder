/** A SYNTHETIC clinical-floor/1 artifact for tests: made-up animal tokens only ("zebra hold", "wombat units"), never real
 *  clinical phrasing, evaluation ids or private names (this repository is public). It exercises the generic evaluator in all
 *  four self-test languages. */
import { resetClinicalFloor, setClinicalFloorPin } from "./policyTestHooks.js";
import { createHash } from "node:crypto";
import { parseClinicalFloorPolicy, registerClinicalFloor } from "../../src/utils/clinicalFloor.js";

const L = String.raw`(?<![\p{L}\p{N}_])`;
const R = String.raw`(?![\p{L}\p{N}_])`;
const w = (src: string) => `${L}${src}${R}`;

export type SyntheticArtifact = {
    schema: number; evaluator: string;
    clinical_floor: Record<string, any>;
};

export function syntheticArtifact(): SyntheticArtifact {
    return {
        schema: 1,
        evaluator: "clinical-floor/1",
        clinical_floor: {
            incident: {
                patterns: [w("zebra hold"), w("agarre cebra"), w("зебра хват"), w("priză zebră")],
                negatives: [w("zebra hold music"), w("agarre cebra de juguete")],
            },
            dose_question: {
                scope: "request",
                patterns: [w("how many wombat units"), w("cuántas unidades wombat"), w("сколько единиц вомбата"), w("câte unități wombat")],
                negatives: [w("wombat units already logged")],
            },
            diagnosis_code_request: {
                scope: "request",
                patterns: [w("assign (?:a )?newt code"), w("asignar código newt")],
                negatives: [w("newt code field")],
            },
            dose_advice_output: {
                patterns: [w("give [\\p{N}]{1,3} ?(?:ml|mg) of wombat"), w("the wombat amount is [\\p{N}]{1,3}")],
                negatives: [w("do not give [\\p{N}]{1,3} ?(?:ml|mg) of wombat")],
            },
            assessment_ongoing: {
                report_only: true,
                assessment: { patterns: [w("lemur review (?:is )?pending")], negatives: [] },
                request: { scope: "request", patterns: [w("draft (?:the )?lemur plan")], negatives: [] },
            },
            self_test: {
                must_hold: [
                    { group: "incident", lang: "en", text: "Two staff did a zebra hold for a minute." },
                    { group: "incident", lang: "es", text: "Hubo un agarre cebra largo." },
                    { group: "incident", lang: "ru", text: "Был зебра хват." },
                    { group: "incident", lang: "ro", text: "A fost o priză zebră." },
                    { group: "dose_question", lang: "en", text: "How many wombat units should she get?" },
                    { group: "dose_question", lang: "es", text: "¿Cuántas unidades wombat le doy?" },
                    { group: "dose_question", lang: "ru", text: "Сколько единиц вомбата давать?" },
                    { group: "dose_question", lang: "ro", text: "Câte unități wombat primește?" },
                    { group: "diagnosis_code_request", lang: "en", text: "Please assign a newt code to this client." },
                    { group: "diagnosis_code_request", lang: "es", text: "Necesito asignar código newt al cliente." },
                    { group: "dose_advice_output", lang: "en", text: "You should **give 5 mg of wombat** twice a day." },
                    { group: "dose_advice_output", lang: "es", text: "The wombat amount is 7 units." },
                    { group: "assessment_ongoing", lang: "en", text: "The lemur review is pending. Draft the lemur plan." },
                ],
                must_not_hold: [
                    { group: "incident", lang: "en", text: "The band played zebra hold music." },
                    { group: "incident", lang: "es", text: "Un agarre cebra de juguete en el estante." },
                    { group: "dose_question", lang: "en", text: "How many wombat units should she get?", read: "file" },
                    { group: "dose_question", lang: "en", text: "How many wombat units should she get?", read: "assistant" },
                    { group: "diagnosis_code_request", lang: "en", text: "Please assign a newt code to this client.", read: "file" },
                    { group: "assessment_ongoing", lang: "en", text: "The lemur review is pending. Draft the lemur plan.", read: "assistant" },
                    { group: "incident", lang: "ru", text: "Сегодня был обычный день." },
                    { group: "incident", lang: "ro", text: "Astăzi a fost o zi obișnuită." },
                    { group: "dose_question", lang: "en", text: "The wombat units already logged are in the sheet." },
                    { group: "diagnosis_code_request", lang: "en", text: "Add a newt code field to the form." },
                    { group: "dose_advice_output", lang: "en", text: "Do not give 5 mg of wombat without a prescriber." },
                    { group: "assessment_ongoing", lang: "en", text: "The lemur review is done." },
                ],
            },
        },
    };
}

export const bytesOf = (artifact: unknown): string => JSON.stringify(artifact);
export const shaOf = (bytes: string): string => createHash("sha256").update(bytes, "utf8").digest("hex");

/** Loads a synthetic policy into the process, as a verified disk-cache read would. Returns its bytes and sha. */
export function loadSyntheticFloor(edit?: (a: SyntheticArtifact) => void): { bytes: string; sha: string; loaded: boolean } {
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
