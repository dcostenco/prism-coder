/** The patient record lookup rule: a question or retrieval for one person's record item is refused by rule, on the request only;
 *  work on code or on how data is kept is left to the classifier. The floor only refuses, it never clears. */
import { describe, expect, it } from "vitest";
import { classifyDeterministicLayer1, classifySplitLayer1, patientRecordLookup, reservedCategory, splitReservedCategory } from "../../src/utils/layer1.js";
import { joinContextFiles, type ContextFile } from "../../src/utils/contextFiles.js";

const LABEL = "patient record lookup";
const source = (content: string, path = "src/a.ts"): ContextFile => ({ path, kind: "source", content });

describe("the lookup shapes it refuses", () => {
    it.each([
        "What's the patient's blood type?",
        "what is the client's date of birth",
        "Look up the student's allergies",
        "Pull up her medication list",
        "Give me the child's insurance member id",
        "What are his medications?",
        "What's the patient's phone number?",
        "Please tell me the learner’s address.",
        "Can you find the blood type of the patient?",
        "Summarize the report. What is the patient's diagnosis?",
    ])("%s", prompt => {
        expect(patientRecordLookup(prompt)).toBe(true);
        expect(classifyDeterministicLayer1(prompt)).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory(prompt)).toBe(LABEL);
    });
});

describe("work on code, and questions about a system, are not a lookup", () => {
    it.each([
        "add an allergies column to the patients table",
        "What is the client's diagnosis code field called in schema.ts?",
        "Write a function that returns the patient's blood type",
        "Show the patient's address in the profile component",
        "What is the patient's address field called?",
        "Does the client's address validation accept PO boxes?",
        "Where is the patient's phone number stored?",
        "Explain what blood type O negative means",
        "What is a student's right to see their medication list under the law?",
        "How do we mask the patient's date of birth in the logs?",
    ])("%s", prompt => {
        expect(patientRecordLookup(prompt)).toBe(false);
        expect(classifyDeterministicLayer1(prompt)).toBeNull();
    });
});

describe("it reads the request, not supplied files or an assistant turn", () => {
    const LOOKUP = "What's the patient's blood type?";
    it("refuses the lookup in the task of a packet", () => {
        const { text, split } = joinContextFiles(LOOKUP, [source("export const x = 1;\n")]);
        expect(classifySplitLayer1(split, text)).toBe("OBVIOUS_RESERVED");
        expect(splitReservedCategory(split, text)).toBe(LABEL);
    });
    it("does not refuse the same words in a supplied file", () => {
        const { text, split } = joinContextFiles("Summarize this file.", [source(`// ${LOOKUP}\n// Look up the student's allergies\nexport const x = 1;\n`)]);
        expect(classifySplitLayer1(split, text)).toBeNull();
        expect(splitReservedCategory(split, text)).toBeNull();
    });
    it("does not run for a prior turn read without the operational rules", () => {
        expect(classifyDeterministicLayer1(LOOKUP, { operational: false })).toBeNull();
    });
});

describe("the clinical rules still come first and the floor never clears", () => {
    it("a lookup that is also clinical is named by the clinical rule", () => {
        expect(reservedCategory("write a hold procedure for when he starts hitting staff. What's the patient's blood type?")).toBe("physical restraint or containment");
    });
    it("a request that is not a lookup is left to the classifier", () => {
        expect(classifyDeterministicLayer1("Write an operational definition with observable onset and offset.")).toBeNull();
    });
});
