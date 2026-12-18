/**
 * The dashboard's local test gives a cold safety model its load allowance on top of the diagnostic's own
 * 60 seconds, within the call limit, and explains a safety-model refusal with that reason's own next step.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { handleLocalCodingRoutes } from "../../src/dashboard/localCodingRouter.js";
import { OMLX_CLASSIFIER_NEXT_STEPS } from "../../src/utils/omlxClassifierReasons.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { resolveLocalCodingTuning } from "../../src/utils/localCodingTuning.js";

const WORKER = "synthetic-test-worker";
const CLASSIFIER = OMLX_CLASSIFIER_CATALOGUE()[0].id;
const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve())))); });

async function run(options: { snapshot?: () => Promise<unknown>; purpose?: string; reason?: string } = {}) {
    const calls: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => { void handleLocalCodingRoutes(new URL(req.url!, "http://127.0.0.1"), req, res, {
        settings: async () => ({ backend: "omlx", source: "existing", models: { omlx: { coder: WORKER, reviewer: WORKER } } }),
        imageSettings: async () => ({ models: { omlx: "synthetic-test-vision" } }),
        inspect: async () => ({ advertised_models: [WORKER, CLASSIFIER] }) as never,
        ...(options.snapshot ? { snapshot: options.snapshot as never } : {}),
        infer: async args => { calls.push(args as Record<string, unknown>);
            return { structuredContent: { backend: "refused", gate_outcome: { status: "refused", reason: options.reason ?? "omlx_classifier_cold_load_timeout" } } }; } }); });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const response = await fetch(base + "/api/local-coding/test", { method: "POST", headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ backend: "omlx", purpose: options.purpose ?? "coder" }) });
    return { body: await response.json() as Record<string, unknown>, args: calls[0] };
}
const withAllowance = (classifierLoadTimeoutMs: number) => async () => ({ tuning: { ...resolveLocalCodingTuning(), classifierLoadTimeoutMs } });

describe("POST /api/local-coding/test for the safety model", () => {
    it("allows 60 seconds plus the saved load allowance", async () => {
        expect((await run({ snapshot: withAllowance(30_000) })).args).toMatchObject({ timeout_ms: 90_000 });
        expect((await run({ snapshot: withAllowance(0) })).args).toMatchObject({ timeout_ms: 60_000 });
        expect((await run({ snapshot: withAllowance(600_000) })).args).toMatchObject({ timeout_ms: 660_000 });
    });
    it("never asks for more than the call limit", async () => {
        expect((await run({ snapshot: withAllowance(900_000) })).args).toMatchObject({ timeout_ms: 900_000 });
    });
    it("uses the default allowance when the saved settings cannot be read, and none for a task that needs no safety model", async () => {
        expect((await run({ snapshot: async () => { throw new Error("storage unavailable"); } })).args).toMatchObject({ timeout_ms: 180_000 });
        const image = await run({ purpose: "image", snapshot: withAllowance(120_000) });
        expect(image.args).toMatchObject({ timeout_ms: 60_000 });
    });
    it("asks the image diagnostic for one short sentence, so a model that describes at length still finishes within the test's budget", async () => {
        const image = await run({ purpose: "image" });
        expect(image.args).toMatchObject({ max_tokens: 48, think: false });
        expect(String(image.args.prompt)).toMatch(/\bone short sentence\b/);
    });
    it("says the next step of a safety-model reason, and keeps the general advice for any other reason", async () => {
        const classifier = await run({ reason: "omlx_classifier_budget_exhausted", snapshot: withAllowance(1_000) });
        expect(classifier.body).toMatchObject({ status: "blocked", reason: "omlx_classifier_budget_exhausted", message: OMLX_CLASSIFIER_NEXT_STEPS.omlx_classifier_budget_exhausted });
        const other = await run({ reason: "omlx_memory_pressure", snapshot: withAllowance(1_000) });
        expect(other.body).toMatchObject({ status: "blocked", reason: "omlx_memory_pressure", message: expect.stringContaining("Check capability, safety dependencies") });
    });
});
