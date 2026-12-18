/**
 * Supplied files for prism_infer.
 *
 * A caller that wants a model to work on code sends the task in `prompt` and the
 * code in `context_files`. Prism joins them ONCE, at the entry of an inference,
 * with the template below, so every later stage (the safety screens, the cloud
 * and local generation inputs, the context and token gates, the answer check)
 * sees exactly the text a caller would have built by hand. The only difference is
 * for the deterministic Layer 1 rules: they read the task and the files apart, so
 * that ordinary code which merely mentions tokens, sessions or deployments is not
 * refused as if it were a request to write that code (see layer1.ts).
 *
 * The split is derived here from the caller's `prompt` and `context_files` and
 * from nothing else. It is never accepted as an argument.
 */
import type { FloorSplit } from "./layer1.js";

export type ContextFileKind = "source" | "test";
export interface ContextFile { path: string; kind: ContextFileKind; content: string }

/** At most this many files in one call. */
export const MAX_CONTEXT_FILES = 8;
/** UTF-8 bytes. */
export const MAX_CONTEXT_FILE_BYTES = 64 * 1024;
/** UTF-8 bytes of the joined prompt: the task, the labels and every file. */
export const MAX_CONTEXT_JOINED_BYTES = 128 * 1024;
export const MAX_CONTEXT_PATH_BYTES = 200;

/** Letters, digits and . _ / [ ] - only: no spaces, no leading slash, no ".." segment. */
const CONTEXT_PATH = /^[A-Za-z0-9._/[\]-]+$/;

/** The label line of one file, as the joined text carries it. */
export function contextFileLabel(file: Pick<ContextFile, "path" | "kind">): string {
    return `${file.kind === "test" ? "Supplied test" : "Source"} ${file.path}:\n`;
}

/**
 * The joined prompt. Byte-exact template:
 *
 *   Task:\n<prompt>\n\n
 *   then, per file, in order:
 *   Source <path>:\n<content>\n\n      (kind "source")
 *   Supplied test <path>:\n<content>\n\n   (kind "test")
 *
 * with exactly the final "\n\n" removed.
 */
export function joinContextFiles(prompt: string, files: readonly ContextFile[]): { text: string; split: FloorSplit } {
    let text = `Task:\n${prompt}\n\n`;
    const spans: Array<{ labelStart: number; contentStart: number; contentEnd: number }> = [];
    for (const file of files) {
        const labelStart = text.length;
        text += contextFileLabel(file);
        const contentStart = text.length;
        text += file.content;
        spans.push({ labelStart, contentStart, contentEnd: text.length });
        text += "\n\n";
    }
    text = text.slice(0, -2);
    return { text, split: { text, files: spans } };
}

function bytes(text: string): number {
    return Buffer.byteLength(text, "utf8");
}

/** Why a request's supplied files fail the contract, or null when they pass (or
 *  none were sent). Takes the whole argument object because the rule spans
 *  fields: the files, the prompt they are joined to, and the fields they may not
 *  travel with. */
export function contextFilesProblem(args: Record<string, unknown>): string | null {
    const files = args.context_files;
    if (files === undefined) return null;
    if (!Array.isArray(files) || files.length === 0) return "must be a non-empty array of {path, kind, content} (send none instead of an empty list)";
    if (files.length > MAX_CONTEXT_FILES) return `has ${files.length} files; at most ${MAX_CONTEXT_FILES}`;
    if ((Array.isArray(args.messages) && args.messages.length > 0) || (Array.isArray(args.images) && args.images.length > 0)) {
        return "cannot be combined with messages or images";
    }
    for (const [i, entry] of (files as unknown[]).entries()) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return `file ${i} must be an object {path, kind, content}`;
        const file = entry as Record<string, unknown>;
        if (Object.keys(file).some(key => key !== "path" && key !== "kind" && key !== "content")) return `file ${i} may carry only path, kind and content`;
        const { path, kind, content } = file;
        if (typeof path !== "string" || path.length < 1 || path.length > MAX_CONTEXT_PATH_BYTES || !CONTEXT_PATH.test(path)
            || path.startsWith("/") || path.split("/").includes("..")) {
            return `file ${i} path must be 1-${MAX_CONTEXT_PATH_BYTES} characters of letters, digits and . _ / [ ] -, relative, with no ".." segment`;
        }
        if (kind !== "source" && kind !== "test") return `file ${i} kind must be 'source' or 'test'`;
        if (typeof content !== "string") return `file ${i} content must be a string`;
        if (bytes(content) > MAX_CONTEXT_FILE_BYTES) return `file ${i} content is over ${MAX_CONTEXT_FILE_BYTES} bytes`;
    }
    if (typeof args.prompt === "string" && bytes(joinContextFiles(args.prompt, files as ContextFile[]).text) > MAX_CONTEXT_JOINED_BYTES) {
        return `with the task is over ${MAX_CONTEXT_JOINED_BYTES} bytes`;
    }
    return null;
}

/** The prompt generation sees: the joined text when files were supplied, else the prompt. */
export function inferenceText(args: { prompt: string; context_files?: readonly ContextFile[] }): string {
    return args.context_files?.length ? joinContextFiles(args.prompt, args.context_files).text : args.prompt;
}
