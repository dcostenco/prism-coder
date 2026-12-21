/**
 * prism_app_check tool wiring: one tool, argument shape, error containment,
 * allow-listed output, cancellation pass-through, criteria frozen at server start, dispatch outside inference,
 * analytics and tracing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { APP_CHECK_TOOL } from "../../src/tools/appCheckDefinitions.js";
import { createAppCheckHandler } from "../../src/tools/appCheckHandler.js";
import { defaultOutput } from "../../src/appcheck/report.js";
import type { RunOutput } from "../../src/appcheck/runner.js";
import { ACCEPTANCE_ENV } from "../../src/appcheck/acceptance.js";
import { MAX_COUNT, MAX_TEXT, ROLES, validateSpec } from "../../src/appcheck/specPolicy.js";
import { JOURNEY, ORIGIN } from "./browserDouble.js";

const SENTINEL = "SENTINEL_/private/path_Continue_button";
const run = (extra: Partial<RunOutput> = {}): RunOutput => ({
    run_id: "run_00ff", test_id: "a".repeat(64), config: "M390", achieved: { width: 390, height: 844, dpr: 3, touch: true },
    executor: { engine_version: "1.66.0", channel: "chrome", browser_version: "131.0.6778.86" },
    snapshot: { digest: "b".repeat(64), complete: true, publication_seq: null },
    verdict: "failed", reason: SENTINEL, failing_step: 3, failing_expectation: null, category: "tap_intercepted", transition_occurred: false,
    target: { box: { x: 1, y: 2, w: 3, h: 4 }, role: "button", enabled: true, name: SENTINEL }, interceptor: null,
    counts: { console_errors: 0, transport_failures: 0, http_4xx: 0, http_5xx: 0 },
    evidence_ids: ["ev_01"], evidence_error: false, repair_verdict: null, untested: ["real_device"], ...extra,
});
const valid = { origin: ORIGIN, start: "/list.html", spec: JOURNEY, config: "M390" };
const text = (r: { content: unknown }) => (r.content as { type: string; text: string }[])[0].text;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules(); });

describe("tool definition", () => {
    it("declares only the contract's inputs and the frozen configs", () => {
        expect(APP_CHECK_TOOL.name).toBe("prism_app_check");
        expect(APP_CHECK_TOOL.inputSchema.additionalProperties).toBe(false);
        expect(Object.keys(APP_CHECK_TOOL.inputSchema.properties ?? {}).sort()).toEqual(["compare_to", "config", "origin", "spec", "start", "timeout_ms"]);
        expect((APP_CHECK_TOOL.inputSchema.properties as Record<string, { enum?: string[] }>).config.enum).toEqual(["M390", "D1280"]);
        expect(APP_CHECK_TOOL.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    });

    it("documents an example spec that the real validator accepts", () => {
        const example = APP_CHECK_TOOL.description!.match(/Example spec: (\{.*?\}) config:/)![1];
        expect(validateSpec(JSON.parse(example)).ok).toBe(true);
    });

    it("lists every accepted role and the text and count limits, so a refusal is avoidable without local reasons", () => {
        expect(APP_CHECK_TOOL.description).toContain(`role is one of ${ROLES.join("|")}.`);
        expect(APP_CHECK_TOOL.description).toContain(`1–${MAX_TEXT} characters; n is 0–${MAX_COUNT}`);
    });
});

describe("handler", () => {
    it("refuses arguments that are not a plain object of known data fields, before any check", async () => {
        const check = vi.fn();
        const handle = createAppCheckHandler(async () => check);
        const getter = Object.defineProperty({}, "origin", { enumerable: true, get: () => ORIGIN });
        for (const bad of [undefined, null, [], "x", { ...valid, extra: 1 }, getter, Object.assign(Object.create({ x: 1 }), valid)]) {
            expect(await handle(bad)).toEqual({ isError: true, content: [{ type: "text", text: "app_check_invalid_arguments" }] });
        }
        expect(check).not.toHaveBeenCalled();
    });

    it("contains an argument whose inspection throws", async () => {
        const hostile = new Proxy({}, { ownKeys() { throw new Error(SENTINEL); }, getPrototypeOf() { throw new Error(SENTINEL); } });
        expect(await createAppCheckHandler(async () => vi.fn())(hostile)).toEqual({ isError: true, content: [{ type: "text", text: "app_check_failed" }] });
    });

    it("returns only the allow-listed default output; local reason and raw fields never leave", async () => {
        const r = run();
        const result = await createAppCheckHandler(async () => async () => r)(valid);
        expect(result.isError).toBeUndefined();
        expect(JSON.parse(text(result))).toEqual(defaultOutput(r));
        expect(text(result)).not.toContain("SENTINEL");
        expect(text(result)).not.toContain("evidence_error");
    });

    it("contains every exception: no message, stack or path reaches the host", async () => {
        const boom = () => { throw new Error(SENTINEL); };
        for (const handle of [createAppCheckHandler(async () => boom), createAppCheckHandler(async () => { throw new Error(SENTINEL); })]) {
            const result = await handle(valid);
            expect(result).toEqual({ isError: true, content: [{ type: "text", text: "app_check_failed" }] });
        }
    });

    it("passes the host's cancellation signal to the check", async () => {
        const check = vi.fn(async () => run());
        const signal = new AbortController().signal;
        await createAppCheckHandler(async () => check)(valid, signal);
        expect(check).toHaveBeenCalledWith(valid, signal);
    });
});

describe("process wiring", () => {
    it("reads acceptance criteria once, at server start, not when a call arrives", async () => {
        vi.stubEnv(ACCEPTANCE_ENV, "/nonexistent/prism-appcheck-criteria.json");
        const { createServer } = await import("../../src/server.js");
        const server = createServer();
        vi.stubEnv(ACCEPTANCE_ENV, undefined as unknown as string);
        const client = new Client({ name: "app-check-startup", version: "1" }, { capabilities: {} });
        const [left, right] = InMemoryTransport.createLinkedPair();
        try {
            await server.connect(right);
            await client.connect(left);
            // Read at call time this would be ordinary mode, refusing the off-loopback origin as refused_target.
            const result = await client.callTool({ name: "prism_app_check", arguments: { ...valid, origin: "https://example.com" } });
            expect(JSON.parse(text(result)).verdict).toBe("incomplete");
        } finally { await client.close(); await server.close(); }
    });

    it("is listed once and dispatched outside inference, invocation analytics, tracing and the network", async () => {
        const analytics = await import("../../src/utils/analytics.js");
        const inference = await import("../../src/tools/prismInferHandler.js");
        const telemetry = await import("../../src/utils/telemetry.js");
        const { createServer, getAvailableTools, getAllPossibleTools } = await import("../../src/server.js");
        expect(getAvailableTools().filter(t => t.name === "prism_app_check")).toHaveLength(1);
        expect(getAllPossibleTools().filter(t => t.name === "prism_app_check")).toHaveLength(1);
        const fetch = vi.fn(() => { throw new Error("network forbidden"); });
        vi.stubGlobal("fetch", fetch);
        const recorder = vi.spyOn(analytics, "recordInvocation");
        const infer = vi.spyOn(inference, "prismInferHandler");
        const tracer = vi.spyOn(telemetry, "getTracer");
        const server = createServer();
        const client = new Client({ name: "app-check-dispatch", version: "1" }, { capabilities: {} });
        const [left, right] = InMemoryTransport.createLinkedPair();
        try {
            await server.connect(right);
            await client.connect(left);
            const result = await client.callTool({ name: "prism_app_check", arguments: { ...valid, origin: "https://example.com" } });
            expect(result.isError).toBeUndefined();
            expect(JSON.parse(text(result))).toMatchObject({ verdict: "refused_target", repair_verdict: null });
            expect(recorder).not.toHaveBeenCalled();
            expect(infer).not.toHaveBeenCalled();
            expect(tracer).not.toHaveBeenCalled();
            expect(fetch).not.toHaveBeenCalled();
        } finally { await client.close(); await server.close(); }
    });
});
