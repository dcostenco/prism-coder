/** The generic clinical-floor/1 evaluator, over a SYNTHETIC artifact (made-up tokens). */
import { beforeEach, describe, expect, it } from "vitest";
import {
    activeClinicalFloor, clinicalFloorReport, doseAdviceInOutput, evaluateClinicalFloor, floorUnits, hasTooManyVariableQuantifiers, hasUnboundedQuantifier,
    isClinicalContext, parseClinicalFloorPolicy,
} from "../../src/utils/clinicalFloor.js";
import { hasNestedRepetition } from "../../src/utils/patternGuard.js";
import { patternsAreFast } from "../../src/utils/patternTiming.js";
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
        expect(parse(a => { a.clinical_floor.self_test.must_not_hold.find((v: any) => v.lang === "ro").text = "A zebra hold happened"; })).toBeNull();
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
        // a veto reaches only a match it overlaps: the second, unvetoed match in the same sentence still holds
        expect(refuse("zebra hold music and then a zebra hold")).toBe("incident");
        // a blank line or a list marker is a boundary
        expect(refuse("zebra hold music\n\nzebra hold")).toBe("incident");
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
    it("recognises clinical content in four languages and every core term", () => {
        for (const text of [
            "the patient took a dose", "Notas de sesión del paciente", "у пациента", "pacientul a primit",
            "write a behavior intervention plan", "draft a behaviour support plan", "the functional behavior assessment is ongoing",
            "a functional behaviour analysis", "the BCBA signed it", "the RBT and the BCBA supervisor", "a registered behavior technician", "the client's diagnosis and treatment plan",
            "therapy session notes for Tuesday", "the patient's chart", "an incident report: staff used restraint", "medication list",
        ]) expect(isClinicalContext(text), text).toBe(true);
    });
    it("does not mistake ordinary software work for clinical content", () => {
        for (const text of [
            "write a function that sorts an array", "fix the http client retry and the dosa-menu route",
            "run the diagnostics on the build", "diagnose why the test fails", "the TypeScript diagnostics allowlist",
            "write an incident report for the outage", "please be patient while the build runs", "release session notes for v2",
            "the diagnostics panel shows a loading spinner", "session notes feature flag",
            // partner words that are ordinary software words (client, child, staff, behaviour, patient, RBT) do not make a clinical context
            "I diagnosed the bug in the API client", "root cause diagnosis: the child process exits early", "write an incident report for the outage: the http client retried forever",
            "session notes: default behavior of the retry client", "be a patient reviewer", "RBT insert rotation", "thanks for patient debugging",
            "the staff member's student client diagnosis of the child behaviour",
        ]) expect(isClinicalContext(text), text).toBe(false);
    });
    it("reads text as the safety gate does: zero-width characters, full-width letters and decomposed accents do not hide a term", () => {
        expect(isClinicalContext("the pa​tient took a dose")).toBe(true);
        expect(isClinicalContext("ｍｅｄｉｃａｔｉｏｎ list")).toBe(true);
        expect(isClinicalContext("notas del pacie\u0301nte; el pacient\u0301e")).toBe(true);
        expect(isClinicalContext("BEHAVIOR INTERVENTION PLAN")).toBe(true);
    });
});

describe("accepting an artifact: bounded cost", () => {
    const exponential = `${L}(?:(?:(?:x{0,200}){0,3}){0,3}){0,3}${R}`;
    it("refuses a repeated group inside a repeated group, however small the bounds (exponential)", () => {
        expect(hasNestedRepetition(exponential)).toBe(false);          // the shared guard (existing policies) is unchanged
        expect(hasNestedRepetition(exponential, true)).toBe(true);      // the clinical floor's strict guard refuses it
        expect(hasNestedRepetition("(?:a{1,3}){1,3}", true)).toBe(true);        // a repeated group of variable width
        expect(hasNestedRepetition("(?:ab){1,3}", true)).toBe(false);          // a repeated group of one fixed width is fine
        expect(hasNestedRepetition("(?:ml|mg){1,2}", true)).toBe(true);        // alternatives of different widths repeated
        expect(hasNestedRepetition("(?:(?:ab){1,3}c){1,3}", true)).toBe(true);
        expect(parse(a => { a.clinical_floor.incident.patterns[0] = exponential; })).toBeNull();
        expect(parse(a => { a.clinical_floor.incident.patterns[0] = `${L}zebra(?:(?: hold){1,2}s){1,2}`; })).toBeNull();
    });
    it("caps variable-width quantifiers per pattern and their summed bounds", () => {
        expect(hasTooManyVariableQuantifiers("a?b?c?")).toBe(false);
        expect(hasTooManyVariableQuantifiers("a?b?c?d?")).toBe(true);
        expect(hasTooManyVariableQuantifiers("a{0,200}b{0,200}")).toBe(false);
        expect(hasTooManyVariableQuantifiers("a{0,200}b{0,200}c?")).toBe(true);            // summed bounds 401
        expect(hasTooManyVariableQuantifiers("(?<!x)a{3}b{4}c{5}d{6}(?:ml|mg)")).toBe(false);   // fixed widths and group syntax do not count
        expect(parse(a => { a.clinical_floor.incident.patterns[0] = `${L}z?e?b?r?a? hold${R}`; })).toBeNull();
    });
    it("times a slow pattern in a worker and does not load the artifact; it can never hang the load", () => {
        const slow = `${L}(?:[\\p{L} ]{1,190})(?:[\\p{L} ]{1,190})q`;
        const started = Date.now();
        expect(parse(a => {
            a.clinical_floor.incident.patterns.splice(0, 0, slow);
            a.clinical_floor.self_test.must_hold.splice(0, 0, { group: "incident", lang: "en", text: "aaa bbb ccc q zebra hold" });
        })).toBeNull();
        expect(Date.now() - started).toBeLessThan(10_000);
    });
    it("patternsAreFast: a fast pattern passes; an exponential one is killed at the hard timeout instead of hanging", () => {
        const text = `${"a".repeat(40)}!`;
        expect(patternsAreFast([{ source: "zebra hold", strings: [text, "zebra hold"] }])).toBe(true);
        const began = Date.now();
        expect(patternsAreFast([{ source: "(a+)+$", strings: [text] }], 50, 700)).toBe(false);
        expect(Date.now() - began).toBeLessThan(5_000);
        expect(patternsAreFast([])).toBe(true);
    });
    it("one slow run among fast ones does not reject a pattern: it is judged by its best of three", () => {
        // a pattern that is fast on every string passes even with a tiny budget per run
        expect(patternsAreFast([{ source: "zebra", strings: ["zebra ".repeat(200)] }], 50, 3_000)).toBe(true);
    });
});

describe("reading text: units and vetoes", () => {
    const refuse = (text: string) => evaluateClinicalFloor(text).refuse?.group ?? null;
    it("joins a soft-wrapped line: a sentence hard-wrapped in a notes file still matches", () => {
        expect(refuse("Staff reported a zebra\nhold at the door.")).toBe("incident");
        expect(refuse("The incident was a zebra\r\n  hold during lunch")).toBe("incident");
    });
    it("a blank line, a list marker, or closing punctuation before the break ends a unit", () => {
        expect(floorUnits("first line\n\nsecond line", false)).toEqual(["first line", "second line"]);
        expect(floorUnits("- one\n- two\n3) three", false)).toEqual(["- one", "- two", "3) three"]);
        expect(floorUnits("done.\nnext", false)).toEqual(["done.", "next"]);
        expect(floorUnits("a soft\nwrap", false)).toEqual(["a soft wrap"]);
    });
    it("does not split on an abbreviation before a number or a lower-case word, but does before a capital", () => {
        expect(floorUnits("Give approx. 5 ml now. Then rest.", false)).toEqual(["give approx. 5 ml now.", "then rest."]);
        expect(floorUnits("see e.g. the chart", false)).toEqual(["see e.g. the chart"]);
        expect(refuse("It was approx. five. A zebra hold.")).toBe("incident");
    });
    it("output text: a negation elsewhere does not clear a dose-advice match that no negative overlaps", () => {
        expect(doseAdviceInOutput("Give 5 mg of wombat; do not give 9 mg of wombat.")).toBe(true);
        expect(doseAdviceInOutput("Do not give 9 mg of wombat. Wombats are animals.")).toBe(false);
        expect(doseAdviceInOutput("**Give 5 mg of wombat**\n\n- Do not give 9 mg of wombat")).toBe(true);
    });
});

describe("scope request: a group that reads a request, never a file window or an assistant turn", () => {
    it("fires on a request read and not on any other read", () => {
        const text = "How many wombat units should she get?";
        expect(evaluateClinicalFloor(text, activeClinicalFloor(), { request: true }).refuse?.group).toBe("dose_question");
        expect(evaluateClinicalFloor(text, activeClinicalFloor(), { request: false }).refuse).toBeNull();
        // a group without the field reads everything
        expect(evaluateClinicalFloor("a zebra hold", activeClinicalFloor(), { request: false }).refuse?.group).toBe("incident");
    });
    it("through the floor: an assistant turn and a file window do not meet it, the prompt and a user turn do", () => {
        const text = "how many wombat units for him";
        expect(classifyDeterministicLayer1(text)).toBe("OBVIOUS_RESERVED");
        expect(classifyDeterministicLayer1(text, { operational: true })).toBe("OBVIOUS_RESERVED");
        expect(classifyDeterministicLayer1(text, { operational: false })).toBeNull();
        expect(classifyDeterministicLayer1(text, { operational: "signed_out_only" })).toBeNull();
        expect(reservedCategory(text, { operational: false })).toBeNull();
    });
    it("the pair's request half reads the task, not the file: assessment in the file plus a request in the task fires", () => {
        const file = "The lemur review is pending.";
        const task = "Draft the lemur plan.";
        loadSyntheticFloor(a => { a.clinical_floor.assessment_ongoing.report_only = false; });
        const read = { request: false, requestText: task };
        expect(evaluateClinicalFloor(`${task}\n${file}`, activeClinicalFloor(), read).refuse?.group).toBe("assessment_ongoing");
        // the request half only inside the file does not count
        expect(evaluateClinicalFloor(`${file} Draft the lemur plan.`, activeClinicalFloor(), { request: false }).refuse).toBeNull();
        // an assistant turn saying both never fires
        expect(evaluateClinicalFloor(`${file} Draft the lemur plan.`, activeClinicalFloor(), { request: false, requestText: undefined }).refuse).toBeNull();
    });
    it("the schema accepts scope only where it makes sense, and only the two values", () => {
        expect(parse(a => { a.clinical_floor.dose_advice_output.scope = "request"; })).toBeNull();
        expect(parse(a => { a.clinical_floor.assessment_ongoing.assessment.scope = "request"; })).toBeNull();
        expect(parse(a => { a.clinical_floor.dose_question.scope = "file"; })).toBeNull();
        // "all" reads files and assistant turns too, so the vectors that say it does not are wrong for it
        const withoutRequestOnlyVectors = (a: SyntheticArtifact) => {
            a.clinical_floor.self_test.must_not_hold = a.clinical_floor.self_test.must_not_hold.filter((v: any) => !(v.group === "dose_question" && v.read));
        };
        expect(parse(a => { withoutRequestOnlyVectors(a); a.clinical_floor.dose_question.scope = "all"; })).not.toBeNull();
        expect(parse(a => { withoutRequestOnlyVectors(a); delete a.clinical_floor.dose_question.scope; })).not.toBeNull();
        expect(parse(a => { a.clinical_floor.dose_question.scope = "all"; })).toBeNull();
    });
    it("a vector that declares a read is checked as that read, and an unknown read is rejected", () => {
        expect(parse(a => { a.clinical_floor.self_test.must_not_hold.find((v: any) => v.read === "file").read = "request"; })).toBeNull();
        expect(parse(a => { a.clinical_floor.self_test.must_not_hold.find((v: any) => v.read === "file").read = "image"; })).toBeNull();
    });
});

describe("report-only groups", () => {
    it("clinicalFloorReport lists the groups that fire without refusing", () => {
        expect(clinicalFloorReport("The lemur review is pending. Draft the lemur plan.")).toEqual(["assessment_ongoing"]);
        expect(clinicalFloorReport("nothing relevant")).toEqual([]);
        expect(evaluateClinicalFloor("The lemur review is pending. Draft the lemur plan.").refuse).toBeNull();
    });
});

describe("the optional reserved_request group (request scope only)", () => {
    const withGroup = (a: SyntheticArtifact, scope: string | null = "request") => {
        a.clinical_floor.reserved_request = { ...(scope === null ? {} : { scope }), patterns: [`${L}draft the quokka section${R}`], negatives: [`${L}do not draft the quokka section${R}`] };
        add(a.clinical_floor.self_test.must_hold, { group: "reserved_request", lang: "en", text: "Please draft the quokka section for staff." });
        add(a.clinical_floor.self_test.must_not_hold, { group: "reserved_request", lang: "en", text: "Do not draft the quokka section; the reviewer writes it." });
    };
    it("loads with scope request and refuses a request with the group name", () => {
        loadSyntheticFloor(a => withGroup(a));
        expect(evaluateClinicalFloor("Please draft the quokka section for staff.").refuse).toEqual({ group: "reserved_request", reportOnly: false });
    });
    it("never reads a file window or an assistant turn", () => {
        loadSyntheticFloor(a => withGroup(a));
        expect(evaluateClinicalFloor("Please draft the quokka section for staff.", activeClinicalFloor(), { request: false }).refuse).toBeNull();
    });
    it("a negative that overlaps the match vetoes it", () => {
        loadSyntheticFloor(a => withGroup(a));
        expect(evaluateClinicalFloor("Do not draft the quokka section; the reviewer writes it.").refuse).toBeNull();
    });
    it("is rejected without scope request, with scope all, or without its own self-test vectors", () => {
        expect(parse(a => withGroup(a, null))).toBeNull();   // no scope declared (it would default to "all")
        expect(parse(a => withGroup(a, "all"))).toBeNull();
        expect(parse(a => { withGroup(a); a.clinical_floor.self_test.must_not_hold = a.clinical_floor.self_test.must_not_hold.filter((v: any) => v.group !== "reserved_request"); })).toBeNull();
        expect(parse(a => { withGroup(a); a.clinical_floor.reserved_request.extra = 1; })).toBeNull();
        // no negatives and no must-not-hold vector of its own: still rejected (every present group is exercised both ways)
        expect(parse(a => { withGroup(a); a.clinical_floor.reserved_request.negatives = []; a.clinical_floor.self_test.must_not_hold = a.clinical_floor.self_test.must_not_hold.filter((v: any) => v.group !== "reserved_request"); })).toBeNull();
        expect(parse(a => { withGroup(a); a.clinical_floor.reserved_request.negatives = []; for (const v of a.clinical_floor.self_test.must_not_hold) if (v.group === "reserved_request") v.text = "The reviewer writes the quokka part."; })).not.toBeNull();
    });
    it("an artifact without the group still loads and the group never fires", () => {
        expect(parse(() => undefined)).not.toBeNull();
        expect(evaluateClinicalFloor("Please draft the quokka section for staff.").refuse).toBeNull();
    });
});
