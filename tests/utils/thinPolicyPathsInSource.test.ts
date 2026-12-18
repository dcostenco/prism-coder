/**
 * SERVED_PATHS (the fields a routing artifact must carry to be accepted) equals the served(...) reads in the source, both ways: a read
 * the list lacks would let an artifact without that field through, and a listed path nobody reads would reject a valid artifact. Fields
 * the decision module reads (DECISION_MODULE_READS) count as reads.
 * Thin client, commit C.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DECISION_MODULE_READS, SERVED_PATHS } from "../../src/utils/thinPolicyPaths.js";

const SRC = join(__dirname, "../../src");
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
});
// served<T>("routing-safety" | "routing-feature", "path"): the type argument may nest angle brackets but holds no parenthesis.
const READ = /served<[^()]*?>\(\s*"(routing-safety|routing-feature)",\s*"([^"]+)"\s*\)/g;

describe("served routing paths", () => {
    const found: Record<"routing-safety" | "routing-feature", Set<string>> = { "routing-safety": new Set(), "routing-feature": new Set() };
    for (const f of files(SRC)) for (const m of readFileSync(f, "utf8").matchAll(READ)) found[m[1] as keyof typeof found].add(m[2]);

    for (const kind of ["routing-safety", "routing-feature"] as const) {
        it(`${kind}: the list equals the reads in the source`, () => {
            expect(found[kind].size).toBeGreaterThan(0);
            expect([...new Set(SERVED_PATHS[kind])].sort()).toEqual([...new Set([...found[kind], ...DECISION_MODULE_READS[kind]])].sort());
            for (const path of DECISION_MODULE_READS[kind]) expect(found[kind].has(path), path).toBe(false);
        });
    }
});
