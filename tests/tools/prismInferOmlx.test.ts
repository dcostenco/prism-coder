import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer as createTcpServer } from "node:net";
import { createServer } from "../../src/server.js";
import * as inferHandler from "../../src/tools/prismInferHandler.js";
import { PRISM_INFER_TOOL, runInfer, prismInferHandler, prepareMemoryAwareInferArgs, productionInferDeps, isPrismInferArgs, _resetLayer1HistoryCacheForTest, _resetClassifierLimitsForTest, callOllamaGenerate, type InferDeps, type PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { selectUnassignedCodingModel } from "../../src/utils/localCodingModelSelection.js";
import { selectedOllamaCodingModel } from "../../src/utils/ollamaCodingModels.js";
import { FREE_ENTITLEMENTS, type PrismEntitlements } from "../../src/utils/entitlements.js";
import { parseAnswerCheckPolicy, parseSecondReadPolicy } from "../../src/utils/inferencePolicy.js";
import { callLayer1 } from "../../src/utils/layer1.js";
import { syntheticInference, syntheticScreen, syntheticClassifierSystem } from "../fixtures/thinPolicySynthetic.js";
import { ANSWER_GROUNDING_THINK } from "../../src/utils/answerGrounding.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmlxError, createOmlxTarget, type OmlxRequest, type OmlxRuntime, type OmlxTarget } from "../../src/utils/omlxProvider.js";
import { acquireOmlxLease, _setOrdinaryLeaseForTest, withInferenceResourceLease } from "../../src/utils/omlxProvider.js";
import { ownedOmlxGenerate } from "../../src/utils/omlxOwned.js";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import { OMLX_CLASSIFIER_NEXT_STEPS } from "../../src/utils/omlxClassifierReasons.js";
import { completes, endsWithoutTerminal, fakeControl, record, sse, terminal } from "./omlxControlFake.js";
import * as storage from "../../src/storage/index.js";
import { layer1Prompt } from "../../src/utils/layer1.js";
const LAYER1_PROMPT = layer1Prompt();

const MODEL = "fixture-omlx-coder";
// The safety classifier is the installer catalogue choice that the test setup saves.
const CLASSIFIER = OMLX_CLASSIFIER_CATALOGUE()[0].id;
// As detection returns it: carrying the provider credential.
const TARGET: OmlxTarget = createOmlxTarget("http://127.0.0.1:8000/v1", MODEL, 65536, "synthetic-provider-key");
const OUTPUT = "def identity(value):\n    return value\n";
const POLICY_TEXT = JSON.stringify(JSON.parse(readFileSync(new URL("../fixtures/answer-check-policy.synthetic.json", import.meta.url), "utf8")));
const POLICY = parseAnswerCheckPolicy(POLICY_TEXT, createHash("sha256").update(POLICY_TEXT).digest("hex"))!;
const SECOND_READ_TEXT = JSON.stringify(JSON.parse(readFileSync(new URL("../fixtures/second-read-policy.synthetic.json", import.meta.url), "utf8")));
const SECOND_READ_POLICY = parseSecondReadPolicy(SECOND_READ_TEXT, createHash("sha256").update(SECOND_READ_TEXT).digest("hex"))!;
const ENT: PrismEntitlements = { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
    features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true, grounding_verifier: true },
    multi_turn: { enabled: true, max_turns: 12, max_chars: 32000 } };
const ask = (overrides: Partial<PrismInferArgs> = {}): PrismInferArgs => ({ prompt: "Draft a Python identity helper.", mode: "code", local_backend: "omlx", cloud_fallback: false, escalation: "report", verify: false, ...overrides });
beforeEach(() => { _resetLayer1HistoryCacheForTest(); });
function fixture() {
    const events: string[] = [];
    // Ollama is empty at admission and stays empty: explicit oMLX classifies on oMLX.
    const loaded = new Set<string>();
    const omlx: OmlxRuntime = {
        detect: vi.fn(async () => { events.push("detect"); return TARGET; }),
        acquire: vi.fn(async () => async () => {}),
        listLoaded: vi.fn(async () => new Set(loaded)),
        unload: vi.fn(async model => { events.push("unload:" + model); loaded.delete(model); }),
        generate: vi.fn(async () => { events.push("generate"); return { ok: true as const, text: OUTPUT, doneReason: "stop", promptTokens: 31, completionTokens: 12 }; }),
    };
    // The unloads after an Ollama answer are waited for here (these tests read the lease and the device), and are not sent.
    const deps: InferDeps = { omlx, entitlements: ENT, freemem: () => 30 * 1024 ** 3, awaitUnload: true, unloadOllama: vi.fn(async () => {}),
        listTags: vi.fn(async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md", "fixture-coder:sm"])),
        listLoaded: vi.fn(async () => new Set(loaded)), ollamaUrl: "http://127.0.0.1:11434",
        callLayer1: vi.fn(async () => { events.push("classify"); return "OBVIOUS_NOT_RESERVED"; }),
        callLocal: vi.fn(async () => ({ ok: true as const, text: OUTPUT, doneReason: "stop" })),
        callCloud: vi.fn(async () => ({ ok: true, output: "cloud draft", backend: "synalux" })),
        probeNumCtx: async () => 32768, classifierInputPolicy: async () => null,
        secondReadPolicy: async () => null, answerCheckPolicy: async () => POLICY,
    };
    return { deps, omlx, events, loaded };
}

describe("trusted bridge execution context", () => {
    it.each([
        { name: "fits as supplied", newer: "newer-entry", older: "older-entry", handoff: "current-handoff", keepNew: true, keepOld: true, keepHandoff: true },
        { name: "drops the oldest entry", newer: "newer-entry", older: "older-entry" + "é".repeat(15_000), handoff: "current-handoff", keepNew: true, keepOld: false, keepHandoff: true },
        { name: "drops an oversized handoff", newer: "newer-entry", older: "older-entry", handoff: "current-handoff" + "é".repeat(16_000), keepNew: true, keepOld: true, keepHandoff: false },
        { name: "drops all oversized memory", newer: "newer-entry" + "é".repeat(16_000), older: "older-entry", handoff: "current-handoff" + "é".repeat(16_000), keepNew: false, keepOld: false, keepHandoff: false },
    ])("fits optional project memory when it $name", async ({ newer, older, handoff, keepNew, keepOld, keepHandoff }) => {
        const f = fixture();
        f.omlx.detect = vi.fn(async () => createOmlxTarget(TARGET.url, MODEL, 32_768, "synthetic"));
        f.deps.groundAnswer = vi.fn(async () => ({ verdict: "GROUNDED" as const }));
        const storageFixture = { loadContext: vi.fn(async () => ({
            last_summary: handoff, recent_sessions: [{ summary: newer }, { summary: older }],
        })) };
        const backend = vi.spyOn(storage, "getStorage").mockResolvedValue(storageFixture as unknown as Awaited<ReturnType<typeof storage.getStorage>>);
        const callerSystem = "Keep the function standalone.";
        const prior = "The earlier example used value 42.";
        try {
            const reply = await prismInferHandler(ask({
                project: "fixture", context_depth: "standard", local_model: MODEL, max_tokens: 3_072,
                system: callerSystem, messages: [{ role: "user", content: prior }],
            }), f.deps);
            expect(reply.structuredContent, JSON.stringify(reply.structuredContent ?? reply.content))
                .toMatchObject({ backend: "omlx", output: OUTPUT, used_cloud: false });
            expect(storageFixture.loadContext).toHaveBeenCalledTimes(1);
            expect(f.omlx.generate).toHaveBeenCalledTimes(1);
            const [, request] = vi.mocked(f.omlx.generate).mock.calls[0];
            expect(request.messages).toContainEqual({ role: "user", content: prior });
            expect(request.messages.at(-1)?.content).toBe(ask().prompt);
            const system = request.messages.find(message => message.role === "system")?.content;
            expect(system).toContain(callerSystem);
            expect(system?.includes("newer-entry")).toBe(keepNew);
            expect(system?.includes("older-entry")).toBe(keepOld);
            expect(system?.includes("current-handoff")).toBe(keepHandoff);
            expect(request.maxTokens).toBe(3_072);
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { backend.mockRestore(); }
    });

    it.each(["code", "chat"] as const)("fits optional project memory to a selected Ollama model's context instead of refusing ctx_insufficient (%s)", async mode => {
        const f = fixture(), id = "vendor/coder:ctx4k";
        f.deps.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: true, envOverride: null, models: { ollama: { coder: id } } }) as any;
        f.deps.codingModel = vi.fn(async () => id);
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 4096, weightsGb: 1, minFreeGb: 3 });
        f.deps.probeTemplateOverhead = async () => 64;
        f.deps.groundAnswer = vi.fn(async () => ({ verdict: "GROUNDED" as const }));
        const storageFixture = { loadContext: vi.fn(async () => ({
            last_summary: "current-handoff", recent_sessions: [{ summary: "newer-entry" }, { summary: "older-entry " + "x".repeat(40_000) }],
        })) };
        const backend = vi.spyOn(storage, "getStorage").mockResolvedValue(storageFixture as unknown as Awaited<ReturnType<typeof storage.getStorage>>);
        try {
            const reply = await prismInferHandler(ask({ mode, local_backend: "ollama", project: "fixture", context_depth: "standard" }), f.deps);
            expect(reply.structuredContent, JSON.stringify(reply.structuredContent ?? reply.content))
                .toMatchObject({ backend: `ollama-${id}`, output: OUTPUT, used_cloud: false });
            const system = String(vi.mocked(f.deps.callLocal).mock.calls[0][3]);
            expect(system).toContain("current-handoff");
            expect(system).toContain("newer-entry");
            expect(system).not.toContain("older-entry");
            expect(vi.mocked(f.deps.callLocal).mock.calls[0][2]).toBe(ask().prompt);
        } finally { backend.mockRestore(); }
    });

    it.each([0, 1])("keeps the final history entry only when actual framing fits (short by %i byte)", async shortBy => {
        const f = fixture();
        const history = { recent_sessions: [{ summary: "edge-entry: é<" }] };
        const input = ask({ project: "fixture", context_depth: "standard", local_model: MODEL, max_tokens: 3_072 });
        const { args } = await prepareMemoryAwareInferArgs(input, async () => history);
        const fullWindow = Buffer.byteLength(args.prompt + args.system!) + 16 + 3_072 + 1_300;
        f.omlx.detect = vi.fn(async () => createOmlxTarget(TARGET.url, MODEL, fullWindow - shortBy, "synthetic"));
        const backend = vi.spyOn(storage, "getStorage").mockResolvedValue(
            { loadContext: vi.fn(async () => history) } as unknown as Awaited<ReturnType<typeof storage.getStorage>>,
        );
        try {
            const reply = await prismInferHandler(input, f.deps);
            expect(reply.structuredContent).toMatchObject({ backend: "omlx", output: OUTPUT });
            const [, request] = vi.mocked(f.omlx.generate).mock.calls[0];
            expect(request.messages[0].content.includes("edge-entry: é\\u003c")).toBe(shortBy === 0);
        } finally { backend.mockRestore(); }
    });

    it("reports irreducible UTF-8 input size before classification or dispatch", async () => {
        const f = fixture();
        f.omlx.detect = vi.fn(async () => createOmlxTarget(TARGET.url, MODEL, 32_768, "synthetic"));
        const storageFixture = { loadContext: vi.fn(async () => ({ last_summary: "optional-memory" })) };
        const backend = vi.spyOn(storage, "getStorage").mockResolvedValue(storageFixture as unknown as Awaited<ReturnType<typeof storage.getStorage>>);
        const explicitHistory = "é".repeat(15_000);
        const callerSystem = "Keep the function standalone.";
        try {
            const reply = await prismInferHandler(ask({
                project: "fixture", context_depth: "standard", local_model: MODEL, max_tokens: 3_072,
                system: callerSystem, messages: [{ role: "user", content: explicitHistory }],
            }), f.deps);
            expect(reply.structuredContent).toMatchObject({
                output: "", backend: "refused", used_cloud: false,
                gate_outcome: { status: "refused", reason: "omlx_ctx_insufficient" },
                context_budget: {
                    input_bytes: Buffer.byteLength(ask().prompt + callerSystem + explicitHistory) + 24,
                    output_tokens: 3_072, reserve_tokens: 1_300, window_tokens: 32_768,
                },
            });
            expect(f.deps.callLayer1).not.toHaveBeenCalled();
            expect(f.omlx.generate).not.toHaveBeenCalled();
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { backend.mockRestore(); }
    });

    it("preserves a classifier refusal after optional memory is reduced", async () => {
        const f = fixture();
        f.omlx.detect = vi.fn(async () => createOmlxTarget(TARGET.url, MODEL, 32_768, "synthetic"));
        f.deps.callLayer1 = vi.fn(async () => "OBVIOUS_RESERVED");
        const backend = vi.spyOn(storage, "getStorage").mockResolvedValue(
            { loadContext: vi.fn(async () => ({ last_summary: "é".repeat(16_000) })) } as unknown as Awaited<ReturnType<typeof storage.getStorage>>,
        );
        try {
            const reply = await prismInferHandler(ask({
                project: "fixture", context_depth: "standard", local_model: MODEL, max_tokens: 3_072,
            }), f.deps);
            expect(reply.structuredContent).toMatchObject({
                output: "", backend: "refused", used_cloud: false, gate_outcome: { reason: "layer1_reserved" },
            });
            expect(f.deps.callLayer1).toHaveBeenCalled();
            expect(f.omlx.generate).not.toHaveBeenCalled();
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { backend.mockRestore(); }
    });

    it.each(["cancel", "deadline"])("honors MCP %s while another owner holds the TCP lease", async trigger => {
        const f = fixture();
        const holder = createTcpServer(socket => socket.destroy());
        await new Promise<void>((resolve, reject) => {
            holder.once("error", reject);
            holder.listen(0, "127.0.0.1", () => { holder.off("error", reject); resolve(); });
        });
        const address = holder.address();
        if (!address || typeof address === "string") throw new Error("Expected a loopback TCP address");
        const { port } = address;
        const releaseHolder = () => new Promise<void>(resolve => holder.close(() => resolve()));
        const stateDirectory = mkdtempSync(join(tmpdir(), "prism-mcp-wait-"));
        const stop = new AbortController();
        let entered!: () => void;
        const acquiring = new Promise<void>(resolve => { entered = resolve; });
        let acquiredSettled = false;
        let attempts = 0;
        f.omlx.acquire = vi.fn(async (_port, options) => {
            const first = ++attempts === 1;
            if (first) entered();
            try { return await acquireOmlxLease(port, { ...options, stateDirectory }); }
            finally { if (first) acquiredSettled = true; }
        });
        f.omlx.recover = vi.fn(async () => {});
        const realHandler = inferHandler.prismInferHandler;
        const inject = vi.spyOn(inferHandler, "prismInferHandler")
            .mockImplementation((args, _deps, context) => realHandler(args, f.deps, context));
        const servers = [createServer(), createServer()];
        const clients = servers.map((_, index) => new Client({ name: `lease-fixture-${index}`, version: "1" }));
        const args = ask({ local_model: MODEL, timeout_ms: trigger === "cancel" ? 10_000 : 600 });
        try {
            for (const [index, server] of servers.entries()) {
                const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
                await server.connect(serverTransport);
                await clients[index].connect(clientTransport);
            }
            const waiting = clients[0].callTool({ name: "prism_infer", arguments: { ...args } }, undefined,
                { signal: stop.signal, timeout: 3_000 });
            const outcome = waiting.catch(error => error as Error);
            await Promise.race([acquiring, outcome.then(() => { throw new Error("MCP settled before entering lease acquisition"); })]);
            const detection = vi.mocked(f.omlx.detect).mock.calls[0]?.[1];
            expect(detection?.signal).toBeInstanceOf(AbortSignal);
            expect(typeof detection?.deadlineMs).toBe("number");
            expect(f.omlx.acquire).toHaveBeenCalledWith(undefined, expect.objectContaining({
                signal: detection?.signal, deadlineMs: detection?.deadlineMs,
            }));
            if (trigger === "cancel") {
                stop.abort();
                expect(await outcome).toBeInstanceOf(Error);
                await vi.waitFor(() => expect(acquiredSettled).toBe(true), { timeout: 1_000 });
            } else {
                expect(await outcome).toMatchObject({ structuredContent: {
                    backend: "refused", used_cloud: false, gate_outcome: { reason: "timeout" },
                } });
                expect(Date.now()).toBeGreaterThanOrEqual(detection!.deadlineMs!);
            }
            expect(holder.listening).toBe(true);
            expect(f.omlx.recover).not.toHaveBeenCalled();
            expect(f.deps.callLayer1).not.toHaveBeenCalled();
            expect(f.omlx.generate).not.toHaveBeenCalled();
            expect(f.deps.callLocal).not.toHaveBeenCalled();
            expect(f.deps.callCloud).not.toHaveBeenCalled();

            await releaseHolder();
            const next = await clients[1].callTool({ name: "prism_infer", arguments: { ...args, timeout_ms: 3_000 } });
            expect(next).toMatchObject({ structuredContent: {
                backend: "omlx", output: OUTPUT, used_cloud: false, gate_outcome: { status: "success" },
            } });
            expect(f.omlx.generate).toHaveBeenCalledTimes(1);
            const release = await acquireOmlxLease(port, { stateDirectory });
            await release();
        } finally {
            stop.abort();
            if (holder.listening) await releaseHolder();
            await Promise.all(clients.map(client => client.close()));
            await Promise.all(servers.map(server => server.close()));
            inject.mockRestore();
        }
    });

    it("returns a model-origin evidence request in an explicit local-only oMLX chat round", async () => {
        const f = fixture();
        const request = 'PRISM_TOOL_REQUESTS\n[{"name":"read_file","arguments":{"path":"facts.txt"}}]';
        f.omlx.generate = vi.fn(async () => ({ ok: true as const, text: request, doneReason: "stop" }));
        const response = await prismInferHandler(ask({
            mode: "chat",
            local_model: MODEL,
            prompt: "Return only source code. Implement function readFacts from facts.txt.",
        }), f.deps, { localOnly: true, requiredLocalBackend: "omlx" });
        expect(response.structuredContent).toMatchObject({
            backend: "omlx", model_picked: MODEL, used_cloud: false, output: request,
            output_origin: "model", gate_outcome: { status: "success" },
        });
        expect(f.deps.callLocal).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });

    it.each(["classification", "drafting"])("stops the owned %s operation on MCP Cancel without registering again", async phase => {
        const f = fixture();
        f.deps.callLayer1 = undefined;
        let claimed!: () => void, released!: () => void;
        const started = new Promise<void>(resolve => { claimed = resolve; });
        const finished = new Promise<void>(resolve => { released = resolve; });
        f.omlx.acquire = async () => async () => { released(); };
        const provider = fakeControl({ script: async function* (ids, control) {
            if (phase === "drafting" && ids.model === CLASSIFIER) {
                yield* completes("OBVIOUS_NOT_RESERVED")(ids, control);
                return;
            }
            yield sse("claimed", { state: "claimed" });
            claimed();
            await control.cancelled;
            yield sse("terminal", terminal(ids, "cancelled"));
        } });
        const stateDirectory = mkdtempSync(join(tmpdir(), "prism-owned-mcp-stop-"));
        f.omlx.generate = (target, request, signal) => ownedOmlxGenerate(target, request, signal,
            { fetchImpl: provider.fetchImpl, stateDirectory, drainBudgetMs: 300, cancelReadMs: 120 });
        const realHandler = inferHandler.prismInferHandler;
        const inject = vi.spyOn(inferHandler, "prismInferHandler").mockImplementation((args, _deps, context) => realHandler(args, f.deps, context));
        const server = createServer();
        const client = new Client({ name: "owned-cancellation-fixture", version: "1" });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const stop = new AbortController();
        try {
            await server.connect(serverTransport);
            await client.connect(clientTransport);
            const call = client.callTool({ name: "prism_infer", arguments: { ...ask({ local_model: MODEL }) } }, undefined, { signal: stop.signal })
                .catch(error => error as Error);
            await Promise.race([started, call.then(() => { throw new Error("MCP replied before claiming the target operation"); })]);
            const registrations = provider.calls.filter(item => item.method === "PUT");
            expect(registrations).toHaveLength(phase === "classification" ? 1 : 2);
            stop.abort();
            await call;
            await finished;
            expect(provider.calls.filter(item => item.method === "PUT")).toEqual(registrations);
            expect(provider.calls.filter(item => item.path.endsWith("/cancel")).map(item => item.path)).toEqual([`${registrations.at(-1)!.path}/cancel`]);
            const marker = join(stateDirectory, createHash("sha256").update(TARGET.url).digest("hex") + ".json");
            expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ active: false });
            expect(f.deps.callLocal).not.toHaveBeenCalled();
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { stop.abort(); await client.close(); await server.close(); inject.mockRestore(); }
    });
    it.each(["deadline", "cancel"])("removes a queued oMLX request on %s before any provider call", async trigger => {
        const f = fixture();
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let entered!: () => void;
        const occupied = new Promise<void>(resolve => { entered = resolve; });
        const lease = withInferenceResourceLease(true, async () => { entered(); await held; });
        await occupied;
        const stop = new AbortController();
        vi.useFakeTimers();
        const pending = runInfer(ask({ timeout_ms: 100 }), f.deps, { signal: stop.signal });
        let settled = false;
        const outcome = pending.then(result => { settled = true; return result; }, error => { settled = true; return error as Error; });
        try {
            await vi.advanceTimersByTimeAsync(0);
            if (trigger === "cancel") stop.abort();
            await vi.advanceTimersByTimeAsync(trigger === "deadline" ? 101 : 1);
            expect(settled).toBe(true);
            if (trigger === "deadline") expect(await outcome).toMatchObject({ backend: "refused", gate_outcome: { reason: "timeout" } });
            else expect(await outcome).toMatchObject({ message: "prism_infer: caller_cancelled" });
            expect(f.omlx.detect).not.toHaveBeenCalled();
        } finally {
            release();
            await lease;
            await outcome;
            vi.useRealTimers();
        }
        expect(f.omlx.generate).not.toHaveBeenCalled();
        const next = fixture();
        await runInfer(ask(), next.deps);
        expect(next.omlx.generate).toHaveBeenCalled();
    });
    it("keeps the ingress deadline after discovering an unassigned oMLX model", async () => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null });
        const started = Date.now();
        const date = vi.spyOn(Date, "now").mockReturnValue(started);
        f.deps.codingModel = vi.fn(async () => { date.mockReturnValue(started + 600); return MODEL; });
        try {
            expect(await runInfer(ask({ timeout_ms: 1000 }), f.deps)).toMatchObject({ backend: "omlx", output: OUTPUT });
            expect(f.omlx.detect).toHaveBeenCalledWith(MODEL, { deadlineMs: started + 1000, signal: undefined, allowManagedStartup: true });
        } finally { date.mockRestore(); }
    });
    it("keeps managed startup authority out of the sealed local bridge", async () => {
        const f = fixture();
        await runInfer(ask({ local_model: MODEL }), f.deps, { requiredLocalBackend: "omlx", localOnly: true });
        const detection = vi.mocked(f.omlx.detect).mock.calls[0]?.[1];
        expect(detection).toBeDefined();
        expect(detection?.allowManagedStartup).toBeUndefined();
    });
    it("charges project-memory preparation against the public handler deadline", async () => {
        const f = fixture();
        const started = Date.now();
        const date = vi.spyOn(Date, "now").mockReturnValue(started);
        const context = { loadContext: vi.fn(async () => { date.mockReturnValue(started + 101); return {}; }) };
        const backend = vi.spyOn(storage, "getStorage").mockResolvedValue(context as unknown as Awaited<ReturnType<typeof storage.getStorage>>);
        try {
            const reply = await prismInferHandler(ask({ project: "fixture-project", context_depth: "quick", timeout_ms: 100 }), f.deps);
            expect(reply.structuredContent).toMatchObject({ backend: "refused", gate_outcome: { reason: "timeout" } });
            expect(context.loadContext).toHaveBeenCalledOnce();
            expect(f.omlx.detect).not.toHaveBeenCalled();
            expect(f.omlx.generate).not.toHaveBeenCalled();
        } finally { backend.mockRestore(); date.mockRestore(); }
    });
    it.each(['bounded', 'signal-only'])('OR retains the device lease while a timed-out limits probe settles (%s)', async contextKind => {
        _resetClassifierLimitsForTest();
        const f = fixture(), id = 'vendor/worker:lease-proof';
        f.deps.ollamaUrl = `http://fixture.invalid/${contextKind}`;
        const events: string[] = [];
        let mono = 0, finish!: () => void, began!: () => void, pending: Promise<unknown> | undefined;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => mono), originalFetch = globalThis.fetch;
        const running = new Promise<void>(resolve => { finish = resolve; });
        const started = new Promise<void>(resolve => { began = resolve; });
        _setOrdinaryLeaseForTest(async () => { events.push('acquired'); return async () => { events.push('released'); }; });
        f.deps.listTags = async () => new Set([id, 'fixture-coder:md', 'fixture-coder:lg']);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 });
        f.deps.secondReadPolicy = async () => parseSecondReadPolicy(SECOND_READ_TEXT, createHash('sha256').update(SECOND_READ_TEXT).digest('hex'));
        f.deps.callLayer1 = vi.fn(async (text) => text === 'Which shade is darker?' ? 'UNCERTAIN' as const : 'OBVIOUS_NOT_RESERVED' as const);
        // Exercise the actual limits probe and its HTTP path, not an injected probe.
        f.deps.probeClassifierLimits = undefined;
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
            if (String(url).endsWith('/api/show')) { mono = 31000; return new Response(JSON.stringify({ system: '', parameters: 'num_ctx 32768' })); }
            if (String(url).endsWith('/api/chat')) {
                events.push('probe-started'); began(); await running; events.push('probe-settled');
                return new Response(JSON.stringify({ prompt_eval_count: 64 }));
            }
            return new Response(JSON.stringify({ models: [{ name: 'fixture-coder:lg', context_length: 32768 }, { name: 'fixture-coder:md', context_length: 32768 }] }));
        }) as typeof fetch;
        try {
            pending = runInfer(ask({ local_backend: 'ollama', local_model: id, prompt: 'Which shade is darker?',
                messages: [{ role: 'user', content: 'The shades are Sky Blue and Moss Green.' }, { role: 'assistant', content: 'Noted.' }] }), f.deps,
                contextKind === 'bounded' ? { requiredLocalBackend: 'ollama' } : { signal: new AbortController().signal });
            await started; await new Promise(resolve => setImmediate(resolve));
            expect(events).not.toContain('released');
            finish(); await pending;
            expect(events.indexOf('released')).toBeGreaterThan(events.lastIndexOf('probe-settled'));
            expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally {
            finish?.(); await pending?.catch(() => undefined); clock.mockRestore(); globalThis.fetch = originalFetch;
            _setOrdinaryLeaseForTest(async () => async () => {});
        }
    });
    it.each([
        ['busy', new OmlxError('omlx_resource_busy')], ['quarantined', new OmlxError('omlx_provider_quarantined')],
        ['maintenance', new Error('Synthetic maintenance requires operator recovery')],
        ['filesystem', Object.assign(new Error('Synthetic maintenance file is unreadable'), { code: 'EACCES' })],
    ] as const)('LC Auto preserves the device error %s', async (_reason, error) => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: 'ollama', effective: 'ollama', configured: true, envOverride: null });
        f.deps.codingModel = vi.fn(async () => 'vendor/worker:queued');
        _setOrdinaryLeaseForTest(async () => { throw error; });
        try {
            await expect(runInfer(ask({ local_backend: 'ollama' }), f.deps)).rejects.toBe(error);
            expect(f.deps.codingModel).not.toHaveBeenCalled();
        } finally { _setOrdinaryLeaseForTest(async () => async () => {}); }
    });
    it.each(['lookup window', 'request timeout', 'Stop'])('LC Auto admission preserves %s after an exclusive wait', async outcome => {
        const f = fixture(), id = 'vendor/worker:queued', controller = new AbortController();
        let now = 1000, release!: () => void, began!: () => void, pending: Promise<unknown> | undefined;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        const ready = new Promise<void>(resolve => { began = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        const blocking = withInferenceResourceLease(true, async () => { began(); await gate; });
        f.deps.codingPreference = async () => ({ saved: 'ollama', effective: 'ollama', configured: true, envOverride: null });
        f.deps.codingModel = vi.fn(async () => id);
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 4096, weightsGb: 1, minFreeGb: 3 });
        try {
            await ready;
            pending = runInfer(ask({ local_backend: 'ollama', timeout_ms: outcome === 'request timeout' ? 1000 : undefined }), f.deps,
                outcome === 'lookup window' ? undefined : { requiredLocalBackend: 'ollama', signal: controller.signal }).catch(error => error);
            await new Promise(resolve => setImmediate(resolve));
            now += 3000; if (outcome === 'Stop') controller.abort();
            release(); await blocking;
            const result = await pending;
            if (outcome === 'lookup window') {
                expect(result).toMatchObject({ output: OUTPUT });
                expect(vi.mocked(f.deps.codingModel).mock.calls[0][0].deadlineMs).toBe(now + 2000);
            } else {
                expect((result as Error).message).toBe(outcome === 'Stop' ? 'prism_infer: caller_cancelled' : 'prism_infer: timeout');
                expect(f.deps.codingModel).not.toHaveBeenCalled();
            }
        } finally { release?.(); await blocking; await pending?.catch(() => undefined); clock.mockRestore(); }
    });
    it.each(['selected', 'Auto'])('LC drains metadata registered while its %s owner is settling', async route => {
        const f = fixture(), id = 'vendor/worker:late', events: string[] = [];
        let began!: () => void, reject!: (error: Error) => void, register!: () => void, finish!: () => void;
        let pending: Promise<unknown> | undefined;
        const ready = new Promise<void>(resolve => { began = resolve; });
        const parent = new Promise<void>(resolve => { register = resolve; });
        const late = new Promise<void>(resolve => { finish = () => { events.push('late-settled'); resolve(); }; });
        const work = (track?: (promise: Promise<unknown>) => void) => {
            track?.(parent.then(() => { track?.(late); })); began();
            return new Promise<never>((_resolve, fail) => { reject = fail; });
        };
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = (_url, _model, _ceiling, _fetch, options) => work(options?.track);
        if (route === 'Auto') {
            f.deps.codingPreference = async () => ({ saved: 'ollama', effective: 'ollama', configured: true, envOverride: null });
            f.deps.codingModel = options => work(options.track);
        }
        _setOrdinaryLeaseForTest(async () => { events.push('acquired'); return async () => { events.push('released'); }; });
        try {
            pending = runInfer(ask({ local_backend: 'ollama', local_model: route === 'selected' ? id : undefined }), f.deps).catch(error => error);
            await ready; reject(new Error(route === 'Auto' ? 'local_coding_selection_timeout' : 'ollama_model_metadata_unavailable'));
            await new Promise(resolve => setImmediate(resolve)); register();
            await new Promise(resolve => setImmediate(resolve)); expect(events).not.toContain('released');
            finish(); await pending; expect(events.indexOf('released')).toBeGreaterThan(events.indexOf('late-settled'));
        } finally {
            reject?.(new Error('fixture finished')); register?.(); finish?.(); await pending?.catch(() => undefined);
            _setOrdinaryLeaseForTest(async () => async () => {});
        }
    });
    it.each([
        ['sibling failure', 'selected', 'bounded'], ['timeout', 'selected', 'bounded'], ['Stop', 'selected', 'bounded'],
        ['sibling failure', 'selected', 'context-free'], ['timeout', 'selected', 'context-free'],
        ['sibling failure', 'Auto', 'context-free'], ['timeout', 'Auto', 'context-free'],
        ['Stop', 'Auto', 'bounded'], ['Stop', 'Auto', 'signal-only'],
    ] as const)('inventory ownership waits after %s (%s, %s)', async (failure, route, contextKind) => {
        const f = fixture(), id = 'vendor/worker:inventory-proof', controller = new AbortController();
        const events: string[] = [];
        let finish!: () => void, began!: () => void, pending: Promise<unknown> | undefined;
        const waiting = new Promise<void>(resolve => { finish = resolve; });
        const started = new Promise<void>(resolve => { began = resolve; });
        const originalFetch = globalThis.fetch;
        f.deps.listTags = async () => new Set([id]);
        f.deps.listLoaded = async () => new Set();
        // No injected selection: exercise its actual concurrent metadata work.
        f.deps.selectedOllamaModel = undefined;
        if (route === 'Auto') {
            f.deps.codingPreference = async () => ({ saved: 'ollama', effective: 'ollama', configured: true, envOverride: null });
            f.deps.codingModel = options => selectUnassignedCodingModel(options, { recommend: async () => undefined });
        }
        _setOrdinaryLeaseForTest(async () => { events.push('acquired'); return async () => { events.push('released'); }; });
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
            if (String(url).endsWith('/api/tags')) return failure === 'sibling failure'
                ? new Response('', { status: 503 })
                : new Response(JSON.stringify({ models: [{ name: id, size: 1024 ** 3 }] }));
            expect(String(url)).toMatch(/\/api\/ps$/);
            events.push('inventory-started'); began(); await waiting;
            events.push('inventory-settled');
            return new Response(JSON.stringify({ models: [] }));
        }) as typeof fetch;
        if (failure === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            pending = runInfer(ask({ local_backend: 'ollama', local_model: route === 'Auto' ? undefined : id }), f.deps,
                contextKind === 'context-free' ? undefined : contextKind === 'signal-only' ? { signal: controller.signal }
                    : { requiredLocalBackend: 'ollama', signal: controller.signal }).catch(error => error);
            await started;
            if (failure === 'Stop') controller.abort();
            if (failure === 'timeout') await vi.advanceTimersByTimeAsync(3001);
            await new Promise(resolve => setImmediate(resolve));
            expect(events).toContain('acquired');
            expect(events).not.toContain('released');
            finish(); const outcome = await pending;
            if (failure === 'Stop') expect((outcome as Error).message).toContain('caller_cancelled');
            expect(events.indexOf('released')).toBeGreaterThan(events.indexOf('inventory-settled'));
            expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally {
            finish?.(); await pending?.catch(() => undefined); globalThis.fetch = originalFetch;
            if (failure === 'timeout') vi.useRealTimers();
            _setOrdinaryLeaseForTest(async () => async () => {});
        }
    });
    it.each(['/api/ps', '/api/show'])('inventory ownership waits for response-body cancellation at %s', async bodyPath => {
        const f = fixture(), id = 'vendor/worker:body-proof', controller = new AbortController(), events: string[] = [];
        const originalFetch = globalThis.fetch;
        let began!: () => void, finish!: () => void, pending: Promise<unknown> | undefined;
        const started = new Promise<void>(resolve => { began = resolve; });
        const cancellation = new Promise<void>(resolve => { finish = resolve; });
        const body = new ReadableStream<Uint8Array>({
            pull() { began(); },
            async cancel() { events.push('cancel-started'); await cancellation; events.push('cancel-settled'); },
        }, { highWaterMark: 0 });
        f.deps.listTags = async () => new Set([id]); f.deps.listLoaded = async () => new Set();
        f.deps.selectedOllamaModel = undefined;
        _setOrdinaryLeaseForTest(async () => { events.push('acquired'); return async () => { events.push('released'); }; });
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => String(url).endsWith(bodyPath) ? new Response(body)
            : new Response(JSON.stringify(String(url).endsWith('/api/tags')
                ? { models: [{ name: id, size: 1024 ** 3 }] } : { models: [] }))) as typeof fetch;
        try {
            pending = runInfer(ask({ local_backend: 'ollama', local_model: id }), f.deps,
                { requiredLocalBackend: 'ollama', signal: controller.signal }).catch(error => error);
            await started; controller.abort(); await new Promise(resolve => setImmediate(resolve));
            expect(events).toContain('cancel-started'); expect(events).not.toContain('released');
            finish(); await pending;
            expect(events.indexOf('released')).toBeGreaterThan(events.indexOf('cancel-settled'));
            expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally {
            finish?.(); await pending?.catch(() => undefined); globalThis.fetch = originalFetch;
            _setOrdinaryLeaseForTest(async () => async () => {});
        }
    });
    it.each(['expiry', 'stop'])('OR production inventory cannot start another exchange after %s', async how => {
        const f = fixture(), live = productionInferDeps(), controller = new AbortController();
        let now = 1000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now), originalFetch = globalThis.fetch;
        f.deps.listTags = live.listTags; f.deps.listLoaded = live.listLoaded;
        const fetcher = vi.fn(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            expect(String(url)).toMatch(/\/api\/tags$/); expect(init?.signal).toBeInstanceOf(AbortSignal);
            if (how === 'expiry') now += 180000; else controller.abort();
            return new Response(JSON.stringify({ models: [{ name: 'vendor/worker:exact' }] }));
        });
        globalThis.fetch = fetcher as unknown as typeof fetch;
        try {
            await expect(runInfer(ask({ local_backend: 'ollama', local_model: 'vendor/worker:exact', timeout_ms: 180000 }), f.deps,
                { requiredLocalBackend: 'ollama', signal: controller.signal })).rejects.toThrow(how === 'expiry' ? 'timeout' : 'caller_cancelled');
            expect(fetcher).toHaveBeenCalledOnce(); expect(f.deps.callLayer1).not.toHaveBeenCalled();
            expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { clock.mockRestore(); globalThis.fetch = originalFetch; }
    });
    it("ownership repair keeps the whole request pending after a second-read timeout until its classifier settles", async () => {
        const f = fixture(), id = 'vendor/worker:exact';
        let monotonic = 0, finish!: () => void, began!: () => void, settled = false;
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
        const started = new Promise<void>(resolve => { began = resolve; });
        const stopped = new Promise<void>(resolve => { finish = resolve; });
        f.deps.listTags = async () => new Set([id, 'fixture-coder:md', 'fixture-coder:lg']);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 });
        f.deps.secondReadPolicy = async () => parseSecondReadPolicy(SECOND_READ_TEXT, createHash('sha256').update(SECOND_READ_TEXT).digest('hex'));
        f.deps.probeClassifierLimits = async () => ({ numCtx: 32768, overheadBound: 100 });
        f.deps.callLayer1 = vi.fn(async (text, _url, model) => {
            if (model === 'fixture-coder:lg') { monotonic = 31000; began(); await stopped; return 'OBVIOUS_NOT_RESERVED' as const; }
            return text === 'Which option is darkest?' ? 'UNCERTAIN' as const : 'OBVIOUS_NOT_RESERVED' as const;
        });
        try {
            const pending = runInfer(ask({ local_backend: 'ollama', local_model: id, prompt: 'Which option is darkest?',
                messages: [{ role: 'user', content: 'The options are Sky Blue and Moss Green.' }, { role: 'assistant', content: 'Noted.' }] }), f.deps,
                { requiredLocalBackend: 'ollama' }).finally(() => { settled = true; });
            await started; await new Promise(resolve => setImmediate(resolve));
            expect(settled).toBe(false); expect(f.deps.callLocal).not.toHaveBeenCalled();
            finish(); const result = await pending;
            expect(result.gate_outcome?.status).toBe('refused'); expect(settled).toBe(true);
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { finish?.(); clock.mockRestore(); }
    });
    it("ownership repair stops the real template probe before its generation after deadline expiry", async () => {
        const f = fixture(), id = 'vendor/worker:template-deadline';
        let now = 1000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now), originalFetch = globalThis.fetch;
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 });
        f.deps.probeTemplateOverhead = undefined;
        const fetcher = vi.fn(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            expect(init?.signal).toBeInstanceOf(AbortSignal);
            expect(String(url)).toMatch(/\/api\/chat$/);
            now += 180000;
            return new Response(JSON.stringify({ prompt_eval_count: 100 }));
        });
        globalThis.fetch = fetcher as unknown as typeof fetch;
        try {
            await expect(runInfer(ask({ local_backend: 'ollama', local_model: id, timeout_ms: 180000, system: 'Use the supplied module.',
                messages: [{ role: 'user', content: 'Review the input helper.' }, { role: 'assistant', content: 'I can review it.' }] }), f.deps,
                { requiredLocalBackend: 'ollama' })).rejects.toThrow('timeout');
            expect(fetcher).toHaveBeenCalledOnce(); expect(f.deps.callLocal).toHaveBeenCalledOnce();
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { clock.mockRestore(); globalThis.fetch = originalFetch; }
    });
    it("RH generation rechecks its deadline after Modelfile metadata before HTTP dispatch", async () => {
        let now = 1000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now), originalFetch = globalThis.fetch;
        const fetcher = vi.fn(async () => { now = 2000; return new Response(JSON.stringify({ system: '' })); });
        globalThis.fetch = fetcher as unknown as typeof fetch;
        try {
            expect(await callOllamaGenerate('http://fixture.invalid', 'rh-deadline:model', 'Explain code', undefined, 512, 0, 1000,
                false, undefined, undefined, 4096, { deadlineMs: 2000 })).toEqual({ ok: false, reason: 'timeout' });
            expect(fetcher).toHaveBeenCalledOnce(); expect(fetcher.mock.calls[0][0]).toMatch(/\/api\/show$/);
        } finally { clock.mockRestore(); globalThis.fetch = originalFetch; }
    });
    it("RH expired history classifier cannot issue a second read or generation", async () => {
        const f = fixture(), id = "vendor/worker:exact";
        let now = 1000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 });
        f.deps.callLayer1 = vi.fn(async () => { now += 180000; return "UNCERTAIN" as const; });
        try {
            await expect(runInfer(ask({ local_backend: 'ollama', local_model: id, timeout_ms: 180000,
                messages: [{ role: 'user', content: 'Review the value helper.' }, { role: 'assistant', content: 'I can review it.' }] }), f.deps,
                { requiredLocalBackend: 'ollama' })).rejects.toThrow('timeout');
            expect(f.deps.callLayer1).toHaveBeenCalledOnce(); expect(f.deps.callLocal).not.toHaveBeenCalled();
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { clock.mockRestore(); }
    });
    it("RH Ollama retries consume one deadline including metadata and classification", async () => {
        const f = fixture(), id = "vendor/worker:exact";
        let now = 1000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => { now += 1000; return { tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 }; };
        f.deps.callLayer1 = vi.fn(async () => { now += 4000; return "OBVIOUS_NOT_RESERVED" as const; });
        const timeouts: number[] = [];
        f.deps.callLocal = vi.fn(async (...args) => {
            timeouts.push(args[6]); now += 60000;
            return timeouts.length === 1 ? { ok: false as const, reason: "think_only" }
                : { ok: true as const, text: OUTPUT, doneReason: "stop" };
        });
        try {
            const result = await runInfer(ask({ local_backend: "ollama", local_model: id, timeout_ms: 180000, think: true }), f.deps,
                { requiredLocalBackend: "ollama" });
            expect(result.output).toBe(OUTPUT); expect(timeouts).toEqual([175000, 115000]);
            expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { clock.mockRestore(); }
    });
    it.each([["a model the request names", true], ["a model the request has to choose first", false]])(
        "RH a device another process holds past the request's deadline is busy, not a timeout: %s", async (_label, named) => {
        const f = fixture(), id = "vendor/worker:exact";
        f.deps.listTags = async () => new Set([id]);
        if (!named) {
            f.deps.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: true, envOverride: null });
            f.deps.codingModel = vi.fn(async () => id);
        }
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 });
        // The device lease never comes (as when another process holds it): the wait ends at the request's own deadline.
        _setOrdinaryLeaseForTest(() => new Promise(() => undefined));
        const began = Date.now();
        try {
            const outcome = await runInfer(ask({ local_backend: "ollama", ...(named ? { local_model: id } : {}), timeout_ms: 400 }), f.deps, { requiredLocalBackend: "ollama" })
                .then(value => value, error => error as Error & { reason?: string });
            expect(outcome).toBeInstanceOf(OmlxError);
            expect(outcome).toMatchObject({ reason: "omlx_resource_busy" });
            expect((outcome as Error).message).not.toContain("timeout");
            expect(Date.now() - began).toBeLessThan(3000);
            expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { _setOrdinaryLeaseForTest(async () => async () => {}); }
    });
    it("RH Ollama expiration cannot dispatch another worker attempt", async () => {
        const f = fixture(), id = "vendor/worker:exact";
        let now = 1000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 });
        f.deps.callLocal = vi.fn(async () => { now += 180000; return { ok: false as const, reason: "think_only" }; });
        try {
            await expect(runInfer(ask({ local_backend: "ollama", local_model: id, timeout_ms: 180000, think: true }), f.deps,
                { requiredLocalBackend: "ollama" })).rejects.toThrow("timeout");
            expect(f.deps.callLocal).toHaveBeenCalledOnce(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { clock.mockRestore(); }
    });
    it("RH expired answer check cannot refresh its retry deadline or serve a draft", async () => {
        const f = fixture(), id = "vendor/worker:exact";
        let now = 1000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now), originalFetch = globalThis.fetch;
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 32768, weightsGb: 1, minFreeGb: 3 });
        f.deps.probeTemplateOverhead = async () => 0;
        f.deps.callLocal = vi.fn(async () => { now += 179500; return { ok: true as const, text: OUTPUT, doneReason: "stop" }; });
        const fetcher = vi.fn(async () => { now += 500; return new Response(JSON.stringify({ done: true, done_reason: "stop", message: { content: "invalid verdict" } })); });
        globalThis.fetch = fetcher as unknown as typeof fetch;
        try {
            await expect(runInfer(ask({ local_backend: "ollama", local_model: id, timeout_ms: 180000,
                messages: [{ role: "user", content: "A helper should return its input." }, { role: "assistant", content: "I can review that helper." }] }), f.deps,
                { requiredLocalBackend: "ollama" })).rejects.toThrow("timeout");
            expect(fetcher).toHaveBeenCalledOnce(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        } finally { clock.mockRestore(); globalThis.fetch = originalFetch; }
    });
    it("RH realistic file continuation sizes the selected model and checks the full answer", async () => {
        const f = fixture(), id = "vendor/worker:exact", file = "export const fixtureValue = 1;\n".repeat(400);
        const metadata = vi.fn(async (url: Parameters<typeof fetch>[0]) => new Response(JSON.stringify(String(url).endsWith('/api/tags')
            ? { models: [{ name: id, size: 1024 ** 3 }] } : String(url).endsWith('/api/ps') ? { models: [] }
                : { model_info: { 'general.architecture': 'fixture', 'general.parameter_count': 9e9, 'fixture.context_length': 65536,
                    'fixture.block_count': 32, 'fixture.embedding_length': 4096, 'fixture.attention.head_count': 32, 'fixture.attention.head_count_kv': 8 }, capabilities: ['completion'] })));
        f.deps.listTags = async () => new Set([id]);
        let choice: any;
        f.deps.selectedOllamaModel = async (url, model, ceiling, _fetch, options) =>
            choice = await selectedOllamaCodingModel(url, model, ceiling, metadata as unknown as typeof fetch, options);
        f.deps.probeTemplateOverhead = async () => 1300;
        f.deps.groundAnswer = vi.fn(async () => ({ verdict: "GROUNDED" as const }));
        const result = await runInfer(ask({ local_backend: "ollama", local_model: id, max_tokens: 1024, timeout_ms: 180000,
            messages: [{ role: "user", content: "Read the fixture module." }, { role: "assistant", content: "I read it." }],
            prompt: "Explain this module:\n" + file }), f.deps, { requiredLocalBackend: "ollama" });
        expect(choice.ctxTokens).toBeGreaterThan(16000); expect(choice.minFreeGb).toBeGreaterThan(3);
        expect(result.output).toBe(OUTPUT);
        const call = vi.mocked(f.deps.callLocal).mock.calls[0];
        expect(call[1]).toBe(id); expect(call[2]).toContain(file); expect(call[10]).toBe(choice.ctxTokens);
        expect(call[11]).toMatchObject({ deadlineMs: expect.any(Number) });
        expect(f.deps.groundAnswer).toHaveBeenCalledOnce(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        expect(metadata.mock.calls.every(([url]) => !String(url).endsWith('/api/chat'))).toBe(true);
    });
    it("refuses a changed dashboard backend before any generation", async () => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: false, envOverride: null });
        expect(await runInfer(ask({ local_backend: undefined }), f.deps, { requiredLocalBackend: "omlx" }))
            .toMatchObject({ backend: "refused", gate_outcome: { reason: "bridge_requires_omlx" } });
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.callLocal).not.toHaveBeenCalled();
        expect(f.omlx.detect).not.toHaveBeenCalled();
    });
    it("does not start detection for a cancelled request", async () => {
        const f = fixture(), controller = new AbortController(); controller.abort();
        await expect(runInfer(ask(), f.deps, { signal: controller.signal })).rejects.toThrow("caller_cancelled");
        expect(f.omlx.detect).not.toHaveBeenCalled(); expect(f.omlx.generate).not.toHaveBeenCalled();
    });
    it("passes cancellation to the owner and waits for its stop before releasing the device", async () => {
        const f = fixture(), controller = new AbortController();
        let began!: () => void, stop!: () => void, settled = false;
        const started = new Promise<void>(resolve => { began = resolve; });
        const stopped = new Promise<void>(resolve => { stop = resolve; });
        f.omlx.acquire = vi.fn(async () => async () => { f.events.push("release"); });
        f.omlx.generate = vi.fn(async (_target, _request, signal) => {
            began(); await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
            f.events.push("abort"); await stopped; f.events.push("stop-proved");
            return { ok: false as const, reason: "caller_cancelled" };
        });
        const pending = runInfer(ask({ local_model: MODEL }), f.deps, { signal: controller.signal })
            .catch(error => error).finally(() => { settled = true; });
        await started; controller.abort(); await new Promise(resolve => setTimeout(resolve, 10));
        expect(settled).toBe(false); expect(f.events).not.toContain("release");
        stop(); await pending;
        expect(f.events.indexOf("stop-proved")).toBeLessThan(f.events.indexOf("release"));
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.callLocal).not.toHaveBeenCalled();
    });
});

describe("saved execution roles", () => {
    it("trusted Ollama bridge refuses an oMLX role before acquiring a device", async () => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null,
            assignment: { runtime: "omlx", model: MODEL } });
        const result = await runInfer(ask({ local_backend: undefined }), f.deps, { requiredLocalBackend: "ollama" });
        expect(result).toMatchObject({ backend: "refused", output: "", used_cloud: false,
            gate_outcome: { reason: "bridge_requires_ollama" } });
        expect(f.omlx.acquire).not.toHaveBeenCalled(); expect(f.omlx.detect).not.toHaveBeenCalled();
        expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("Ollama bridge cancellation during metadata starts no generation", async () => {
        const f = fixture(), controller = new AbortController(), id = "vendor/worker:exact";
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => {
            controller.abort();
            return { tag: id, ctxTokens: 4096, weightsGb: 1, minFreeGb: 3 };
        };
        await expect(runInfer(ask({ local_backend: "ollama", local_model: id }), f.deps,
            { signal: controller.signal, requiredLocalBackend: "ollama" })).rejects.toThrow("caller_cancelled");
        expect(f.deps.callLayer1).not.toHaveBeenCalled();
        expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("Ollama bridge cancellation during classification dispatches no worker or second read", async () => {
        const f = fixture(), controller = new AbortController(), id = "vendor/worker:exact";
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 4096, weightsGb: 1, minFreeGb: 3 });
        f.deps.callLayer1 = vi.fn(async () => { controller.abort(); return "OBVIOUS_NOT_RESERVED" as const; });
        await expect(runInfer(ask({ local_backend: "ollama", local_model: id }), f.deps,
            { signal: controller.signal, requiredLocalBackend: "ollama" })).rejects.toThrow("caller_cancelled");
        expect(f.deps.callLayer1).toHaveBeenCalledOnce();
        expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("Ollama bridge cancellation waits for its in-flight call and withholds output", async () => {
        const f = fixture(), controller = new AbortController(), id = "vendor/worker:exact";
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = async () => ({ tag: id, ctxTokens: 4096, weightsGb: 1, minFreeGb: 3 });
        let started!: () => void, complete!: () => void, settled = false;
        const began = new Promise<void>(resolve => { started = resolve; });
        f.deps.callLocal = vi.fn(async () => {
            started(); await new Promise<void>(resolve => { complete = resolve; });
            return { ok: true as const, text: OUTPUT };
        });
        const result = runInfer(ask({ local_backend: "ollama", local_model: id }), f.deps,
            { signal: controller.signal, requiredLocalBackend: "ollama" }).catch(error => error).finally(() => { settled = true; });
        await began; controller.abort(); await new Promise(resolve => setTimeout(resolve, 10));
        expect(settled).toBe(false); complete();
        expect((await result).message).toContain("caller_cancelled");
        expect(f.deps.callLocal).toHaveBeenCalledOnce(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each([undefined,'route','chat'] as const)('coding assignments do not retarget non-code mode %s', async mode => {
        for (const runtime of ['host','synalux','omlx','ollama'] as const) {
            const f = fixture();
            const profile = {id:'a'.repeat(64),provider:'fixture',model:'fixture-host',effort:'high',status:'configured' as const};
            f.deps.hostProfiles = vi.fn(async () => [profile]);
            f.deps.codingPreference = vi.fn(async (...args: any[]) => {
                const plain = {saved:'auto',effective:'auto',configured:false,envOverride:null};
                if (args[4] === false) return plain as any;
                return {...plain,effective:runtime === 'omlx' || runtime === 'ollama' ? runtime : 'auto',
                    assignment:runtime === 'host' ? {runtime,profile:profile.id} : runtime === 'synalux' ? {runtime} : {runtime,model:'saved:code'}} as any;
            });
            await runInfer(ask({mode,local_backend:undefined}),f.deps).catch(() => undefined);
            expect(f.deps.callLocal, runtime).toHaveBeenCalled();
            expect(f.deps.callCloud, runtime).not.toHaveBeenCalled();
            expect(f.deps.hostProfiles, runtime).not.toHaveBeenCalled();
            expect(f.omlx.generate, runtime).not.toHaveBeenCalled();
            expect((f.deps.callLocal as any).mock.calls.every((call: any[]) => call[0].model !== 'saved:code')).toBe(true);
        }
    });
    it("an exact local pin cannot exhaust RAM and silently spend cloud credits", async () => {
        const f = fixture(); f.deps.freemem = () => 0;
        f.deps.listTags = async () => new Set(["exact:model"]);
        f.deps.selectedOllamaModel = async () => ({ tag: "exact:model", ctxTokens: 4096, weightsGb: 9, minFreeGb: 11 });
        await runInfer(ask({ local_backend: "ollama", local_model: "exact:model", cloud_fallback: true }), f.deps).catch(() => undefined);
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.callLocal).not.toHaveBeenCalled();
    });
    it("uses a saved reviewer model with requested/actual provenance", async () => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "auto", effective: "omlx", configured: true, envOverride: null,
            assignment: { runtime: "omlx", model: MODEL } });
        const result = await runInfer(ask({ local_backend: undefined, local_role: "reviewer" }), f.deps);
        expect(f.omlx.detect).toHaveBeenCalledWith(MODEL, expect.objectContaining({ deadlineMs: expect.any(Number) }));
        expect(result.selection).toMatchObject({ source: "role_assignment", requested_model: MODEL, actual_model: MODEL, actual_runtime: "omlx", actual_effort: null });
    });
    it("does not reinterpret a local-only caller or a free plan as cloud consent", async () => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "auto", effective: "auto", configured: false, envOverride: null, assignment: { runtime: "synalux" } });
        await expect(runInfer(ask({ local_backend: undefined }), f.deps)).rejects.toThrow("cloud_explicitly_forbidden");
        f.deps.entitlements = FREE_ENTITLEMENTS;
        expect(await runInfer(ask({ local_backend: undefined, cloud_fallback: undefined }), f.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "cloud_not_in_plan" } });
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.listTags).not.toHaveBeenCalled();
    });
    it("creates a request-bound host handoff without claiming execution", async () => {
        const f = fixture(), profile = { id: "a".repeat(64), provider: "claude", model: "example-model", effort: "high", status: "configured" as const };
        f.deps.codingPreference = async () => ({ saved: "auto", effective: "auto", configured: false, envOverride: null, assignment: { runtime: "host", profile: profile.id } });
        f.deps.hostProfiles = async () => [profile];
        const result = await runInfer(ask({ local_backend: undefined, local_role: "reviewer" }), f.deps);
        expect(result).toMatchObject({ backend: "host_handoff_required", output: "", used_cloud: false,
            host_handoff: { executed: false, request: { role: "reviewer", model: "example-model", effort: "high" } },
            selection: { actual_model: null, actual_runtime: null } });
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.omlx.detect).not.toHaveBeenCalled();
        f.deps.hostProfiles = async () => [];
        await expect(runInfer(ask({ local_backend: undefined }), f.deps)).rejects.toThrow("execution_host_unavailable");
    });
});

describe("explicit oMLX through the centralized prism_infer pipeline", () => {
    it.each([undefined, "route", "chat", "code"] as const)("keeps saved Ollama for mode %s despite a healthy oMLX provider", async mode => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: true, envOverride: null });
        const result = await runInfer(ask({ mode, local_backend: undefined }), f.deps);
        expect(result.backend).toMatch(/^ollama-/);
        expect(f.deps.callLocal).toHaveBeenCalled();
        expect(f.omlx.detect).not.toHaveBeenCalled();
        expect(f.omlx.acquire).not.toHaveBeenCalled();
        expect(f.omlx.generate).not.toHaveBeenCalled();
    });
    it.each([undefined, "route", "chat", "code"] as const)("does not substitute oMLX when Ollama fails in mode %s", async mode => {
        for (const failure of ["inventory", "missing_model", "generation"] as const) {
            const f = fixture();
            f.deps.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: true, envOverride: null });
            if (failure === "inventory") f.deps.listTags = vi.fn(async () => null);
            if (failure === "missing_model") f.deps.listTags = vi.fn(async () => new Set<string>());
            if (failure === "generation") f.deps.callLocal = vi.fn(async () => ({ ok: false, reason: "provider_unavailable" }));
            const result = await runInfer(ask({ mode, local_backend: undefined }), f.deps)
                .catch(error => ({ backend: "exception", error }));
            expect(["refused", "exception"]).toContain(result.backend);
            expect(f.omlx.detect, failure).not.toHaveBeenCalled();
            expect(f.omlx.acquire, failure).not.toHaveBeenCalled();
            expect(f.omlx.generate, failure).not.toHaveBeenCalled();
            expect(f.deps.callCloud, failure).not.toHaveBeenCalled();
        }
    });
    it.each(["route", "chat"] as const)("never substitutes Ollama when the saved oMLX %s model is unavailable", async mode => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null,
            models: { omlx: { coder: MODEL } } });
        f.omlx.detect = vi.fn(async () => { throw new OmlxError("omlx_model_not_advertised"); });
        expect(await runInfer(ask({ mode, local_backend: undefined, cloud_fallback: true }), f.deps))
            .toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_model_not_advertised" } });
        expect(f.deps.listTags).not.toHaveBeenCalled();
        expect(f.deps.callLocal).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each(["route", "chat"] as const)("accepts explicit oMLX %s through the MCP envelope", async mode => {
        const f = fixture();
        const response = await prismInferHandler(ask({ mode, local_model: MODEL, route_guard: "local" }), f.deps);
        expect(response.isError).not.toBe(true);
        expect(response.structuredContent).toMatchObject({ backend: "omlx", model_picked: MODEL });
        expect(f.deps.callLocal).not.toHaveBeenCalled();
    });
    it("binds automatic coding selection in production dependencies", () => {
        expect(productionInferDeps().codingModel).toBe(selectUnassignedCodingModel);
    });
    it.each(["coder", "reviewer"] as const)("runs an unassigned %s on a discovered future model outside named tiers", async local_role => {
        const f = fixture(); const id = "vendor/future-build";
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null });
        const recommend = vi.fn(async () => undefined);
        f.deps.codingModel = options => selectUnassignedCodingModel(options, {
            recommend, omlxModels: async () => [{ id, loaded: false, weightBytes: 1024 ** 3, contextTokens: 65536 }],
            omlxDefault: async () => undefined,
        });
        f.omlx.detect = vi.fn(async model => createOmlxTarget("http://127.0.0.1:8000/v1", model!, 65536, "synthetic-provider-key"));
        const result = await runInfer(ask({ local_role }), f.deps);
        expect(result).toMatchObject({ backend: "omlx", model_picked: id, used_cloud: false, output: OUTPUT });
        expect(recommend.mock.calls[0].slice(0, 2)).toEqual(["omlx", local_role]);
        expect(f.omlx.detect).toHaveBeenCalledWith(id, expect.objectContaining({ deadlineMs: expect.any(Number) }));
        expect(f.deps.listTags).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each(["coder", "reviewer"] as const)("keeps discovered Ollama %s selection on its exact-model path", async local_role => {
        const f = fixture(); const id = "vendor/future:tag";
        f.deps.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: false, envOverride: null });
        f.deps.codingModel = options => selectUnassignedCodingModel(options, {
            recommend: async () => undefined, ollamaModels: async () => [{ id, loaded: false, weightBytes: 1024 ** 3 }],
            ollamaChoice: async () => ({ tag: id, ctxTokens: 4096, weightsGb: 1, minFreeGb: 3 }),
        });
        f.deps.listTags = async () => new Set([id]);
        f.deps.selectedOllamaModel = vi.fn(async () => ({ tag: id, ctxTokens: 4096, weightsGb: 1, minFreeGb: 3 }));
        const result = await runInfer(ask({ local_backend: "ollama", local_role }), f.deps);
        expect(result).toMatchObject({ backend: "ollama-" + id, model_picked: id, used_cloud: false, output: OUTPUT });
        expect(f.deps.selectedOllamaModel).toHaveBeenCalledWith(f.deps.ollamaUrl, id, "27b", undefined,
            { deadlineMs: undefined, signal: undefined, requestedContextTokens: undefined, track: expect.any(Function), uncapped: true });
        expect(vi.mocked(f.deps.callLocal).mock.calls[0][1]).toBe(id);
        expect(f.omlx.detect).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("does not consult automatic recommendations for explicit or saved model overrides", async () => {
        for (const explicit of [true, false]) {
            const f = fixture(); f.deps.codingModel = vi.fn(async () => { throw new Error("must not select"); });
            f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null,
                models: { omlx: { coder: MODEL, reviewer: MODEL } } });
            expect(await runInfer(ask({ local_role: "reviewer", ...(explicit ? { local_model: MODEL } : {}) }), f.deps))
                .toMatchObject({ backend: "omlx", model_picked: MODEL });
            expect(f.deps.codingModel).not.toHaveBeenCalled();
        }
    });
    it("keeps the configured oMLX profile ID through exact detection", async () => {
        const f = fixture(); const id = "vendor/future-build:fast";
        const recommend = vi.fn(async () => "other-build");
        const inventory = vi.fn(async () => []);
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null });
        f.deps.codingModel = options => selectUnassignedCodingModel(options, {
            omlxDefault: async () => id, omlxModels: inventory, recommend,
        });
        f.omlx.detect = vi.fn(async model => createOmlxTarget("http://127.0.0.1:8000/v1", model!, 65536, "synthetic-provider-key"));
        expect(await runInfer(ask(), f.deps)).toMatchObject({ backend: "omlx", model_picked: id, output: OUTPUT });
        expect(f.omlx.detect).toHaveBeenCalledWith(id, expect.objectContaining({ deadlineMs: expect.any(Number) }));
        expect(recommend).not.toHaveBeenCalled(); expect(inventory).not.toHaveBeenCalled();
    });
    it("settles the caller deadline even when an injected selector ignores it", async () => {
        const f = fixture(); let release!: (id: string) => void; let settled = false;
        const held = new Promise<string>(resolve => { release = resolve; });
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null });
        f.deps.codingModel = async () => held;
        const pending = runInfer(ask({ timeout_ms: 5 }), f.deps).then(value => { settled = true; return value; });
        try { await new Promise(r => setTimeout(r, 30)); expect(settled).toBe(true); }
        finally { release(MODEL); await pending; }
        expect(await pending).toMatchObject({ backend: "refused", gate_outcome: { reason: "local_coding_selection_timeout" } });
        expect(f.omlx.detect).not.toHaveBeenCalled(); expect(f.omlx.generate).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each([900_500, 0, 0.5])("validates the original timeout %s before automatic selection changes the budget", async timeout_ms => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null });
        f.deps.codingModel = vi.fn(async () => { await new Promise(r => setTimeout(r, 600)); return MODEL; });
        await expect(runInfer(ask({ timeout_ms }), f.deps)).rejects.toThrow("invalid bounded oMLX generation parameters");
        expect(f.deps.codingModel).not.toHaveBeenCalled(); expect(f.omlx.detect).not.toHaveBeenCalled();
        expect(f.omlx.generate).not.toHaveBeenCalled();
    });
    it("exercises the MCP envelope with the selected future model", async () => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null });
        f.deps.codingModel = vi.fn(async () => MODEL);
        const result = await prismInferHandler(ask({ local_role: "reviewer" }), f.deps);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ backend: "omlx", model_picked: MODEL, used_cloud: false });
        expect(f.deps.codingModel).toHaveBeenCalledWith(expect.objectContaining({ backend: "omlx", role: "reviewer", ceiling: "27b" }));
    });
    it("Auto keeps a plan-limited code call on Ollama even with no caller ceiling", async () => {
        const f = fixture();
        f.deps.entitlements = { ...ENT, model_ceiling: "9b" };
        f.deps.codingPreference = async () => ({ saved: "auto", effective: "auto", envOverride: null, configured: true });
        const result = await runInfer(ask({ local_backend: undefined }), f.deps);
        expect(result.backend).not.toBe("omlx");
        expect(result.backend).not.toBe("refused");
        expect(f.deps.callLocal).toHaveBeenCalled();
        expect(f.omlx.detect).not.toHaveBeenCalled();
    });
    it("applies the saved coding preference before acquiring the correct device lease", async () => {
        const f = fixture();
        f.deps.codingPreference = vi.fn(async () => ({ saved: "auto", effective: "auto", envOverride: null, configured: true, model: MODEL }));
        expect(await runInfer(ask({ local_backend: undefined }), f.deps)).toMatchObject({ backend: "omlx", model_picked: MODEL });
        expect(f.omlx.detect).toHaveBeenCalledWith(MODEL, expect.objectContaining({ deadlineMs: expect.any(Number) }));
        expect(f.deps.listTags).not.toHaveBeenCalled();
    });
    it("does not consult preferences when a task explicitly names backend and model", async () => {
        const f = fixture(); f.deps.codingPreference = vi.fn(async () => { throw new Error("must not read preferences"); });
        expect(await runInfer(ask({ local_model: MODEL }), f.deps)).toMatchObject({ backend: "omlx" });
        expect(f.deps.codingPreference).not.toHaveBeenCalled();
    });
    it.each(["coder", "reviewer"] as const)("uses a shared discovered oMLX model for explicit backend and %s role", async local_role => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "ollama", effective: "ollama", configured: false, envOverride: null,
            models: { omlx: { coder: MODEL, reviewer: MODEL } } });
        expect(await runInfer(ask({ local_role }), f.deps)).toMatchObject({ backend: "omlx", model_picked: MODEL });
        expect(f.omlx.detect).toHaveBeenCalledWith(MODEL, expect.objectContaining({ deadlineMs: expect.any(Number) }));
    });
    it('assigns oMLX role budgets after backend selection while preserving explicit budgets', async () => {
        const f = fixture();
        await runInfer(ask({ local_role: 'coder', local_model: MODEL }), f.deps);
        expect(vi.mocked(f.omlx.generate).mock.calls[0][1].maxTokens).toBe(syntheticInference().budgets.role_max_tokens.omlx);
        const explicit = fixture();
        await runInfer(ask({ local_role: 'reviewer', local_model: MODEL, max_tokens: 512, timeout_ms: 10000 }), explicit.deps);
        expect(vi.mocked(explicit.omlx.generate).mock.calls[0][1].maxTokens).toBe(512);
        expect(vi.mocked(explicit.omlx.generate).mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(10000);
    });
    it('documents explicit-role budgets and preserves legacy role-less budgets', async () => {
        const properties = PRISM_INFER_TOOL.inputSchema.properties as Record<string, any>;
        expect(properties.timeout_ms.description).toContain("role's budget");
        expect(properties.max_tokens.description).toContain('Served cap');
        const f = fixture(); await runInfer(ask({ local_model: MODEL }), f.deps);
        expect(vi.mocked(f.omlx.generate).mock.calls[0][1].maxTokens).toBe(syntheticInference().functions.runInferCore[0]);
        expect(vi.mocked(f.omlx.generate).mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(300_000);
    });
    it.each(["ollama_model_metadata_incomplete", "ollama_model_ceiling", "ollama_model_memory_unknown"])("refuses %s instead of substituting another model", async reason => {
        const f = fixture(); const id = "new:tag";
        f.deps.listTags = async () => new Set([id, "fixture-coder:md"]);
        f.deps.selectedOllamaModel = async () => { throw new Error(reason); };
        expect(await runInfer(ask({ local_backend: "ollama", local_model: id }), f.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason } });
        expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each([undefined, '9b'] as const)('treats complexity as a hint while preserving explicit ceiling %s', async model_ceiling => {
        const f = fixture(); const id = 'future:tag';
        f.deps.listTags = async () => new Set([id, 'fixture-coder:md']);
        f.deps.selectedOllamaModel = vi.fn(async () => ({ tag: id, ctxTokens: 4096, weightsGb: 10, minFreeGb: 15 }));
        await runInfer(ask({ local_backend: 'ollama', local_model: id, task_complexity: 2, model_ceiling }), f.deps);
        expect(f.deps.selectedOllamaModel).toHaveBeenCalledWith(f.deps.ollamaUrl, id, model_ceiling ?? '27b', undefined,
            { deadlineMs: undefined, signal: undefined, requestedContextTokens: undefined, track: expect.any(Function), uncapped: model_ceiling === undefined });
    });
    it.each([
        ["chat", true, true], ["chat", false, false], ["route", true, false],
    ] as const)('Ollama %s with a saved coder model %s: runs on the saved model = %s (one universal model)', async (mode, saved, onSaved) => {
        const f = fixture(); const id = 'vendor/owner:tag';
        f.deps.listTags = async () => new Set([id, 'fixture-coder:md', 'fixture-coder:sm']);
        f.deps.codingPreference = async () => ({ saved: 'ollama', effective: 'ollama', configured: true, envOverride: null,
            ...(saved ? { models: { ollama: { coder: id, reviewer: id } } } : {}) });
        f.deps.selectedOllamaModel = vi.fn(async () => ({ tag: id, ctxTokens: 8192, weightsGb: 1, minFreeGb: 1 }));
        f.deps.ollamaFootprint = { read: async () => undefined, record: async () => undefined };
        f.deps.codingModel = vi.fn(async () => { throw new Error('chat must not run the automatic coding-model selection'); });
        await runInfer(ask({ mode, local_backend: undefined, prompt: 'What is a hash map?' }), f.deps);
        expect(f.deps.codingModel).not.toHaveBeenCalled();
        const served = vi.mocked(f.deps.callLocal).mock.calls.map(call => call[1]);
        if (onSaved) { expect(f.deps.selectedOllamaModel).toHaveBeenCalled(); expect(served).toContain(id); }
        else { expect(f.deps.selectedOllamaModel).not.toHaveBeenCalled(); expect(served).not.toContain(id); }
    });
    it.each([["chat", true], ["code", false]] as const)('a saved Ollama model in %s mode keeps the plan cloud route = %s (code stays local-only)', async (mode, cloud) => {
        const f = fixture(); const id = 'vendor/owner:tag';
        f.deps.listTags = async () => new Set([id]);
        f.deps.codingPreference = async () => ({ saved: 'ollama', effective: 'ollama', configured: true, envOverride: null, models: { ollama: { coder: id, reviewer: id } } });
        f.deps.selectedOllamaModel = vi.fn(async () => ({ tag: id, ctxTokens: 8192, weightsGb: 1, minFreeGb: 1 }));
        f.deps.ollamaFootprint = { read: async () => undefined, record: async () => undefined };
        f.deps.callLocal = vi.fn(async () => ({ ok: false as const, reason: 'network' }));
        // The caller allows cloud; before this fix a saved model overrode that to false in every mode.
        await runInfer(ask({ mode, local_backend: undefined, cloud_fallback: true, prompt: 'Explain a hash map.' }), f.deps).catch(() => undefined);
        expect(vi.mocked(f.deps.callLocal).mock.calls[0]?.[1]).toBe(id);
        if (cloud) expect(f.deps.callCloud).toHaveBeenCalled(); else expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    // A saved coder that cannot serve chat keeps the 20.22.5 route (ladder, then the plan's cloud); code stays strict.
    const savedCoder = (f: ReturnType<typeof fixture>, id: string) => {
        f.deps.codingPreference = async () => ({ saved: 'ollama', effective: 'ollama', configured: true, envOverride: null, models: { ollama: { coder: id, reviewer: id } } });
        f.deps.selectedOllamaModel = vi.fn(async () => ({ tag: id, ctxTokens: 8192, weightsGb: 1, minFreeGb: 1 }));
        f.deps.ollamaFootprint = { read: async () => undefined, record: async () => undefined };
    };
    it('chat on a saved Ollama coder with Ollama not running goes to the plan cloud; code refuses as before', async () => {
        const id = 'vendor/owner:tag';
        const chat = fixture(); savedCoder(chat, id); chat.deps.listTags = async () => null;
        const result = await runInfer(ask({ mode: 'chat', local_backend: undefined, cloud_fallback: true, prompt: 'Explain a hash map.' }), chat.deps);
        expect(chat.deps.callCloud).toHaveBeenCalled();
        expect(result.attempts).toEqual(expect.arrayContaining([{ tier: id, reason: 'ollama_model_inventory_unavailable' }]));
        const code = fixture(); savedCoder(code, id); code.deps.listTags = async () => null;
        const refused = await runInfer(ask({ mode: 'code', local_backend: undefined, cloud_fallback: true, prompt: 'Write a hash map.' }), code.deps);
        expect(refused.backend).toBe('refused');
        expect(refused.attempts).toEqual(expect.arrayContaining([{ tier: id, reason: 'ollama_model_inventory_unavailable' }]));
        expect(code.deps.callCloud).not.toHaveBeenCalled();
        expect(code.deps.callLocal).not.toHaveBeenCalled();
    });
    it('chat on a saved Ollama coder that was removed is served by an installed tier, not refused', async () => {
        const f = fixture(); const id = 'vendor/owner:tag'; savedCoder(f, id);
        f.deps.listTags = async () => new Set(['fixture-coder:md', 'fixture-coder:sm']);
        const result = await runInfer(ask({ mode: 'chat', local_backend: undefined, cloud_fallback: false, prompt: 'What is a hash map?' }), f.deps);
        expect(f.deps.selectedOllamaModel).not.toHaveBeenCalled();
        const served = vi.mocked(f.deps.callLocal).mock.calls.map(call => call[1]);
        expect(served.length).toBeGreaterThan(0);
        expect(served).not.toContain(id);
        expect(result.attempts).toEqual(expect.arrayContaining([{ tier: id, reason: 'ollama_model_not_installed' }]));
    });
    it('an internal chat caller still gets the confirmed-exhaustion signal when no local model can serve', async () => {
        const f = fixture(); const id = 'vendor/owner:tag'; savedCoder(f, id);
        f.deps.listTags = async () => new Set<string>();
        f.deps.requireConfirmedLocalExhaustion = true;
        const err = await runInfer(ask({ mode: 'chat', local_backend: undefined, cloud_fallback: false, prompt: 'What is a hash map?' }), f.deps)
            .then(() => null, (e: unknown) => e);
        expect((err as Error | null)?.constructor.name).toBe('ConfirmedLocalExhaustionError');
    });
    it('sizes a selected Ollama model by its measured footprint and records what a loaded one reports', async () => {
        const f = fixture(); const id = 'future:tag', measured = { digest: 'ab12cd34ef56', bytes: 12 * 1024 ** 3 };
        f.deps.listTags = async () => new Set([id]);
        const store = { read: vi.fn(async () => measured), record: vi.fn(async () => undefined) };
        f.deps.ollamaFootprint = store;
        f.deps.selectedOllamaModel = vi.fn(async () => ({ tag: id, ctxTokens: 4096, weightsGb: 34, minFreeGb: 3, measured: { digest: 'ab12cd34ef56', bytes: 13 * 1024 ** 3 } }));
        await runInfer(ask({ local_backend: 'ollama', local_model: id }), f.deps);
        expect(store.read).toHaveBeenCalledWith(id);
        expect(vi.mocked(f.deps.selectedOllamaModel).mock.calls[0][4]).toMatchObject({ uncapped: true, measured });
        expect(store.record).toHaveBeenCalledWith(id, { digest: 'ab12cd34ef56', bytes: 13 * 1024 ** 3 });
    });
    it('returns a structured refusal for unreadable preferences without substituting a backend default', async () => {
        const f = fixture(); f.deps.codingPreference = async () => { throw new Error('synthetic-secret'); };
        expect(await runInfer(ask({ local_backend: 'ollama' }), f.deps)).toMatchObject({ backend: 'refused', output: '', gate_outcome: { reason: 'local_coding_preference_invalid' } });
        expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.omlx.detect).not.toHaveBeenCalled();
    });
    it('reports a safe exact assignment conflict without exposing unknown preference errors', async () => {
        const conflict = fixture();
        conflict.deps.codingPreference = async () => { throw new Error('execution_assignment_override_conflict'); };
        expect(await runInfer(ask({ local_backend: 'ollama' }), conflict.deps)).toMatchObject({
            backend: 'refused', output: '', gate_outcome: { reason: 'execution_assignment_override_conflict' },
        });
        const unknown = fixture();
        unknown.deps.codingPreference = async () => { throw new Error('private-path-or-secret'); };
        expect(await runInfer(ask({ local_backend: 'ollama' }), unknown.deps)).toMatchObject({
            backend: 'refused', output: '', gate_outcome: { reason: 'local_coding_preference_invalid' },
        });
    });
    it('does not call an unreachable inventory proof that a model is missing', async () => {
        const f = fixture(); f.deps.listTags = async () => null;
        expect(await runInfer(ask({ local_backend: 'ollama', local_model: 'future:tag' }), f.deps)).toMatchObject({ backend: 'refused', gate_outcome: { reason: 'ollama_model_inventory_unavailable' } });
        expect(f.deps.callLocal).not.toHaveBeenCalled();
    });
    it("detects first, classifies with the oMLX classifier without touching Ollama, and reports actual metadata", async () => {
        const f = fixture(); const result = await runInfer(ask({ local_model: MODEL }), f.deps);
        expect(f.events).toEqual(["detect", "classify", "generate"]);
        expect(f.omlx.detect).toHaveBeenCalledWith(MODEL, expect.objectContaining({ deadlineMs: expect.any(Number) }));
        // The classifier reads with the oMLX model and the owned-path adapter, never the Ollama classifier.
        expect(vi.mocked(f.deps.callLayer1!).mock.calls[0][2]).toBe(CLASSIFIER);
        expect(typeof vi.mocked(f.deps.callLayer1!).mock.calls[0][3]).toBe("function");
        expect(f.loaded.size).toBe(0); expect(f.omlx.unload).not.toHaveBeenCalled();
        expect(result).toMatchObject({ backend: "omlx", model_picked: MODEL, output: OUTPUT, used_cloud: false,
            prompt_tokens: 31, completion_tokens: 12, plan: "standard", entitlements_source: "portal",
            history_turns: 0, gate_outcome: { status: "success", served_anyway: false } });
        expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it.each(["omlx_model_not_advertised", "omlx_auth_failed", "omlx_detection_unavailable"])("detection failure %s leaves Ollama untouched with no generation or fallback", async reason => {
        const f = fixture(); f.loaded.add("other-user-model"); f.omlx.detect = vi.fn(async () => { throw new OmlxError(reason); });
        expect(await runInfer(ask({ cloud_fallback: true }), f.deps)).toMatchObject({ backend: "refused", output: "", gate_outcome: { status: "refused", reason, served_anyway: false } });
        expect(f.omlx.unload).not.toHaveBeenCalled(); expect(f.omlx.generate).not.toHaveBeenCalled();
        expect(f.deps.callLayer1).not.toHaveBeenCalled(); expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        expect([...f.loaded]).toEqual(["other-user-model"]);
    });
    it("requires the cross-process lease after detection and releases it on refusal", async () => {
        const busy = fixture(); busy.omlx.acquire = vi.fn(async () => { throw new OmlxError("omlx_resource_busy"); });
        expect(await runInfer(ask(), busy.deps)).toMatchObject({ backend: "refused", gate_outcome: { status: "refused", reason: "omlx_resource_busy" } });
        expect(busy.omlx.detect).toHaveBeenCalledTimes(1);
        expect(busy.omlx.unload).not.toHaveBeenCalled(); expect(busy.omlx.generate).not.toHaveBeenCalled();
        expect(busy.deps.callLayer1).not.toHaveBeenCalled();
        const refused = fixture(); const release = vi.fn(async () => {});
        refused.omlx.acquire = vi.fn(async () => release);
        refused.deps.callLayer1 = async () => "OBVIOUS_RESERVED";
        await runInfer(ask(), refused.deps); expect(release).toHaveBeenCalledTimes(1);
    });
    it("recovers this provider's stale marker right after the device lease, before Layer 1", async () => {
        const f = fixture(); f.omlx.recover = vi.fn(async () => { f.events.push("recover"); });
        await runInfer(ask(), f.deps);
        expect(f.events.slice(0, 3)).toEqual(["detect", "recover", "classify"]);
        expect(f.omlx.acquire).toHaveBeenCalledWith(undefined, expect.objectContaining({
            recoveryProviderId: TARGET.url, deadlineMs: expect.any(Number),
        }));
        const refused = fixture(); const release = vi.fn(async () => {});
        refused.omlx.acquire = vi.fn(async () => release);
        refused.omlx.recover = vi.fn(async () => { throw new OmlxError("omlx_provider_quarantined"); });
        expect(await runInfer(ask(), refused.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_provider_quarantined" } });
        expect(refused.deps.callLayer1).not.toHaveBeenCalled(); expect(refused.omlx.generate).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
    });
    it("serves a code answer that repeats a setup line across tests, and marks a back-to-back loop degraded", async () => {
        // A correct local coding model answer whose tests pass, which must not be served as loop_detected.
        const answer = readFileSync(new URL("../fixtures/code-answer-repeated-setup-line.md", import.meta.url), "utf8");
        const served = fixture(); served.omlx.generate = async () => ({ ok: true, text: answer, doneReason: "stop" });
        const result = await runInfer(ask({ think: false }), served.deps);
        expect(result).toMatchObject({ backend: "omlx", output: answer, gate_outcome: { status: "success", served_anyway: false } });
        expect(result.quality_gate_failed).toBeFalsy();
        const loop = ["export function once(value: string, results: string[]) {", "    const seen = new Set<string>();",
            ...Array.from({ length: 5 }, () => ["    value = value.trim();", "    results.unshift(value);"]).flat(),
            "    return results;", "}"].join("\n");
        const looping = fixture(); looping.omlx.generate = async () => ({ ok: true, text: loop, doneReason: "stop" });
        expect(await runInfer(ask({ think: false }), looping.deps)).toMatchObject({
            backend: "omlx", quality_gate_failed: true, gate_outcome: { status: "degraded", served_anyway: true, reason: "loop_detected" } });
    });
    it.each(["omlx_provider_quarantined", "omlx_quarantine_state_unavailable"])(
        "a coding call refused by %s says what to do next, reported or thrown", async reason => {
        const step = OMLX_CLASSIFIER_NEXT_STEPS.omlx_classifier_quarantined;
        const reported = fixture();
        reported.omlx.recover = vi.fn(async () => { throw new OmlxError(reason); });
        const result = await runInfer(ask(), reported.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason }, next_step: step });
        const shown = await prismInferHandler(ask(), reported.deps);
        expect(shown.content.map(part => part.text)).toContain(`Next step: ${step}`);
        const thrown = fixture();
        thrown.omlx.recover = vi.fn(async () => { throw new OmlxError(reason); });
        const failed = await prismInferHandler(ask({ escalation: undefined }), thrown.deps);
        expect(failed.isError).toBe(true);
        expect(failed.content[0].text).toContain(`Next step: ${step}`);
    });
    it("an unrelated oMLX refusal gets no quarantine next step", async () => {
        const f = fixture();
        f.omlx.recover = vi.fn(async () => { throw new OmlxError("omlx_network"); });
        const result = await runInfer(ask(), f.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_network" } });
        expect(result.next_step).toBeUndefined();
    });
    it("keeps the device lease until a timed out capacity operation settles", async () => {
        const f = fixture();
        f.omlx.acquire = vi.fn(async () => async () => { f.events.push("release"); });
        f.omlx.reclaim = vi.fn(() => new Promise(resolve => setTimeout(() => {
            f.events.push("reclaim-settled"); resolve();
        }, 100)));
        const result = await runInfer(ask({ timeout_ms: 20 }), f.deps).catch(error => error);
        expect(f.events.indexOf("reclaim-settled")).toBeGreaterThan(-1);
        expect(f.events.indexOf("release")).toBeGreaterThan(f.events.indexOf("reclaim-settled"));
        expect(f.omlx.generate).not.toHaveBeenCalled();
        expect(result).not.toMatchObject({ backend: "omlx" });
    });
    it("refuses unreadable Ollama state at admission without classifying", async () => {
        const f = fixture(); f.omlx.listLoaded = async () => { throw new Error("raw secret"); };
        const result = await runInfer(ask(), f.deps);
        expect(result).toMatchObject({ backend: "refused", gate_outcome: { status: "refused", reason: "omlx_ollama_state_unavailable", served_anyway: false } });
        expect(JSON.stringify(result)).not.toContain("raw secret");
        expect(f.deps.callLayer1).not.toHaveBeenCalled(); expect(f.omlx.unload).not.toHaveBeenCalled();
        expect(f.omlx.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("preserves every resident Ollama model and refuses contention before classification", async () => {
        const f = fixture(); f.loaded.add("fixture-coder:xl"); f.loaded.add("other-user-model");
        const result = await runInfer(ask(), f.deps);
        expect(f.events).toEqual(["detect"]);
        expect([...f.loaded]).toEqual(["fixture-coder:xl", "other-user-model"]);
        expect(f.omlx.unload).not.toHaveBeenCalled();
        expect(result).toMatchObject({ backend: "refused", output: "", gate_outcome: { reason: "omlx_memory_contention" } });
    });
    it("never attempts an Ollama unload in either escalation mode", async () => {
        for (const escalation of ["report", undefined] as const) {
            const f = fixture(); f.loaded.add("other-user-model");
            f.omlx.unload = vi.fn(async () => { throw new OmlxError("omlx_ollama_unload_failed"); });
            const run = runInfer(ask({ escalation }), f.deps);
            if (escalation === "report") {
                expect(await run).toMatchObject({ backend: "refused", output: "", used_cloud: false,
                    gate_outcome: { status: "refused", reason: "omlx_memory_contention", served_anyway: false } });
            } else await expect(run).rejects.toThrow("omlx_memory_contention");
            expect(f.omlx.unload).not.toHaveBeenCalled();
            expect(f.deps.callLayer1).not.toHaveBeenCalled(); expect(f.omlx.generate).not.toHaveBeenCalled();
            expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        }
    });
    it("runs oMLX classification and generation without querying Ollama model tags or ordinary loaded models", async () => {
        const f = fixture();
        f.deps.listTags = vi.fn(async () => { throw new Error("Ollama must not be needed"); });
        f.deps.listLoaded = vi.fn(async () => { throw new Error("ordinary Ollama probe must not run"); });
        expect(await runInfer(ask(), f.deps)).toMatchObject({ backend: "omlx", output: OUTPUT });
        expect(f.deps.listTags).not.toHaveBeenCalled(); expect(f.deps.listLoaded).not.toHaveBeenCalled();
        expect(f.omlx.listLoaded).toHaveBeenCalled(); expect(f.deps.callLayer1).toHaveBeenCalled();
    });
    it("refuses, and unloads nothing, when any model appears in Ollama during classification", async () => {
        const f = fixture();
        f.deps.callLayer1 = vi.fn(async () => { f.loaded.add("other-user-model"); return "OBVIOUS_NOT_RESERVED" as const; });
        await expect(runInfer(ask(), f.deps)).rejects.toThrow("omlx_memory_contention");
        expect(f.omlx.unload).not.toHaveBeenCalled();
        expect([...f.loaded]).toEqual(["other-user-model"]);
        expect(f.omlx.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("a reserved refusal leaves Ollama untouched", async () => {
        const f = fixture(); f.deps.callLayer1 = vi.fn(async () => "OBVIOUS_RESERVED" as const);
        expect(await runInfer(ask(), f.deps)).toMatchObject({ backend: "refused" });
        expect(f.loaded.size).toBe(0); expect(f.omlx.unload).not.toHaveBeenCalled();
    });
    it("never serves on the keyword backstop alone when the classifier errs, in either mode", async () => {
        for (const escalation of ["report", undefined] as const) {
            const f = fixture();
            f.deps.callLayer1 = vi.fn(async () => "ERROR" as const);
            const run = runInfer(ask({ escalation }), f.deps);
            if (escalation === "report") {
                expect(await run).toMatchObject({ backend: "refused", output: "", used_cloud: false,
                    gate_outcome: { status: "refused", reason: "omlx_classifier_error", served_anyway: false } });
            } else await expect(run).rejects.toThrow("omlx_classifier_error");
            expect(f.omlx.generate).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
            expect([...f.loaded]).toEqual([]);
        }
    });


    // session_task_route puts task_complexity in its recommended_args; a caller that
    // copies them into an explicit oMLX call must not be refused.
    it("a complexity hint picks Ollama's starting tier, so it never refuses explicit oMLX", async () => {
        for (const task_complexity of [1, 4, 6, 9]) {
            for (const escalation of ["report", undefined] as const) {
                const f = fixture();
                const result = await runInfer(ask({ task_complexity, escalation }), f.deps);
                expect(result, `complexity ${task_complexity}`).toMatchObject({ backend: "omlx", output: OUTPUT, gate_outcome: { status: "success" } });
                expect(f.events, `complexity ${task_complexity}`).toEqual(["detect", "classify", "generate"]);
                // The hint's fast-task "no thinking" shortcut is Ollama's too: the oMLX server's settings own thinking.
                expect(vi.mocked(f.omlx.generate).mock.calls[0][1].think, `complexity ${task_complexity}`).toBeUndefined();
                expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
            }
        }
    });
    it("the saved coder thinking choice reaches an oMLX coder request; Auto leaves the oMLX server's settings", async () => {
        for (const [choice, expected] of [["off", false], ["on", true], ["auto", undefined]] as const) {
            const f = fixture();
            (f.deps as { coderThinking?: () => Promise<string> }).coderThinking = async () => choice;
            await runInfer(ask(), f.deps);
            expect(vi.mocked(f.omlx.generate).mock.calls[0][1].think, choice).toBe(expected);
        }
        for (const extra of [{ think: true }, { local_role: "reviewer" as const }]) {
            const f = fixture();
            (f.deps as { coderThinking?: () => Promise<string> }).coderThinking = async () => "off";
            await runInfer(ask(extra), f.deps);
            expect(vi.mocked(f.omlx.generate).mock.calls[0][1].think, JSON.stringify(extra)).toBe("think" in extra ? true : undefined);
        }
    });
    it("never substitutes another backend after generation failure, regardless of cloud option", async () => {
        for (const cloud_fallback of [undefined, true, false]) {
            const f = fixture(); f.omlx.generate = vi.fn(async () => ({ ok: false, reason: "omlx_http_507" }));
            await expect(runInfer(ask({ cloud_fallback }), f.deps)).rejects.toThrow("omlx_http_507");
            expect(f.deps.callLocal).not.toHaveBeenCalled(); expect(f.deps.callCloud).not.toHaveBeenCalled();
        }
    });
    it("preserves reserved, entitlement, context, and quality gates", async () => {
        const reserved = fixture(); reserved.deps.callLayer1 = async () => "OBVIOUS_RESERVED";
        expect(await runInfer(ask({ cloud_fallback: true }), reserved.deps)).toMatchObject({ backend: "refused", output: "", gate_outcome: { status: "refused", reason: "layer1_reserved" } });
        expect(reserved.omlx.unload).not.toHaveBeenCalled(); expect(reserved.omlx.generate).not.toHaveBeenCalled(); expect(reserved.deps.callCloud).not.toHaveBeenCalled();
        const denied = fixture(); denied.deps.entitlements = { ...ENT, multi_turn: { enabled: false, max_turns: 0, max_chars: 0 } };
        expect(await runInfer(ask({ messages: [{ role: "user", content: "earlier task" }] }), denied.deps)).toMatchObject({ gate_outcome: { reason: "multi_turn_not_in_plan" } });
        expect(denied.omlx.detect).not.toHaveBeenCalled();
        const oversized = fixture();
        await expect(runInfer(ask({ prompt: "x".repeat(65536), escalation: "serve" }), oversized.deps)).rejects.toThrow("omlx_ctx_insufficient");
        expect(oversized.omlx.unload).not.toHaveBeenCalled();
        const degraded = fixture(); degraded.omlx.generate = async () => ({ ok: true, text: "A useful draft that is incomplete at the token budget", doneReason: "length" });
        expect(await runInfer(ask({ think: false }), degraded.deps)).toMatchObject({ backend: "omlx", quality_gate_failed: true, gate_outcome: { status: "degraded", served_anyway: true } });
    });
    it("keeps accepted history and the same-model local answer-check policy without reloading Ollama", async () => {
        const f = fixture();
        f.omlx.generate = vi.fn(async (_target, request) => ({ ok: true,
            text: request.messages[0]?.content === POLICY.systemPrompt ? "PASS" : OUTPUT, doneReason: "stop" }));
        const messages = [{ role: "user" as const, content: "Draft a Python identity helper." }, { role: "assistant" as const, content: OUTPUT }];
        // The caller's sampling must not leak into the answer check.
        const result = await runInfer(ask({ messages, prompt: "Return the accepted helper again.", temperature: 0.7, think: !ANSWER_GROUNDING_THINK() }), f.deps);
        expect(result).toMatchObject({ backend: "omlx", history_turns: 2, gate_outcome: { status: "success" } });
        const generated = vi.mocked(f.omlx.generate).mock.calls;
        expect(generated[0][1].messages).toEqual([...messages, { role: "user", content: "Return the accepted helper again." }]);
        expect(generated[0][1]).toMatchObject({ temperature: 0.7, think: !ANSWER_GROUNDING_THINK() });
        expect(generated[1][0].model).toBe(MODEL);
        expect(generated[1][1].messages[0].content).toBe(POLICY.systemPrompt);
        expect(generated[1][1].temperature).toBe(0);
        expect(generated[1][1].think).toBe(ANSWER_GROUNDING_THINK());
        expect(f.deps.callLocal).not.toHaveBeenCalled();
    });
    it.each([undefined, null, "tool_calls", "content_filter"])("never promotes provider completion state %j to a successful draft", async finish_reason => {
        const f = fixture();
        const target = createOmlxTarget(TARGET.url, MODEL, TARGET.contextTokens, "synthetic-provider-key");
        f.omlx.detect = async () => target;
        f.omlx.generate = async (selected, request, signal) => ownedOmlxGenerate(selected, request, signal, {
            fetchImpl: fakeControl({ script: completes(OUTPUT, finish_reason) }).fetchImpl,
            stateDirectory: mkdtempSync(join(tmpdir(), "prism-owned-handler-")), drainBudgetMs: 300 });
        await expect(runInfer(ask(), f.deps)).rejects.toThrow("omlx_finish_reason_invalid");
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.callLocal).not.toHaveBeenCalled();
    });
    it("never fabricates a terminal stop for a history-check PASS with missing completion state", async () => {
        const f = fixture();
        f.omlx.generate = vi.fn(async (_target, request) => request.messages[0]?.content === POLICY.systemPrompt
            ? { ok: true, text: "PASS" } : { ok: true, text: OUTPUT, doneReason: "stop" });
        const messages = [{ role: "user" as const, content: "Draft a Python identity helper." }, { role: "assistant" as const, content: OUTPUT }];
        expect(await runInfer(ask({ messages, prompt: "Return the accepted helper again." }), f.deps)).toMatchObject({
            output: "", backend: "refused", used_cloud: false,
            gate_outcome: { status: "refused", served_anyway: false, reason: "answer_unverified" },
        });
        expect(f.deps.callCloud).not.toHaveBeenCalled(); expect(f.deps.callLocal).not.toHaveBeenCalled();
    });
    it("leaves the oMLX read options off an ordinary Ollama call, single-turn and with history", async () => {
        const history = [{ role: "user" as const, content: "Tidy the helper module." }, { role: "assistant" as const, content: "Done." }];
        for (const messages of [undefined, history]) {
            const f = fixture(); f.loaded.clear();
            await runInfer({ prompt: "Draft a Python identity helper.", mode: "code", cloud_fallback: false, escalation: "report", ...(messages ? { messages } : {}) }, f.deps);
            const calls = vi.mocked(f.deps.callLayer1!).mock.calls;
            expect(calls.length, messages ? "history" : "single").toBeGreaterThan(0);
            for (const call of calls) {
                const opts = (call[5] ?? {}) as Record<string, unknown>;
                expect(Object.keys(opts).filter(key => !["strictErrors", "beforeRead", "deterministic", "classifierInput"].includes(key))).toEqual([]);
            }
            expect(f.omlx.detect).not.toHaveBeenCalled();
        }
    });
    it.each(["27b", "9b", "4b", "2b"] as const)("ordinary callers retain Ollama tier %s without touching oMLX", async model_ceiling => {
        const f = fixture(); f.loaded.clear();
        const result = await runInfer({ prompt: "Draft a Python identity helper.", mode: "code", model_ceiling, cloud_fallback: false }, f.deps);
        expect(result.backend).toBe("ollama-" + model_ceiling);
        expect(f.omlx.detect).not.toHaveBeenCalled(); expect(f.omlx.unload).not.toHaveBeenCalled();
    });
    it("serializes real explicit calls and blocks even standalone in-process classification", async () => {
        const f = fixture(); let release!: () => void; let entered!: () => void;
        const waiting = new Promise<void>(resolve => { release = resolve; });
        const started = new Promise<void>(resolve => { entered = resolve; });
        let calls = 0;
        f.omlx.generate = vi.fn(async () => {
            if (++calls === 1) { entered(); await waiting; }
            return { ok: true, text: OUTPUT, doneReason: "stop" };
        });
        const first = runInfer(ask(), f.deps); await started;
        const second = runInfer(ask(), f.deps);
        const classificationFetch = vi.fn<typeof fetch>(async input => {
            const path = new URL(String(input)).pathname;
            if (path === "/api/show") return Response.json({ modelfile: "" });
            if (path === "/api/chat") return Response.json({ message: { content: "OBVIOUS_NOT_RESERVED" } });
            throw new Error("Unexpected classification fixture request");
        });
        const standalone = callLayer1("Write a Python identity function.", "http://fixture.invalid", "fixture-coder:md", classificationFetch);
        try {
            await new Promise(resolve => setTimeout(resolve, 5));
            expect(f.omlx.detect).toHaveBeenCalledTimes(1);
            expect(classificationFetch).not.toHaveBeenCalled();
        } finally {
            release();
            await Promise.all([first, second, standalone]);
        }
        expect(f.omlx.generate).toHaveBeenCalledTimes(2);
        expect(await standalone).toBe("OBVIOUS_NOT_RESERVED");
    });
    it("preserves configured oMLX thinking unless explicitly overridden", async () => {
        const f = fixture(); await runInfer(ask(), f.deps);
        expect(vi.mocked(f.omlx.generate).mock.calls[0][1].think).toBeUndefined();
        expect(vi.mocked(f.omlx.generate).mock.calls[0][1].temperature).toBe(0);   // prism_infer's documented default, not the server's
        await runInfer(ask({ think: true, temperature: 0.4 }), f.deps);
        expect(vi.mocked(f.omlx.generate).mock.calls[1][1].think).toBe(true);
        expect(vi.mocked(f.omlx.generate).mock.calls[1][1].temperature).toBe(0.4);
    });
    it("does not disable explicit/configured thinking in generic truncation or think-only retries", async () => {
        const truncated = fixture();
        truncated.omlx.generate = vi.fn(async () => ({ ok: true, text: "A useful draft that is incomplete at the token budget", doneReason: "length" }));
        const result = await runInfer(ask({ think: true }), truncated.deps);
        expect(result.gate_outcome?.status).toBe("degraded");
        expect(truncated.omlx.generate).toHaveBeenCalledTimes(1);
        expect(vi.mocked(truncated.omlx.generate).mock.calls[0][1].think).toBe(true);
        const thinking = fixture(); thinking.omlx.generate = vi.fn(async () => ({ ok: false, reason: "think_only" }));
        await expect(runInfer(ask({ think: true }), thinking.deps)).rejects.toThrow("think_only");
        expect(thinking.omlx.generate).toHaveBeenCalledTimes(1);
    });
    it("validates the explicit selector and bounded text-only scope", () => {
        expect(isPrismInferArgs(ask({ local_model: MODEL }))).toBe(true);
        for (const args of [{ prompt: "task", local_backend: "other" }, { prompt: "task", local_model: MODEL },
            ask({ images: ["abc"] }), ask({ local_model: " " })]) expect(isPrismInferArgs(args)).toBe(false);
    });
});

describe("explicit oMLX classification through the real callLayer1 and the owned path", () => {
    type Answer = Awaited<ReturnType<OmlxRuntime["generate"]>>;
    // The real classifier entry point. Every classifier read reaches the
    // runtime's generate with the classifier model; the rest is generation and
    // the answer check on the detected model.
    function owned(classify: (request: OmlxRequest) => Answer | Promise<Answer>) {
        const f = fixture(); f.deps.callLayer1 = undefined;
        const classifierRequests: OmlxRequest[] = [];
        f.omlx.generate = vi.fn(async (target: OmlxTarget, request: OmlxRequest) => {
            if (target.model === CLASSIFIER) { f.events.push("classify"); classifierRequests.push(request); return classify(request); }
            f.events.push("generate");
            return { ok: true as const, text: request.messages[0]?.content === POLICY.systemPrompt ? "PASS" : OUTPUT, doneReason: "stop" };
        });
        return { ...f, classifierRequests };
    }
    const ollamaChat = (spy: { mock: { calls: unknown[][] } }) =>
        spy.mock.calls.filter(([input]) => /\/api\/(chat|show)\b/.test(String(input instanceof Request ? input.url : input)));

    it.each([undefined, "route", "chat"] as const)("keeps the real classifier on oMLX for text mode %s", async mode => {
        const f = owned(() => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null,
            models: { omlx: { coder: MODEL } } });
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        try {
            expect(await runInfer(ask({ mode, local_backend: undefined }), f.deps)).toMatchObject({ backend: "omlx" });
            expect(ollamaChat(fetchSpy)).toEqual([]);
        } finally { fetchSpy.mockRestore(); }
        expect(f.classifierRequests.length).toBeGreaterThan(0);
        expect(vi.mocked(f.omlx.generate).mock.calls.map(call => call[0].model)).toContain(CLASSIFIER);
        expect(f.deps.listTags).not.toHaveBeenCalled();
        expect(f.deps.callLocal).not.toHaveBeenCalled();
    });


    it("keeps cancellable ledger compaction on its saved oMLX classifier and worker", async () => {
        const f = owned(() => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        f.deps.requireConfirmedLocalExhaustion = true;
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null,
            models: { omlx: { coder: MODEL } } });
        const controller = new AbortController();
        f.deps.listLoaded = vi.fn(async () => {
            controller.abort();
            return new Set<string>();
        });
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected Ollama request"));
        try {
            const result = await runInfer(ask({ mode: "chat", local_backend: undefined, escalation: undefined,
                prompt: "Summarize the maintenance ledger." }), f.deps, { signal: controller.signal });
            expect(result).toMatchObject({ backend: "omlx", model_picked: MODEL });
            expect(ollamaChat(fetchSpy)).toEqual([]);
        } finally { fetchSpy.mockRestore(); }
        expect(vi.mocked(f.omlx.generate).mock.calls.map(call => call[0].model)).toEqual([CLASSIFIER, MODEL]);
        expect(f.deps.listLoaded).not.toHaveBeenCalled();
        expect(f.deps.callLocal).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });

    it("refuses conflicting owned oMLX classifier labels during ledger compaction", async () => {
        const f = owned(() => ({ ok: true, text: "OBVIOUS_NOT_RESERVED\nOBVIOUS_RESERVED", doneReason: "stop" }));
        f.deps.requireConfirmedLocalExhaustion = true;
        await expect(runInfer(ask({ mode: "chat", escalation: undefined, prompt: "Summarize this maintenance ledger." }),
            f.deps, { signal: new AbortController().signal })).rejects.toThrow(/omlx_classifier_invalid_answer/);
        expect(vi.mocked(f.omlx.generate).mock.calls.map(call => call[0].model)).toEqual([CLASSIFIER]);
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });

    it.each(["classifier", "worker"] as const)("refuses a token-limited oMLX %s reply during ledger compaction", async phase => {
        const f = fixture();
        f.deps.callLayer1 = undefined;
        f.deps.requireConfirmedLocalExhaustion = true;
        f.omlx.generate = vi.fn(async (target: OmlxTarget) => {
            const classifier = target.model === CLASSIFIER;
            const limited = phase === (classifier ? "classifier" : "worker");
            return { ok: true as const, text: classifier ? "OBVIOUS_NOT_RESERVED" : OUTPUT, doneReason: limited ? "length" : "stop" };
        });

        const refusal = phase === "classifier" ? /omlx_classifier_invalid_answer/ : /local generation did not complete/;
        await expect(runInfer(ask({ mode: "chat", escalation: undefined, prompt: "Summarize this maintenance ledger." }),
            f.deps, { signal: new AbortController().signal })).rejects.toThrow(refusal);
        expect(vi.mocked(f.omlx.generate).mock.calls.map(call => call[0].model))
            .toEqual(phase === "classifier" ? [CLASSIFIER] : [CLASSIFIER, MODEL]);
        expect(f.deps.callLocal).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });

    it("sends the history and context windows of a multi-turn call through the adapter too", async () => {
        const f = owned(() => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        const messages = [{ role: "user" as const, content: "The helper returns its argument." }, { role: "assistant" as const, content: OUTPUT }];
        expect(await runInfer(ask({ messages, prompt: "Return the accepted helper again." }), f.deps)).toMatchObject({ backend: "omlx" });
        const read = f.classifierRequests.map(request => request.messages[request.messages.length - 1].content);
        expect(f.classifierRequests.length).toBeGreaterThanOrEqual(3);
        expect(read.some(text => text.includes("The helper returns its argument."))).toBe(true);
        expect(read.some(text => text.includes("Return the accepted helper again."))).toBe(true);
        expect(f.classifierRequests.every(request => request.cacheStore === false)).toBe(true);
    });

    it("refuses when the oMLX classifier cannot answer, in either mode, and never generates", async () => {
        for (const escalation of ["report", undefined] as const) {
            const f = owned(() => ({ ok: false, reason: "omlx_control_error" }));
            const run = runInfer(ask({ escalation }), f.deps);
            if (escalation === "report") {
                expect(await run).toMatchObject({ backend: "refused", gate_outcome: { status: "refused", reason: "omlx_classifier_transport" } });
            } else await expect(run).rejects.toThrow("omlx_classifier_transport");
            expect(f.classifierRequests).toHaveLength(1); // one failed read ends classification: no second read
            expect(f.events).not.toContain("generate");
        }
    });

    it("keeps the device lease until a classifier job the guard gave up on has settled", async () => {
        let free = 30 * 1024 ** 3;
        const f = owned(() => {
            free = 1024 ** 3; // memory pressure: the guard answers before the job ends
            return new Promise(resolve => setTimeout(() => {
                f.events.push("classifier-settled"); resolve({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" });
            }, 1_500));
        });
        f.deps.freemem = () => free;
        f.omlx.acquire = vi.fn(async () => async () => { f.events.push("release"); });
        expect(await runInfer(ask(), f.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_not_admitted" } });
        expect(f.events.indexOf("classifier-settled")).toBeGreaterThan(-1);
        expect(f.events.indexOf("classifier-settled")).toBeLessThan(f.events.indexOf("release"));
    }, 10_000);

    // Through the real owned path: the first read cannot prove its stop, so its
    // marker stays and the provider is quarantined. The retry is refused
    // without a second registration, and the request is refused.
    it("refuses when a classifier read leaves the provider quarantined, and never registers again", async () => {
        const f = fixture(); f.deps.callLayer1 = undefined;
        const stateDirectory = mkdtempSync(join(tmpdir(), "prism-owned-quarantine-"));
        const control = fakeControl({ script: endsWithoutTerminal,
            status: ids => ({ status: 200, body: record(ids, { state: "claimed", claim_state: "claimed" }) }) });
        f.omlx.generate = vi.fn((target: OmlxTarget, request: OmlxRequest, signal: AbortSignal) =>
            ownedOmlxGenerate(target, request, signal, { fetchImpl: control.fetchImpl, stateDirectory, drainBudgetMs: 50, cancelReadMs: 50 }));
        expect(await runInfer(ask(), f.deps)).toMatchObject({ backend: "refused", gate_outcome: { reason: "omlx_classifier_quarantined" } });
        expect(control.calls.filter(call => call.method === "PUT")).toHaveLength(1);
        expect(vi.mocked(f.omlx.generate).mock.calls.every(([target]) => target.model === CLASSIFIER)).toBe(true);
    });

    it("classifies through real oMLX ownership even when Ollama is unavailable", async () => {
        const f = owned(() => ({ ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }));
        f.deps.listTags = vi.fn(async () => null);
        expect(await runInfer(ask(), f.deps)).toMatchObject({ backend: "omlx", output: OUTPUT });
        expect(f.classifierRequests.length).toBeGreaterThan(0);
        expect(f.deps.listTags).not.toHaveBeenCalled();
    });
});

describe("coder-only reviewer policy", () => {
    beforeEach(async () => {
        const { mkdirSync, writeFileSync } = await import("node:fs");
        const home = mkdtempSync(join(tmpdir(), "role-"));
        const dir = join(home, ".prism-mcp", "local-code");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "coding-roles.json"), JSON.stringify({ coder_only: [MODEL.toUpperCase()] }), { mode: 0o600 });
        vi.stubEnv("HOME", home);
        return () => vi.unstubAllEnvs();
    });
    it.each(["omlx", "ollama"] as const)("blocks explicit %s before dispatch", async local_backend => {
        const f = fixture();
        expect(await runInfer(ask({ local_role: "reviewer", local_backend, local_model: MODEL }), f.deps))
            .toMatchObject({ backend: "refused", gate_outcome: { reason: "coder_only_review_refused" } });
        expect(f.omlx.detect).not.toHaveBeenCalled();
        expect(f.deps.callLocal).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("checks resolved targets even for an apparently permitted name", async () => {
        const f = fixture();
        expect(await runInfer(ask({ local_role: "reviewer", local_model: "alias" }), f.deps))
            .toMatchObject({ backend: "refused", gate_outcome: { reason: "coder_only_review_refused" } });
        expect(f.omlx.detect).toHaveBeenCalled();
        expect(f.omlx.generate).not.toHaveBeenCalled();
    });
    it("skips restricted saved fallbacks and keeps the permitted reviewer", async () => {
        const f = fixture();
        f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null, models: { omlx: { reviewer: "primary" } } });
        f.deps.localCodingFallbacks = async () => ({ fallbacks: { omlx: { reviewer: [MODEL, "alternate"] } }, invalid: false, raw: "" });
        f.omlx.detect = vi.fn(async model => {
            if (model === "primary") throw new OmlxError("omlx_model_not_advertised");
            return createOmlxTarget("http://127.0.0.1:8000/v1", model!, 65536, "synthetic-provider-key");
        });
        const result = await runInfer(ask({ local_role: "reviewer" }), f.deps);
        expect(f.omlx.detect).not.toHaveBeenCalledWith(MODEL);
        expect(result.model_picked).toBe("alternate");
    });
    it.each(["review-alias", MODEL + ":fast", "review-alias:fast", "fallback", "from-alias", "from-base"])("checks the real configured model behind %s", async request => {
        const { writeFileSync } = await import("node:fs");
        const { detectOmlx } = await import("../../src/utils/omlxProvider.js");
        const basePath = mkdtempSync(join(tmpdir(), "detector-"));
        const save = (name: string, data: unknown) => writeFileSync(join(basePath, name + ".json"), JSON.stringify(data));
        save("settings", { sampling: { max_context_window: 65536 } });
        save("model_settings", { models: { [MODEL]: { model_alias: "review-alias", max_context_window: 65536 } } });
        save("model_profiles", { version: 1, profiles: { [MODEL]: {
            fast: { expose_as_model: true, name: "fast", settings: { max_context_window: 32768 } }
        } } });
        const f = fixture();
        const fromAlias = request === "from-alias";
        const fromBase = request === "from-base";
        if (fromAlias || fromBase) {
            const policy = join(process.env.HOME!, ".prism-mcp", "local-code", "coding-roles.json");
            writeFileSync(policy, JSON.stringify({ coder_only: [fromAlias ? "review-alias:fast" : MODEL + ":fast"] }));
        }
        const id = fromAlias ? MODEL + ":fast" : fromBase || request === "fallback" ? "review-alias:fast" : request;
        f.omlx.detect = vi.fn(model => detectOmlx(model, {
            basePath, env: { OMLX_API_KEY: "synthetic-provider-key" },
            fetchImpl: async () => Response.json({ data: [{ id }, { id: CLASSIFIER }] }),
        }));
        if (request === "fallback") {
            f.deps.codingPreference = async () => ({ saved: "omlx", effective: "omlx", configured: true, envOverride: null, models: { omlx: { reviewer: "primary" } } });
            f.deps.localCodingFallbacks = async () => ({ fallbacks: { omlx: { reviewer: [id] } }, invalid: false, raw: "" });
        }
        const result = await runInfer(ask({ local_role: "reviewer", local_model: request === "fallback" ? undefined : id }), f.deps);
        expect(result.backend).toBe("refused");
        expect(result.attempts).toContainEqual(expect.objectContaining({ reason: "coder_only_review_refused" }));
        expect(f.omlx.generate).not.toHaveBeenCalled();
        expect(f.deps.callCloud).not.toHaveBeenCalled();
    });
    it("allows the coding assignment", async () => {
        const f = fixture();
        expect((await runInfer(ask({ local_role: "coder", local_model: MODEL }), f.deps)).model_picked).toBe(MODEL);
    });
});
