/**
 * A safety model the owner chose by hand that is not qualified as a classifier in data is used, and every result and the
 * ledger say so; a qualified one carries no flag. Nothing blocks the choice. Synthetic model IDs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInfer, prismInferHandler, _resetLayer1HistoryCacheForTest } from "../../src/tools/prismInferHandler.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { ask, OUTPUT, PRIMARY, walk } from "./omlxFallbackHarness.js";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

const UNQUALIFIED = "synthetic-hand-chosen-safety-model";
beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("a hand-chosen safety model that is not qualified in data", () => {
    it("is used, and the result and the header say classifier_qualified=false", async () => {
        const h = await walk();
        h.deps.omlxClassifierModel = async () => UNQUALIFIED;
        const result = await runInfer(ask(), h.deps);
        expect(result).toMatchObject({ output: OUTPUT, model_picked: PRIMARY, gate_outcome: { status: "success" }, classifier_qualified: false });
        const again = await walk();
        again.deps.omlxClassifierModel = async () => UNQUALIFIED;
        const reply = await prismInferHandler(ask(), again.deps);
        expect(reply.content[0].text).toContain("classifier_qualified=false");
        expect(reply.structuredContent).toMatchObject({ classifier_qualified: false });
    });
    it("a model the installer data qualifies carries no flag", async () => {
        const h = await walk();
        h.deps.omlxClassifierModel = async () => OMLX_CLASSIFIER_CATALOGUE()[0].id;
        const result = await runInfer(ask(), h.deps);
        expect(Object.keys(result)).not.toContain("classifier_qualified");
    });
    it("a refused request still reports it", async () => {
        const h = await walk({ advertised: {} });
        h.deps.omlxClassifierModel = async () => UNQUALIFIED;
        const result = await runInfer(ask(), h.deps);
        expect(result.backend).toBe("refused");
        expect(result.classifier_qualified).toBe(false);
    });
});

describe("the ledger", () => {
    it("records classifier_qualified as 0 for a hand-chosen unqualified model, and null otherwise", async () => {
        vi.resetModules();
        await reloadThinPolicies();
        const { mkdtemp } = await import("node:fs/promises");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const { createClient } = await import("@libsql/client");
        const path = join(await mkdtemp(join(tmpdir(), "infer-ledger-qualified-")), "ledger.db");
        vi.stubEnv("PRISM_INFER_LEDGER_DB_PATH", path);
        try {
            const harness = await import("./omlxFallbackHarness.js");
            const handler = await import("../../src/tools/prismInferHandler.js");
            const a = await harness.walk(); a.deps.omlxClassifierModel = async () => UNQUALIFIED;
            const b = await harness.walk(); b.deps.omlxClassifierModel = async () => OMLX_CLASSIFIER_CATALOGUE()[0].id;
            await handler.prismInferHandler(harness.ask(), a.deps);
            await handler.prismInferHandler(harness.ask(), b.deps);
            const rows = async () => { const client = createClient({ url: `file:${path}` }); try { return (await client.execute("SELECT classifier_qualified FROM infer_metrics ORDER BY id")).rows; } finally { client.close(); } };
            await vi.waitFor(async () => { expect(await rows()).toHaveLength(2); }, { timeout: 5_000 });
            expect((await rows()).map(row => row.classifier_qualified)).toEqual([0, null]);
        } finally { vi.unstubAllEnvs(); }
    });
});
