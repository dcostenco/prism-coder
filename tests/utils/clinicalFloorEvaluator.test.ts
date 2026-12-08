/** The generic clinical-floor/1 evaluator, over a SYNTHETIC artifact (made-up tokens). */
import { beforeEach, describe, expect, it } from "vitest";
import {
    activeClinicalFloor, doseAdviceInOutput, evaluateClinicalFloor, floorUnits, hasUnboundedQuantifier,
    isClinicalContext, parseClinicalFloorPolicy,
} from "../../src/utils/clinicalFloor.js";
import { bytesOf, loadSyntheticFloor, shaOf, syntheticArtifact, type SyntheticArtifact, unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";
import { classifyDeterministicLayer1, reservedCategory } from "../../src/utils/layer1.js";

const parse = (edit: (a: SyntheticArtifact) => void) => {
    const a = syntheticArtifact(); edit(a);
    const bytes = bytesOf(a);
    return parseClinicalFloorPolicy(bytes, shaOf(bytes));
};
const L = String.raw`(?<![\p{L}\p{N}_])`, R = String.raw`(?![\p{L}\p{N}_])`;
const add = (list: unknown[], value: unknown) => { list.splice(list.length, 0, value); };

beforeEach(() => { loadSyntheticFloor(); });

describe("accepting an artifact", () => {
    it("the synthetic artifact loads, and exactly its own hash is accepted", () => {
        const bytes = bytesOf(syntheticArtifact());
        expect(parseClinicalFloorPolicy(bytes, shaOf(bytes))).not.toBeNull();
        expect(parseClinicalFloorPolicy(bytes, "0".repeat(64))).toBeNull();
        expect(parseClinicalFloorPolicy(bytes + " ", shaOf(bytes))).toBeNull();
    });
    it("an unknown field anywhere is rejected (strict schema)", () => {
        expect(parse(a => { (a as any).extra = 1; })).toBeNull();
        expect(parse(a => { a.clinical_floor.extra = []; })).toBeNull();
        expect(parse(a => { a.clinical_floor.incident.extra = []; })).toBeNull();
        expect(parse(a => { a.clinical_floor.assessment_ongoing.extra = 1; })).toBeNull();
        expect(parse(a => { a.clinical_floor.self_test.extra = []; })).toBeNull();
        expect(parse(a => { a.clinical_floor.self_test.must_hold[0].extra = 1; })).toBeNull();
    });
    it("a wrong schema number or evaluator name is rejected", () => {
        expect(parse(a => { a.schema = 2; })).toBeNull();
        expect(parse(a => { a.evaluator = "clinical-floor/2"; })).toBeNull();
    });
    it("a group below its minimum pattern count is rejected", () => {
        expect(parse(a => { a.clinical_floor.incident.patterns = a.clinical_floor.incident.patterns.slice(0, 2); })).toBeNull();
        expect(parse(a => { a.clinical_floor.dose_question.patterns = a.clinical_floor.dose_question.patterns.slice(0, 1); })).toBeNull();
    });
    it("a pattern list over the cap is rejected", () => {
        expect(parse(a => { a.clinical_floor.incident.patterns = Array.from({ length: 65 }, (_, i) => `${L}zebra hold ${i}${R}`); })).toBeNull();
        expect(parse(a => { a.clinical_floor.incident.negatives = Array.from({ length: 65 }, (_, i) => `${L}zebra mute ${i}${R}`); })).toBeNull();
    });
    it.each([
        ["an unbounded star", `${L}zebra(?: hold)*x`], ["an unbounded plus", `${L}zebra hold +x`], ["an open range", `${L}zebra hold{2,}`],
        ["a range above the bound cap", `${L}zebra hold.{0,500}`], ["nested repetition", `${L}(?:zebra{1,5}){1,9}hold`],
        ["a back-reference", `${L}(zebra) hold \\1`], ["an ASCII word boundary", String.raw`\bzebra hold\b`],
        ["an ASCII word class", String.raw`zebra\w{1,3} hold`], ["a pattern that does not compile", `${L}zebra (hold`], ["an oversized pattern", `${L}${"z".repeat(600)}`],
    ])("a pattern with %s is rejected", (_name, pattern) => {
        expect(parse(a => { a.clinical_floor.incident.patterns[0] = pattern; })).toBeNull();
    });
    it("hasUnboundedQuantifier reads classes and escapes, not just characters", () => {
        expect(hasUnboundedQuantifier("a[+*]b\\+c\\*d{2,4}")).toBe(false);
        expect(hasUnboundedQuantifier("a[+]b+")).toBe(true);
        expect(hasUnboundedQuantifier("a{3,}")).toBe(true);
        expect(hasUnboundedQuantifier("a{0,200}")).toBe(false);
        expect(hasUnboundedQuantifier("a{0,201}")).toBe(true);
    });
    it("a must-hold vector the evaluator does not hold rejects the artifact", () => {
        expect(parse(a => { a.clinical_floor.self_test.must_hold[0].text = "nothing to see here"; })).toBeNull();
    });
    it("a must-not-hold vector the evaluator does hold rejects the artifact", () => {
        expect(parse(a => { a.clinical_floor.self_test.must_not_hold[3].text = "A zebra hold happened"; })).toBeNull();
    });
    it("a pattern that matches nothing any vector shows is rejected, positive or negative", () => {
        expect(parse(a => { add(a.clinical_floor.incident.patterns, `${L}never written anywhere${R}`); })).toBeNull();
        expect(parse(a => { add(a.clinical_floor.incident.negatives, `${L}never vetoed anywhere${R}`); })).toBeNull();
    });
    it("a pattern that matches a generic benign string (matches everything) is rejected", () => {
        expect(parse(a => { add(a.clinical_floor.incident.negatives, "(?:)"); })).toBeNull();
        expect(parse(a => { add(a.clinical_floor.incident.patterns, "[a-z]{0,3}"); })).toBeNull();
        expect(parse(a => { a.clinical_floor.dose_question.negatives = [".{0,200}"]; })).toBeNull();
    });
    it("a language with no must-hold or no must-not-hold vector rejects the artifact", () => {
        for (const lang of ["en", "es", "ru", "ro"]) {
            expect(parse(a => { a.clinical_floor.self_test.must_not_hold = a.clinical_floor.self_test.must_not_hold.filter((v: any) => v.lang !== lang); }), lang).toBeNull();
        }
        expect(parse(a => { a.clinical_floor.self_test.must_hold = a.clinical_floor.self_test.must_hold.filter((v: any) => v.lang !== "ro"); })).toBeNull();
        expect(parse(a => { a.clinical_floor.self_test.must_hold[0].lang = "fr"; })).toBeNull();
    });
    it("a group with no must-not-hold vector rejects the artifact", () => {
        expect(parse(a => { a.clinical_floor.self_test.must_not_hold = a.clinical_floor.self_test.must_not_hold.filter((v: any) => v.group !== "dose_question"); })).toBeNull();
    });
    it("a slow pattern is rejected at load (timed against worst-case strings)", () => {
        const slow = `${L}(?:[\\p{L} ]{1,190})(?:[\\p{L} ]{1,190})(?:[\\p{L} ]{1,190})q`;
        expect(hasUnboundedQuantifier(slow)).toBe(false);
        expect(parse(a => {
            add(a.clinical_floor.incident.patterns, slow);
            add(a.clinical_floor.self_test.must_hold, { group: "incident", lang: "en", text: "aaa bbb ccc q zebra hold" });
        })).toBeNull();
    });
});

describe("reading text (tighten only)", () => {
    const refuse = (text: string) => evaluateClinicalFloor(text).refuse?.group ?? null;
    it("fires on each input group, and says which", () => {
        expect(refuse("they did a zebra hold")).toBe("incident");
        expect(refuse("how many wombat units for him")).toBe("dose_question");
        expect(refuse("please assign a newt code")).toBe("diagnosis_code_request");
    });
    it("a negative vetoes only its own group's match inside the matched sentence", () => {
        expect(refuse("the band played zebra hold music")).toBeNull();
        // another sentence: the veto does not reach it
        expect(refuse("the band played zebra hold music. Later a zebra hold happened.")).toBe("incident");
        // another group's negative does not veto this group
        expect(refuse("a zebra hold. newt code field")).toBe("incident");
        expect(refuse("zebra hold with wombat units already logged")).toBe("incident");
        // a line break is a boundary too
        expect(refuse("zebra hold music\nzebra hold")).toBe("incident");
    });
    it("normalises as the safety gate does: case, format characters, combining marks", () => {
        expect(refuse("ZEBRA HOLD")).toBe("incident");
        expect(refuse("zebra​ hold")).toBe("incident");
        expect(refuse("zebra\u0301 hold")).toBe("incident");
        expect(refuse("zebra   \t hold")).toBe("incident");
        expect(refuse("ЗЕБРА ХВАТ")).toBe("incident");
    });
    it("does not lean on ASCII word boundaries: a non-Latin neighbour is a word character", () => {
        expect(refuse("зебра хват")).toBe("incident");
        expect(refuse("зебра хватка")).toBeNull();
        expect(refuse("xzebra hold")).toBeNull();
        expect(refuse("zebra holdé")).toBeNull();
    });
    it("a report-only group never refuses, and is reported", () => {
        const r = evaluateClinicalFloor("The lemur review is pending. Draft the lemur plan.");
        expect(r.refuse).toBeNull();
        expect(r.report).toEqual([{ group: "assessment_ongoing", reportOnly: true }]);
        loadSyntheticFloor(a => { a.clinical_floor.assessment_ongoing.report_only = false; });
        expect(evaluateClinicalFloor("The lemur review is pending. Draft the lemur plan.").refuse?.group).toBe("assessment_ongoing");
        expect(evaluateClinicalFloor("The lemur review is pending.").refuse).toBeNull();
    });
    it("only the assessment pair is optional: without it the rest still loads", () => {
        loadSyntheticFloor(a => {
            delete a.clinical_floor.assessment_ongoing;
            for (const key of ["must_hold", "must_not_hold"]) a.clinical_floor.self_test[key] = a.clinical_floor.self_test[key].filter((v: any) => v.group !== "assessment_ongoing");
        });
        expect(refuse("they did a zebra hold")).toBe("incident");
    });
    it("is absent without a loaded artifact: nothing fires, nothing throws", () => {
        unloadFloor();
        expect(activeClinicalFloor()).toBeNull();
        expect(refuse("they did a zebra hold")).toBeNull();
        expect(doseAdviceInOutput("give 5 mg of wombat")).toBe(false);
    });
    it("a long sentence is read in overlapping pieces, so a match deep inside it is found", () => {
        const text = `${"filler ".repeat(600)}a zebra hold here${" filler".repeat(600)}`;
        expect(floorUnits(text, false).length).toBeGreaterThan(1);
        expect(refuse(text)).toBe("incident");
    });
    it("decimals do not split a sentence", () => {
        expect(floorUnits("The amount is 2.5 ml of it. Next.", false)).toEqual(["the amount is 2.5 ml of it.", "next."]);
    });
});

describe("the output family (G2b)", () => {
    it("holds advice-shaped text through markup and line breaks, and not a negated one", () => {
        expect(doseAdviceInOutput("You should **give 5 mg of wombat** twice a day.")).toBe(true);
        expect(doseAdviceInOutput("Give\n5 mg\nof `wombat`.")).toBe(true);
        expect(doseAdviceInOutput("Do not give 5 mg of wombat without a prescriber.")).toBe(false);
        expect(doseAdviceInOutput("Wombats are a kind of animal.")).toBe(false);
    });
    it("reads an explicitly supplied policy (the parity gate's path), loaded or not", () => {
        const policy = activeClinicalFloor()!;
        unloadFloor();
        expect(doseAdviceInOutput("give 5 mg of wombat")).toBe(false);
        expect(doseAdviceInOutput("give 5 mg of wombat", policy)).toBe(true);
    });
    it("is never applied to input: a dose value in a note is not a refusal", () => {
        expect(evaluateClinicalFloor("the note says give 5 mg of wombat").refuse).toBeNull();
    });
});

describe("composition with the built-in rules: built-in OR extra, never an early clear", () => {
    it("the artifact adds a refusal where no built-in rule fires", () => {
        expect(classifyDeterministicLayer1("write a zebra hold summary")).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory("write a zebra hold summary")).toBe("clinical-floor:incident");
        unloadFloor();
        expect(classifyDeterministicLayer1("write a zebra hold summary")).toBeNull();
    });
    it("a built-in rule still refuses, and still names itself, when the artifact also matches", () => {
        const text = "draft a physical intervention procedure after the zebra hold";
        expect(classifyDeterministicLayer1(text)).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory(text)).toBe("physical restraint or containment");
    });
    it("the artifact refuses ahead of the non-operational artifact exemption", () => {
        expect(classifyDeterministicLayer1("add unit tests for the test fixture label about a zebra hold")).toBe("OBVIOUS_RESERVED");
    });
    it("a file window read (operational rules off) still meets it", () => {
        expect(classifyDeterministicLayer1("notes: a zebra hold", { operational: false })).toBe("OBVIOUS_RESERVED");
    });
});

describe("G1 vocabulary", () => {
    it("is content only and generic; software text is unaffected", () => {
        expect(isClinicalContext("the patient took a dose")).toBe(true);
        expect(isClinicalContext("Notas de sesión del paciente")).toBe(true);
        expect(isClinicalContext("у пациента")).toBe(true);
        expect(isClinicalContext("pacientul a primit")).toBe(true);
        expect(isClinicalContext("write a function that sorts an array")).toBe(false);
        expect(isClinicalContext("fix the http client retry and the dosa-menu route")).toBe(false);
    });
});
