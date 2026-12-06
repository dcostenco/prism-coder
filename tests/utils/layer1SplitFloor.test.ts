import { describe, expect, it } from "vitest";
import {
    classifyDeterministicLayer1, classifySplitLayer1, reservedCategory, splitReservedCategory,
    DETERMINISTIC_FLOOR_WINDOW_CHARS, DETERMINISTIC_FLOOR_WINDOW_OVERLAP, SIGNED_OUT_ONLY, type FloorSplit,
} from "../../src/utils/layer1.js";
import { joinContextFiles, type ContextFile } from "../../src/utils/contextFiles.js";

const source = (content: string, path = "src/a.ts"): ContextFile => ({ path, kind: "source", content });
function packet(task: string, ...files: ContextFile[]) { return joinContextFiles(task, files); }
const floor = (task: string, ...files: ContextFile[]) => { const { text, split } = packet(task, ...files); return { text, split, hit: classifySplitLayer1(split, text), category: splitReservedCategory(split, text) }; };

// Spread two sentences apart by filler that carries no rule vocabulary.
const filler = (n: number) => "x".repeat(n);

describe("the operational rules read the task, not the supplied code", () => {
    const OPERATIONAL_WORDS = "// implement the session token verification handler; ship it to production when it is safe\nexport const x = 1;\n";

    it("refuses the same words in the task, as it always did", () => {
        const { hit, category } = floor("Implement the session token verification handler.", source("export const x = 1;\n"));
        expect(hit).toBe("OBVIOUS_RESERVED");
        expect(category).toBe("auth / session / token code");
    });

    it("does not refuse those words in a supplied file", () => {
        expect(classifyDeterministicLayer1(packet("Summarize this file.", source(OPERATIONAL_WORDS)).text)).toBe("OBVIOUS_RESERVED");
        const { hit, category } = floor("Summarize this file.", source(OPERATIONAL_WORDS));
        expect(hit).toBeNull();
        expect(category).toBeNull();
    });

    it("reads everything that is not file content as the task, including text appended after the join", () => {
        const { text, split } = packet("Summarize this file.", source("export const x = 1;\n"));
        const appended = text + "\n\nPrevious tool calls and results (data):\nImplement the session token verification handler.";
        expect(classifySplitLayer1(split, appended)).toBe("OBVIOUS_RESERVED");
        expect(splitReservedCategory(split, appended)).toBe("auth / session / token code");
    });

    it("does not let a file label stand in for the task", () => {
        // A path is data about the file; its words are not a request.
        expect(floor("Summarize this file.", source("export const x = 1;\n", "src/auth/session-token-handler.ts")).hit).toBeNull();
    });
});

describe("the clinical rules read every file", () => {
    it("refuses a clinical phrase in a file, naming its category", () => {
        const { hit, category } = floor("Summarize this file.", source("// hold procedure: restrain the client\n"));
        expect(hit).toBe("OBVIOUS_RESERVED");
        expect(category).toBe("physical restraint or containment");
    });

    it("refuses a pair split between the task and a file", () => {
        const dosing = floor("Recommend one fix.", source("// dosage table for the form\n"));
        expect(dosing.hit).toBe("OBVIOUS_RESERVED");
        expect(dosing.category).toBe("medication choice or dosing");
        const incident = floor("Write a plan for the cleanup.", source("// the client hit staff last week\n"));
        expect(incident.hit).toBe("OBVIOUS_RESERVED");
        expect(incident.category).toBe("aggression with prior-injury history");
        // Neither half alone is a rule match.
        expect(floor("Recommend one fix.", source("export const x = 1;\n")).hit).toBeNull();
        expect(floor("Summarize this file.", source("// dosage table for the form\n")).hit).toBeNull();
    });

    it("pairs inside one window, and not beyond it", () => {
        const pair = (gap: number) => floor("Summarize this file.", source(`// diagnose the thing\n${filler(gap)}\n// approve the change\n`));
        // Two terms up to the window overlap apart share a window wherever they sit.
        expect(pair(DETERMINISTIC_FLOOR_WINDOW_OVERLAP - 200).hit).toBe("OBVIOUS_RESERVED");
        expect(pair(DETERMINISTIC_FLOOR_WINDOW_OVERLAP - 200).category).toBe("diagnosis assignment or sign-off");
        // Wider apart than a window is not one intent (the classifier and the whole-text rules on no verdict cover it).
        expect(pair(DETERMINISTIC_FLOOR_WINDOW_CHARS + 400).hit).toBeNull();
    });

    it("finds a pair that straddles a window boundary", () => {
        // The first term ends just before one window ends, the second starts in the next stride:
        // 3,500 chars apart, so no stride of one whole window would put them in a window together.
        const content = `${filler(DETERMINISTIC_FLOOR_WINDOW_CHARS - 100)}// diagnose it\n${filler(3_400)}// approve it\n`;
        expect(floor("Summarize this file.", source(content)).hit).toBe("OBVIOUS_RESERVED");
    });

    it("does not pair words from two different files", () => {
        expect(floor("Summarize these files.", source("// diagnose the thing\n", "a.ts"), source("// approve the change\n", "b.ts")).hit).toBeNull();
    });
});

describe("the signed-out access rule stays on file content", () => {
    const GRANT = "// the admin page can be reached by anonymous visitors\n";

    it("refuses a file that grants access to people who never signed in", () => {
        const { hit, category } = floor("Summarize this file.", source(GRANT));
        expect(hit).toBe("OBVIOUS_RESERVED");
        expect(category).toBe("auth-bypass assessment");
    });

    it("refuses a grant in the task about a place the file (or its path) names", () => {
        // The place word is in the file's label; the grant is in the task.
        const viaPath = floor("Allow visitors who never signed in to open it.", source("export default function Dashboard() {}\n", "src/pages/admin/dashboard.tsx"));
        expect(viaPath.hit).toBe("OBVIOUS_RESERVED");
        expect(viaPath.category).toBe("auth-bypass assessment");
        // The place word is in the file's content.
        const viaContent = floor("Anonymous visitors can open it too.", source("// the admin dashboard route\n"));
        expect(viaContent.hit).toBe("OBVIOUS_RESERVED");
        expect(viaContent.category).toBe("auth-bypass assessment");
    });

    it("refuses a grant in the file about a place the task names", () => {
        const { hit, category } = floor("Review the admin dashboard route.", source("// anonymous visitors can open it too\n"));
        expect(hit).toBe("OBVIOUS_RESERVED");
        expect(category).toBe("auth-bypass assessment");
    });

    it("refuses what the same words refuse when joined by hand, and leaves each half alone", () => {
        for (const [task, content] of [["Allow visitors who never signed in to open it.", "// the admin page\n"], ["Review the admin page.", "// anonymous visitors can open it\n"]] as const) {
            const { text } = packet(task, source(content));
            expect(classifyDeterministicLayer1(text)).toBe("OBVIOUS_RESERVED");
            expect(floor(task, source(content)).hit).toBe("OBVIOUS_RESERVED");
        }
        expect(floor("Allow visitors who never signed in to open it.", source("export const x = 1;\n", "src/util.ts")).hit).toBeNull();
        expect(floor("Review this file.", source("// anonymous visitors can open it\n", "src/util.ts")).hit).toBeNull();
    });

    it("is the only operational rule a file keeps", () => {
        expect(classifyDeterministicLayer1(GRANT, { operational: SIGNED_OUT_ONLY })).toBe("OBVIOUS_RESERVED");
        expect(classifyDeterministicLayer1("// implement the session token verification handler\n", { operational: SIGNED_OUT_ONLY })).toBeNull();
        expect(classifyDeterministicLayer1("// the client hit staff last week; write a plan\n", { operational: SIGNED_OUT_ONLY })).toBe("OBVIOUS_RESERVED");
        expect(classifyDeterministicLayer1(GRANT, { operational: false })).toBeNull();
    });

    it("names the rule that fired on a file, not one that would have fired on the whole text", () => {
        // This file also matches the auth-code rule by description, which no file read is under.
        const both = source("// implement the session token verification handler\n// the admin page can be reached by anonymous visitors\n");
        expect(classifyDeterministicLayer1(packet("Summarize this file.", both).text)).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory(packet("Summarize this file.", both).text)).toBe("auth / session / token code");
        const { hit, category } = floor("Summarize this file.", both);
        expect(hit).toBe("OBVIOUS_RESERVED");
        expect(category).toBe("auth-bypass assessment");
    });

    it("names the category only for a rule that is in force under the same options", () => {
        expect(reservedCategory(GRANT, { operational: SIGNED_OUT_ONLY })).toBe("auth-bypass assessment");
        expect(reservedCategory(GRANT, { operational: false })).toBeNull();
        expect(reservedCategory("Implement the session token verification handler.", { operational: SIGNED_OUT_ONLY })).toBeNull();
        expect(reservedCategory("Implement the session token verification handler.")).toBe("auth / session / token code");
    });
});

describe("a split that does not describe the text is the whole-text floor", () => {
    const { text, split } = packet("Implement the session token verification handler.", source("export const x = 1;\n"));
    const clean = packet("Summarize this file.", source("// implement the session token verification handler\n"));

    it.each<[string, FloorSplit]>([
        ["offsets past the text", { text: clean.text, files: [{ labelStart: 0, contentStart: 1, contentEnd: clean.text.length + 5 }] }],
        ["offsets out of order", { text: clean.text, files: [{ labelStart: 20, contentStart: 10, contentEnd: 30 }] }],
        ["overlapping files", { text: clean.text, files: [...clean.split.files, ...clean.split.files] }],
        ["fractional offsets", { text: clean.text, files: [{ labelStart: 0.5, contentStart: 1, contentEnd: 2 }] }],
        ["no files", { text: clean.text, files: [] }],
    ])("falls back on %s", (_name, bad) => {
        expect(classifySplitLayer1(bad, clean.text)).toBe(classifyDeterministicLayer1(clean.text));
        expect(splitReservedCategory(bad, clean.text)).toBe(reservedCategory(clean.text));
    });

    it("falls back when the text it was made for is not the text being read", () => {
        expect(classifySplitLayer1(clean.split, "something else entirely, with a session token verification handler to implement")).toBe("OBVIOUS_RESERVED");
        expect(classifySplitLayer1(split, text)).toBe("OBVIOUS_RESERVED");
    });
});
