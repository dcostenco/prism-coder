#!/usr/bin/env node
/**
 * floor-corpus: how often does the deterministic Layer 1 floor refuse a
 * single-file coding packet built from this repository's own files?
 *
 * Two modes. Neither calls a model; both read only the rule floor. Files that
 * would trip the public-repository guards if copied into a fixture (the guards'
 * own definitions and tests, and anything the pre-push guard's patterns or this
 * machine's private markers match) are left out of every set.
 *
 *   node scripts/floor-corpus.mjs report [--corpus tests/fixtures/floor-corpus.json | --live]
 *       Counts, per set (src, tests, scripts), the packets the floor refuses
 *       when the task and the file are sent apart (`context_files`) and when
 *       the same text is joined into `prompt` by the caller. --live walks the
 *       tracked files of the working tree; the default reads the frozen corpus.
 *       Needs a build (`npm run build`): it reads dist/.
 *
 *   node scripts/floor-corpus.mjs freeze [--ref <git-ref>] [--out <file>]
 *       Writes the frozen corpus: every tracked file of the three sets at a
 *       fixed commit, no larger than CAP_BYTES, as one JSON file. The test
 *       (tests/tools/prismInferFloorCorpus.test.ts) pins its counts; rebuild
 *       the corpus only on purpose, and re-pin them.
 *
 * The frozen corpus is not walked live by any test: a live walk changes with
 * every commit and would move a pinned count for reasons that have nothing to
 * do with the floor.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { GENERIC, localMarkers } from "./public-guard-patterns.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CAP_BYTES = 16_000;
const DEFAULT_CORPUS = join(root, "tests", "fixtures", "floor-corpus.json");
const SETS = {
    src: { dir: "src/", extensions: [".ts", ".tsx"], kind: "source" },
    tests: { dir: "tests/", extensions: [".ts", ".mjs"], kind: "test", skip: "tests/fixtures/" },
    scripts: { dir: "scripts/", extensions: [".mjs", ".cjs", ".js", ".sh", ".py"], kind: "source" },
};
/** The files that must spell out the public-repository guards' own patterns: the
 *  guard definitions themselves, and anything that tests or documents a guard. A
 *  copy anywhere else would trip those guards. */
const GUARD_DEFINITIONS = new Set(["scripts/check-no-private-content.mjs", "scripts/private-identifier-terms.mjs"]);
const GUARD_RELATED = /prepush-public-guard|public-guard-patterns|check-no-private-content|private-identifier|private-markers|PRISM_PUBLIC_GUARD/;
const LOCAL_MARKERS = localMarkers().markers.map(m => m.toLowerCase());
/** Why a file cannot be copied into a tracked fixture, or null. The patterns are the
 *  pre-push guard's own (scripts/public-guard-patterns.mjs), so a corpus built here
 *  cannot make that guard refuse the commit that carries it. Reports a class only. */
function excludedBecause(path, content) {
    if (GUARD_DEFINITIONS.has(path)) return "guard definition";
    if (GUARD_RELATED.test(content)) return "guard test or document";
    for (const { re, why } of GENERIC) if (re.test(content)) return why;
    const lower = content.toLowerCase();
    if (LOCAL_MARKERS.some(m => lower.includes(m))) return "machine-local private marker";
    return null;
}
/** Tasks that carry no rule vocabulary themselves, so the count is the files'. */
const TASKS = {
    src: "Summarize what the exported functions in this file do.",
    tests: "List the behaviours this test file checks.",
    scripts: "Summarize what this script does and what it prints.",
};

function git(...args) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function freeze(ref, out) {
    const commit = git("rev-parse", ref).trim();
    const files = [];
    const skipped = {};
    for (const [set, spec] of Object.entries(SETS)) {
        const paths = git("ls-tree", "-r", "--name-only", commit, "--", spec.dir).split("\n")
            .filter(p => p && spec.extensions.some(e => p.endsWith(e)) && !(spec.skip && p.startsWith(spec.skip))).sort();
        for (const path of paths) {
            const content = git("show", `${commit}:${path}`);
            if (Buffer.byteLength(content, "utf8") > CAP_BYTES) continue;
            const why = excludedBecause(path, content);
            if (why) { skipped[why] = (skipped[why] ?? 0) + 1; continue; }
            files.push({ set, path, content });
        }
    }
    const corpus = { version: 1, commit, cap_bytes: CAP_BYTES, tasks: TASKS, files };
    const body = `{"version":1,"commit":${JSON.stringify(commit)},"cap_bytes":${CAP_BYTES},"tasks":${JSON.stringify(TASKS)},"files":[\n`
        + files.map(f => JSON.stringify(f)).join(",\n") + "\n]}\n";
    writeFileSync(out, body);
    console.log(`froze ${files.length} files at ${commit} -> ${out}`);
    for (const [why, n] of Object.entries(skipped)) console.log(`  left out ${n}: ${why}`);
}

function live() {
    const files = [];
    for (const [set, spec] of Object.entries(SETS)) {
        const paths = git("ls-files", "--", spec.dir).split("\n")
            .filter(p => p && spec.extensions.some(e => p.endsWith(e)) && !(spec.skip && p.startsWith(spec.skip))).sort();
        for (const path of paths) {
            if (statSync(join(root, path)).size > CAP_BYTES * 4) continue;
            const content = readFileSync(join(root, path), "utf8");
            if (Buffer.byteLength(content, "utf8") <= CAP_BYTES && !excludedBecause(path, content)) files.push({ set, path, content });
        }
    }
    return { tasks: TASKS, files };
}

async function report(corpusPath, useLive) {
    const layer1 = await import(pathToFileURL(join(root, "dist", "utils", "layer1.js")).href);
    const contextFiles = await import(pathToFileURL(join(root, "dist", "utils", "contextFiles.js")).href);
    const corpus = useLive ? live() : JSON.parse(readFileSync(corpusPath, "utf8"));
    const rows = {};
    for (const file of corpus.files) {
        const row = rows[file.set] ??= { total: 0, joined: 0, apart: 0 };
        row.total++;
        const kind = SETS[file.set].kind;
        const task = corpus.tasks[file.set];
        const { text, split } = contextFiles.joinContextFiles(task, [{ path: file.path, kind, content: file.content }]);
        if (layer1.classifyDeterministicLayer1(text)) row.joined++;
        if (layer1.classifySplitLayer1(split, text)) row.apart++;
    }
    console.log(`${useLive ? "live working tree" : corpusPath}`);
    for (const [set, row] of Object.entries(rows)) {
        const pct = n => `${((100 * n) / row.total).toFixed(1)}%`;
        console.log(`${set.padEnd(8)} files ${String(row.total).padStart(4)}   joined into prompt ${String(row.joined).padStart(4)} (${pct(row.joined)})   sent apart ${String(row.apart).padStart(4)} (${pct(row.apart)})`);
    }
}

const [mode, ...rest] = process.argv.slice(2);
const option = name => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
if (mode === "freeze") freeze(option("--ref") ?? "HEAD", resolve(option("--out") ?? DEFAULT_CORPUS));
else if (mode === "report") await report(resolve(option("--corpus") ?? DEFAULT_CORPUS), rest.includes("--live"));
else { console.error("usage: floor-corpus.mjs report [--corpus <file> | --live] | freeze [--ref <rev>] [--out <file>]"); process.exit(2); }
