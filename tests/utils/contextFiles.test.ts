import { describe, expect, it } from "vitest";
import {
    contextFilesProblem, inferenceText, joinContextFiles,
    MAX_CONTEXT_FILES, MAX_CONTEXT_FILE_BYTES, MAX_CONTEXT_JOINED_BYTES, MAX_CONTEXT_PATH_BYTES,
    type ContextFile,
} from "../../src/utils/contextFiles.js";

const file = (over: Partial<ContextFile> = {}): ContextFile => ({ path: "src/a.ts", kind: "source", content: "export const a = 1;\n", ...over });
const problem = (over: Record<string, unknown>) => contextFilesProblem({ prompt: "Do the task.", context_files: [file()], ...over });

describe("the joined prompt is one byte-exact template", () => {
    it("is the task, then each file under its label, with exactly the last separator removed", () => {
        const { text } = joinContextFiles("Do X.", [file({ path: "src/a.ts", content: "AAA" }), file({ path: "tests/a.test.ts", kind: "test", content: "BBB\n" })]);
        // One literal string, not two outputs of the join function.
        expect(text).toBe("Task:\nDo X.\n\nSource src/a.ts:\nAAA\n\nSupplied test tests/a.test.ts:\nBBB\n");
    });

    it("keeps the task and every file byte for byte, including trailing newlines and empty content", () => {
        const { text } = joinContextFiles("  spaced task\n", [file({ content: "" }), file({ path: "b.ts", content: "x\n\n" })]);
        expect(text).toBe("Task:\n  spaced task\n\n\nSource src/a.ts:\n\n\nSource b.ts:\nx\n\n");
    });

    it("records where each file sits, so everything else is the task", () => {
        const { text, split } = joinContextFiles("Do X.", [file({ path: "a.ts", content: "AAA" }), file({ path: "b.ts", content: "BBB" })]);
        expect(split.text).toBe(text);
        const [first, second] = split.files;
        expect(text.slice(first.labelStart, first.contentEnd)).toBe("Source a.ts:\nAAA");
        expect(text.slice(first.contentStart, first.contentEnd)).toBe("AAA");
        expect(text.slice(second.labelStart, second.contentEnd)).toBe("Source b.ts:\nBBB");
        expect(text.slice(0, first.labelStart)).toBe("Task:\nDo X.\n\n");
    });

    it("is the prompt unchanged when no files are supplied", () => {
        expect(inferenceText({ prompt: "plain" })).toBe("plain");
        expect(inferenceText({ prompt: "plain", context_files: [] })).toBe("plain");
        expect(inferenceText({ prompt: "Do X.", context_files: [file({ content: "AAA" })] })).toBe("Task:\nDo X.\n\nSource src/a.ts:\nAAA");
    });
});

describe("the limits hold at each boundary and fail one past it", () => {
    it("accepts no files, and a well-formed list", () => {
        expect(problem({ context_files: undefined })).toBeNull();
        expect(problem({})).toBeNull();
    });

    it("refuses an empty list (send none instead) and anything that is not a list", () => {
        expect(problem({ context_files: [] })).toMatch(/non-empty array/);
        for (const bad of ["x", {}, null, 7]) expect(problem({ context_files: bad })).toMatch(/non-empty array/);
    });

    it(`allows ${MAX_CONTEXT_FILES} files and refuses one more`, () => {
        const many = (n: number) => Array.from({ length: n }, (_, i) => file({ path: `f${i}.ts` }));
        expect(problem({ context_files: many(MAX_CONTEXT_FILES) })).toBeNull();
        expect(problem({ context_files: many(MAX_CONTEXT_FILES + 1) })).toMatch(/at most 8/);
    });

    it(`allows a ${MAX_CONTEXT_PATH_BYTES}-character path and refuses one more`, () => {
        expect(problem({ context_files: [file({ path: "a".repeat(MAX_CONTEXT_PATH_BYTES) })] })).toBeNull();
        expect(problem({ context_files: [file({ path: "a".repeat(MAX_CONTEXT_PATH_BYTES + 1) })] })).toMatch(/path/);
        expect(problem({ context_files: [file({ path: "" })] })).toMatch(/path/);
    });

    it.each([
        ["a leading slash", "/etc/a.ts"], ["a parent segment", "src/../a.ts"], ["a bare parent segment", ".."],
        ["a space", "src/my file.ts"], ["a backslash", "src\\a.ts"], ["a colon", "c:/a.ts"], ["a non-ASCII letter", "src/é.ts"],
        ["a newline", "src/a.ts\nSource b.ts"], ["a quote", "src/a'.ts"],
    ])("refuses a path with %s", (_name, path) => {
        expect(problem({ context_files: [file({ path })] })).toMatch(/path/);
    });

    it.each(["src/a.ts", "tests/[id]/page.test.ts", "a-b_c.d/e.f", "..a/b..c", ".hidden", "./a.ts"])("allows the path %s", path => {
        expect(problem({ context_files: [file({ path })] })).toBeNull();
    });

    it("counts a file's size in UTF-8 bytes", () => {
        expect(problem({ context_files: [file({ content: "a".repeat(MAX_CONTEXT_FILE_BYTES) })] })).toBeNull();
        expect(problem({ context_files: [file({ content: "a".repeat(MAX_CONTEXT_FILE_BYTES + 1) })] })).toMatch(/over 65536 bytes/);
        // 32,768 two-byte characters are exactly the limit; one more character is two bytes over.
        expect(problem({ context_files: [file({ content: "é".repeat(MAX_CONTEXT_FILE_BYTES / 2) })] })).toBeNull();
        expect(problem({ context_files: [file({ content: "é".repeat(MAX_CONTEXT_FILE_BYTES / 2 + 1) })] })).toMatch(/over 65536 bytes/);
    });

    it("counts the joined prompt in UTF-8 bytes: the task, the labels and every file", () => {
        const three = (extra: number) => [file({ path: "a.ts", content: "a".repeat(MAX_CONTEXT_FILE_BYTES) }),
            file({ path: "b.ts", content: "b".repeat(MAX_CONTEXT_FILE_BYTES - 1 - extra) }), file({ path: "c.ts", content: "" })];
        const fixed = joinContextFiles("t", three(0));
        const over = Buffer.byteLength(fixed.text) - MAX_CONTEXT_JOINED_BYTES;
        expect(over).toBeGreaterThan(0);
        // Shrink the second file until the joined text is exactly at the limit, then one byte over.
        const exact = three(over).map(f => f);
        expect(Buffer.byteLength(joinContextFiles("t", exact).text)).toBe(MAX_CONTEXT_JOINED_BYTES);
        expect(contextFilesProblem({ prompt: "t", context_files: exact })).toBeNull();
        expect(contextFilesProblem({ prompt: "tt", context_files: exact })).toMatch(/over 131072 bytes/);
    });

    it("refuses a kind other than source or test, a non-string content, an unknown key and a non-object", () => {
        expect(problem({ context_files: [file({ kind: "doc" as never })] })).toMatch(/kind/);
        expect(problem({ context_files: [file({ content: 5 as never })] })).toMatch(/content must be a string/);
        expect(problem({ context_files: [{ ...file(), extra: 1 }] })).toMatch(/only path, kind and content/);
        expect(problem({ context_files: [{ path: "a.ts", kind: "source" }] })).toMatch(/content must be a string/);
        expect(problem({ context_files: ["a.ts"] })).toMatch(/must be an object/);
        expect(problem({ context_files: [[]] })).toMatch(/must be an object/);
    });

    it("refuses files together with messages or images, and allows empty lists of either", () => {
        expect(problem({ messages: [{ role: "user", content: "hi" }] })).toMatch(/cannot be combined with messages or images/);
        expect(problem({ images: ["aGk="] })).toMatch(/cannot be combined with messages or images/);
        expect(problem({ messages: [], images: [] })).toBeNull();
    });
});
