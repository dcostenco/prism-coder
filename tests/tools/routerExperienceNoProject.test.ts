/**
 * Without a project there is no experience to read: getExperienceBias asks the decision module exactly what it asks with nothing to
 * match (no entries, no keywords), so the answer is the previous release's zero result, never a computed "0 of N matching" over the
 * task's keywords. The test checks the question asked.
 */
import { describe, it, expect, vi } from "vitest";

const asked = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../src/utils/thinPolicy.js", async (importOriginal) => {
    const actual = await importOriginal() as Record<string, unknown> & { decide: (...a: unknown[]) => unknown };
    return { ...actual, decide: (...a: unknown[]) => { if (a[0] === "taskExperienceBias") asked.push(a.slice(2)); return actual.decide(...a); } };
});

import { getExperienceBias } from "../../src/tools/routerExperience.js";
import { withPolicySnapshot } from "../../src/utils/thinPolicy.js";

describe("experience bias without a project", () => {
    it("asks the module the no-data question (no entries, no keywords) and reads no ledger", async () => {
        const getLedgerEntries = vi.fn(async () => []);
        const storage = { getLedgerEntries } as unknown as Parameters<typeof getExperienceBias>[2];
        await withPolicySnapshot(() => getExperienceBias("", ["refactor", "parser", "module"], storage));
        await withPolicySnapshot(() => getExperienceBias("p", [], storage));
        expect(asked).toHaveLength(2);
        expect(asked[0]).toEqual(asked[1]);
        expect(asked[0]).toEqual([[], []]);
        expect(getLedgerEntries).not.toHaveBeenCalled();
    });
});
