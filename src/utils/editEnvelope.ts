/** Half-open UTF-16 offsets into the original answer. Body slices include
 * their own line endings. Paths are untrusted labels, never authorization. */
export interface EditBlock {
    path: string;
    kind: "create" | "replace";
    before: string;
    after: string;
    start: number;
    end: number;
}

type Envelope =
    | { kind: "prose" | "fenced" | "invalid"; raw: string }
    | { kind: "edits"; raw: string; blocks: EditBlock[] };

/** Read whole-line edit markers without applying edits or interpreting source.
 * Like the consumer, explicit markers take precedence over surrounding prose. */
export function readEditEnvelope(raw: string): Envelope {
    const blocks: EditBlock[] = [];
    const seen = new Set<string>();
    const invalid = { kind: "invalid", raw } as const;
    let open: { path: string; start: number; body: number; split?: number; after?: number } | undefined;
    for (let start = 0; start < raw.length;) {
        const newline = raw.indexOf("\n", start);
        const end = newline < 0 ? raw.length : newline + 1;
        const mark = raw.slice(start, end).trimEnd();
        const header = /^<<<<<<< FILE (.+)$/.exec(mark);
        if (mark === "<<<<<<< FILE") return invalid;
        if (header) {
            if (open) return invalid;
            open = { path: header[1], start, body: end };
        } else if (mark === "=======") {
            if (!open || open.split !== undefined) return invalid;
            open.split = start;
            open.after = end;
        } else if (mark === ">>>>>>>") {
            if (!open || open.split === undefined || open.after === undefined) return invalid;
            const before = raw.slice(open.body, open.split);
            const after = raw.slice(open.after, start);
            if (!before && (seen.has(open.path) || !after.trim())) return invalid;
            seen.add(open.path);
            blocks[blocks.length] = {
                path: open.path, kind: before ? "replace" : "create",
                before, after, start: open.start, end,
            };
            open = undefined;
        }
        start = end;
    }
    if (open) return invalid;
    if (blocks.length) return { kind: "edits", raw, blocks };
    const fence = raw.indexOf("```");
    const line = fence < 0 ? -1 : raw.indexOf("\n", fence);
    const fenced = line >= 0 && raw.includes("```", line + 1);
    return { kind: fenced ? "fenced" : "prose", raw };
}

/** Preserve the stricter single-module contract used before generic edits.
 * In particular the header and separator must be exact and no prose may
 * surround the block. Only the parser input is normalized, never the answer. */
export function pythonCreationBody(output: string, target: string): string | undefined {
    const raw = output.trim().replaceAll("\r\n", "\n");
    if (!raw.startsWith(`<<<<<<< FILE ${target}\n=======\n`) || !raw.endsWith("\n>>>>>>>")) return undefined;
    const envelope = readEditEnvelope(raw);
    if (envelope.kind !== "edits" || envelope.blocks.length !== 1) return undefined;
    const block = envelope.blocks[0];
    if (block.kind !== "create" || block.path !== target || block.end !== raw.length) return undefined;
    return block.after.slice(0, -1);
}
