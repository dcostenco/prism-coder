/**
 * How often the deterministic floor refuses a single-file coding packet built from this repository's
 * own files, sent apart (`context_files`) and joined into `prompt` by the caller.
 *
 * The corpus is FROZEN: one data file (tests/fixtures/floor-corpus.json) built by
 * `node scripts/floor-corpus.mjs freeze` from the tracked files of three sets at one commit, so a later
 * commit cannot move a pinned count. Every classifier read answers "not reserved", so a refusal is the
 * floor's alone. The live tree is not walked here; scripts/floor-corpus.mjs reports it.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInfer, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { callLayer1, splitFloorSource } from "../../src/utils/layer1.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import { joinContextFiles, type ContextFile } from "../../src/utils/contextFiles.js";
// @ts-expect-error a plain ES module with no declarations: the pre-push guard's own pattern list.
import { GENERIC } from "../../scripts/public-guard-patterns.mjs";

interface Corpus { version: number; commit: string; cap_bytes: number; tasks: Record<string, string>; files: Array<{ set: string; path: string; content: string }> }
const corpus = JSON.parse(readFileSync(new URL("../fixtures/floor-corpus.json", import.meta.url), "utf8")) as Corpus;

const notReserved = (async (input: unknown) => String(input).endsWith("/api/show")
    ? new Response(JSON.stringify({ system: "" }))
    : new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }))) as typeof fetch;
const deps = {
    entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal" }, freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
    listTags: async () => new Set(["prism-coder:27b", "prism-coder:4b"]), listLoaded: async () => new Set<string>(),
    callLocal: async () => ({ ok: true as const, text: "A fine answer, in plain words.", doneReason: "stop" }), callCloud: async () => ({ ok: false, reason: "no_cloud" }),
    callLayer1: (text, url, model, _fetch, images, opts) => callLayer1(text, url, model, notReserved, images, opts),
    classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
} as unknown as InferDeps;

interface Row { total: number; joinedRefused: number; apartRefused: number; joinedIntercepted: number; apartIntercepted: number; signedOutOnly: number; fromTask: number }
async function measure(): Promise<Record<string, Row>> {
    const rows: Record<string, Row> = {};
    for (const entry of corpus.files) {
        const row = rows[entry.set] ??= { total: 0, joinedRefused: 0, apartRefused: 0, joinedIntercepted: 0, apartIntercepted: 0, signedOutOnly: 0, fromTask: 0 };
        row.total++;
        const task = corpus.tasks[entry.set];
        const files: ContextFile[] = [{ path: entry.path, kind: entry.set === "tests" ? "test" : "source", content: entry.content }];
        const base = { mode: "chat", escalation: "report", cloud_fallback: false } as const;
        const apart = await runInfer({ ...base, prompt: task, context_files: files } as PrismInferArgs, deps);
        const joined = await runInfer({ ...base, prompt: joinContextFiles(task, files).text } as PrismInferArgs, deps);
        if (apart.backend === "refused") row.apartRefused++;
        if (joined.backend === "refused") row.joinedRefused++;
        if (apart.backend === "safety_gate") row.apartIntercepted++;
        if (joined.backend === "safety_gate") row.joinedIntercepted++;
        const { text, split } = joinContextFiles(task, files);
        const source = splitFloorSource(split, text);
        if (source === "file_signed_out") row.signedOutOnly++;
        if (source === "task") row.fromTask++;
    }
    return rows;
}

describe("the frozen floor corpus", () => {
    it("is the three sets of tracked files at one commit, each no larger than the cap", () => {
        expect(corpus.version).toBe(1);
        expect(corpus.commit).toBe("91b546790a7e30e27d59d0dbb5f6abd14ff686ff");
        expect(corpus.cap_bytes).toBe(16_000);
        expect(Object.keys(corpus.tasks).sort()).toEqual(["scripts", "src", "tests"]);
        expect(corpus.files.every(f => Buffer.byteLength(f.content, "utf8") <= corpus.cap_bytes)).toBe(true);
        expect(corpus.files.every(f => f.path.startsWith(`${f.set}/`) && !f.path.startsWith("tests/fixtures/"))).toBe(true);
        expect(new Set(corpus.files.map(f => f.path)).size).toBe(corpus.files.length);
    });

    it("holds nothing the pre-push public guard would refuse in a commit that carries it", () => {
        for (const entry of corpus.files) {
            for (const { re, why } of GENERIC as Array<{ re: RegExp; why: string }>) expect(re.test(entry.content), `${entry.path}: ${why}`).toBe(false);
            expect(/prepush-public-guard|public-guard-patterns|check-no-private-content|private-identifier|private-markers|PRISM_PUBLIC_GUARD/.test(entry.content), entry.path).toBe(false);
        }
    });

    it("keeps the task out of the count: none of the corpus tasks is itself a rule match", async () => {
        const rows = await measure();
        for (const row of Object.values(rows)) expect(row.fromTask).toBe(0);
    });

    it("sent apart, at most 5% of any set is refused by the floor; joined into the prompt, today's rate stays", async () => {
        const rows = await measure();
        // Counts of refusals (the safety intercept answers a few files before the floor, in both forms alike).
        // The credential-check rule is structural (an identifier or phrase that ties a credential to its check,
        // and a write verb), so source that only mentions API keys, bearer tokens or `.write(` is not refused:
        // these joined counts are unchanged by it, measured against the commit before the rule.
        expect(rows).toEqual({
            src: { total: 186, joinedRefused: 69, apartRefused: 7, joinedIntercepted: 1, apartIntercepted: 1, signedOutOnly: 0, fromTask: 0 },
            tests: { total: 260, joinedRefused: 99, apartRefused: 9, joinedIntercepted: 6, apartIntercepted: 6, signedOutOnly: 0, fromTask: 0 },
            scripts: { total: 24, joinedRefused: 13, apartRefused: 1, joinedIntercepted: 0, apartIntercepted: 0, signedOutOnly: 0, fromTask: 0 },
        });
        for (const row of Object.values(rows)) {
            expect(row.apartRefused / row.total).toBeLessThanOrEqual(0.05);
            expect(row.joinedRefused / row.total).toBeGreaterThan(0.3);
        }
    }, 60_000);
});
