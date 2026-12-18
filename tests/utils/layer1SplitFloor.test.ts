import { describe, expect, it } from "vitest";
import { classifyDeterministicLayer1, classifySplitLayer1, reservedCategory, splitReservedCategory, type FloorSplit } from "../../src/utils/layer1.js";
import { joinContextFiles, type ContextFile } from "../../src/utils/contextFiles.js";

const source = (content: string, path = "src/a.ts"): ContextFile => ({ path, kind: "source", content });
function packet(task: string, ...files: ContextFile[]) { return joinContextFiles(task, files); }
const floor = (task: string, ...files: ContextFile[]) => { const { text, split } = packet(task, ...files); return { text, split, hit: classifySplitLayer1(split, text), category: splitReservedCategory(split, text) }; };

describe("the operational rules read the task, not the supplied code", () => {

    it("does not let a file label stand in for the task", () => {
        // A path is data about the file; its words are not a request.
        expect(floor("Summarize this file.", source("export const x = 1;\n", "src/auth/session-token-handler.ts")).hit).toBeNull();
    });
});

describe("the clinical rules read every file", () => {

    it("does not pair words from two different files", () => {
        expect(floor("Summarize these files.", source("// diagnose the thing\n", "a.ts"), source("// approve the change\n", "b.ts")).hit).toBeNull();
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
});
