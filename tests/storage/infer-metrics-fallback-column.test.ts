/**
 * A served fallback is recorded in a new metrics column, through the real
 * handler path (recordInference, then the durable ledger), and an older ledger
 * gains the column in place.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@libsql/client";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reloadThinPolicies } from "../fixtures/thinPolicySynthetic.js";

let path: string;
beforeEach(async () => {
    vi.resetModules();
    await reloadThinPolicies();   // the shipped state again in the new modules (and home)
    path = join(await mkdtemp(join(tmpdir(), "infer-ledger-fallback-")), "ledger.db");
    vi.stubEnv("PRISM_INFER_LEDGER_DB_PATH", path);
});
afterEach(() => vi.unstubAllEnvs());
async function rows() {
    const client = createClient({ url: `file:${path}` });
    try { return (await client.execute("SELECT model, backend, gate_outcome, refusal_reason, fallback_from FROM infer_metrics ORDER BY id")).rows; }
    finally { client.close(); }
}

describe("fallback_from column", () => {
    it("records the primary a fallback replaced, and nothing for an ordinary call", async () => {
        const ledger = await import("../../src/storage/inferMetricsLedger.js");
        await ledger.appendInferMetricBatch([
            { backend: "omlx", model: "synthetic-fallback", used_cloud: false, fallback_from: JSON.stringify({ model: "synthetic-primary", reason: "omlx_memory_pressure" }) },
            { backend: "omlx", model: "synthetic-primary", used_cloud: false },
        ]);
        const stored = await rows();
        expect(JSON.parse(String(stored[0].fallback_from))).toEqual({ model: "synthetic-primary", reason: "omlx_memory_pressure" });
        expect(stored[1].fallback_from).toBeNull();
    });
    it("adds the column to a ledger written before it existed", async () => {
        const client = createClient({ url: `file:${path}` });
        await client.execute(`CREATE TABLE infer_metrics (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, caller TEXT, mode TEXT, backend TEXT NOT NULL, model TEXT,
            used_cloud INTEGER NOT NULL, gate_outcome TEXT, refusal_reason TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, latency_ms INTEGER, ram_free_mb INTEGER,
            source_event_id TEXT, history_turns INTEGER, refusal_layer TEXT, layer1_second_read TEXT)`);
        await client.execute({ sql: "INSERT INTO infer_metrics (ts, backend, used_cloud) VALUES (1, 'omlx', 0)", args: [] });
        client.close();
        const ledger = await import("../../src/storage/inferMetricsLedger.js");
        await ledger.appendInferMetricBatch([{ backend: "omlx", model: "m", used_cloud: false, fallback_from: "{}" }]);
        const stored = await rows();
        expect(stored).toHaveLength(2);
        expect(stored[0].fallback_from).toBeNull();
        expect(stored[1].fallback_from).toBe("{}");
    });
    it("a served fallback, a refused walk and a primary that served are each recorded as the handler returns them", async () => {
        const { walk, ask, PRIMARY, FALLBACK_ONE } = await import("../tools/omlxFallbackHarness.js");
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const ledger = await import("../../src/storage/inferMetricsLedger.js");
        const served = await walk({ fallbacks: [FALLBACK_ONE] });
        served.reclaim(PRIMARY, "omlx_memory_pressure");
        const reply = await prismInferHandler({ ...ask(), local_backend: undefined }, served.deps);
        expect(reply.structuredContent).toMatchObject({ model_picked: FALLBACK_ONE, fallback_from: { model: PRIMARY, reason: "omlx_memory_pressure" },
            fallback_attempts: [{ model: PRIMARY, reason: "omlx_memory_pressure" }] });
        expect(reply.content[0].text).toContain(`fallback_from=${PRIMARY}:omlx_memory_pressure`);
        const refused = await walk({ fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        refused.reclaim(PRIMARY, "omlx_memory_pressure"); refused.reclaim(FALLBACK_ONE, "omlx_memory_pressure");
        const refusedReply = await prismInferHandler({ ...ask(), local_backend: undefined }, refused.deps);
        expect(refusedReply.structuredContent).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_memory_pressure" },
            fallback_attempts: [{ model: PRIMARY }, { model: FALLBACK_ONE }] });
        const plain = await walk({ fallbacks: [FALLBACK_ONE] });
        await prismInferHandler({ ...ask(), local_backend: undefined }, plain.deps);
        // The ledger append is fire-and-forget: wait for the three rows.
        await vi.waitFor(async () => { expect(await rows()).toHaveLength(3); }, { timeout: 5_000 });
        void ledger;
        const stored = await rows();
        expect(stored.map(row => [row.model, row.gate_outcome ?? null, row.refusal_reason ?? null])).toEqual([
            [FALLBACK_ONE, "success", null], [null, "refused", "omlx_memory_pressure"], [PRIMARY, "success", null]]);
        expect(JSON.parse(String(stored[0].fallback_from))).toEqual({ model: PRIMARY, reason: "omlx_memory_pressure" });
        expect(stored[1].fallback_from).toBeNull();
        expect(stored[2].fallback_from).toBeNull();
    });
});

describe("unload_outcomes column", () => {
    it("records what became of each served model, from the handler's result and header, and adds the column to an older ledger", async () => {
        const { walk, ask, PRIMARY } = await import("../tools/omlxFallbackHarness.js");
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const h = await walk({ unloadable: true });
        h.unload(PRIMARY, { unloaded: false, reason: "busy" });
        const reply = await prismInferHandler({ ...ask(), local_backend: undefined }, h.deps);
        expect(reply.structuredContent).toMatchObject({ model_picked: PRIMARY, unloaded_after: false, unload_reason: "busy", unload_outcomes: [{ model: PRIMARY, unloaded: false, reason: "busy" }] });
        expect(reply.content[0].text).toContain("unloaded_after=false:busy");
        const unloaded = await walk({ unloadable: true });
        expect((await prismInferHandler({ ...ask(), local_backend: undefined }, unloaded.deps)).content[0].text).toContain("unloaded_after=true");
        await vi.waitFor(async () => { expect(await outcomes()).toHaveLength(2); }, { timeout: 5_000 });
        const stored = await outcomes();
        expect(JSON.parse(String(stored[0].unload_outcomes))).toEqual([{ model: PRIMARY, unloaded: false, reason: "busy" }]);
        expect(JSON.parse(String(stored[1].unload_outcomes))).toEqual([{ model: PRIMARY, unloaded: true }]);
    });
    it("when the unloads finish after the answer, their outcome and duration are put on the request's own row", async () => {
        const { walk, ask, PRIMARY } = await import("../tools/omlxFallbackHarness.js");
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const h = await walk({ unloadable: true, backgroundUnload: true });
        h.unload(PRIMARY, async () => { await new Promise(resolve => setTimeout(resolve, 120)); return { unloaded: false, reason: "busy" }; });
        const reply = await prismInferHandler({ ...ask(), local_backend: undefined }, h.deps);
        expect(reply.structuredContent).toMatchObject({ model_picked: PRIMARY, unload: "pending" });
        await vi.waitFor(async () => {
            const [row] = await outcomes();
            expect(JSON.parse(String(row.unload_outcomes))).toEqual([{ model: PRIMARY, unloaded: false, reason: "busy" }]);
        }, { timeout: 5_000 });
        const [row] = await outcomes();
        expect(row.source_event_id).toMatch(/^[0-9a-f-]{36}$/);
        expect(Number(row.unload_ms)).toBeGreaterThanOrEqual(100);
        expect((await outcomes())).toHaveLength(1);
    });
    it("a serve-mode failure after generation started gets a row of its own with the outcome of its unload", async () => {
        const { walk, ask, PRIMARY, FALLBACK_ONE, refusal } = await import("../tools/omlxFallbackHarness.js");
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const h = await walk({ unloadable: true, backgroundUnload: true, fallbacks: [FALLBACK_ONE], tuning: { primaryRetryCount: 0 } });
        h.reclaim(PRIMARY, "omlx_not_admitted");
        h.script(FALLBACK_ONE, refusal("omlx_failed", true));
        const reply = await prismInferHandler({ ...ask({ escalation: undefined }), local_backend: undefined }, h.deps);
        expect(reply.isError).toBe(true);
        expect(reply.content[0].text).toMatch(/\[unload: pending\]$/);
        await vi.waitFor(async () => { expect(await outcomes()).toHaveLength(1); }, { timeout: 5_000 });
        const [row] = await outcomes();
        expect(row).toMatchObject({ model: FALLBACK_ONE, gate_outcome: "failed", refusal_reason: "thrown" });
        expect(JSON.parse(String(row.unload_outcomes))).toEqual([{ model: FALLBACK_ONE, unloaded: true }]);
    });
    it("is null when nothing was considered, and appears in a ledger written before it existed", async () => {
        const client = createClient({ url: `file:${path}` });
        await client.execute(`CREATE TABLE infer_metrics (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, caller TEXT, mode TEXT, backend TEXT NOT NULL, model TEXT,
            used_cloud INTEGER NOT NULL, gate_outcome TEXT, refusal_reason TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, latency_ms INTEGER, ram_free_mb INTEGER,
            source_event_id TEXT, history_turns INTEGER, refusal_layer TEXT, layer1_second_read TEXT, fallback_from TEXT)`);
        client.close();
        const ledger = await import("../../src/storage/inferMetricsLedger.js");
        await ledger.appendInferMetricBatch([{ backend: "omlx", model: "m", used_cloud: false }, { backend: "omlx", model: "m", used_cloud: false, unload_outcomes: "[]" }]);
        const stored = await outcomes();
        expect(stored[0].unload_outcomes).toBeNull();
        expect(stored[1].unload_outcomes).toBe("[]");
    });
});
async function outcomes() {
    const client = createClient({ url: `file:${path}` });
    try { return (await client.execute("SELECT model, unload_outcomes, unload_ms, gate_outcome, refusal_reason, source_event_id FROM infer_metrics ORDER BY id")).rows; }
    finally { client.close(); }
}
