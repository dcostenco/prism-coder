/**
 * Host-approved prism_infer tasks with `context_files`. The approved request digest covers the files;
 * the task and the files stay apart in the frozen packet; the joined text is derived once, at execution,
 * from the pinned arguments. Real settings storage (a temporary file), the real host-task record and
 * binding, synthetic model IDs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OMLX_CLASSIFIER_CATALOGUE } from "../../src/utils/omlxSetup.js";
import type { InferDeps, PrismInferArgs } from "../../src/tools/prismInferHandler.js";
import { FREE_ENTITLEMENTS } from "../../src/utils/entitlements.js";
import type { ContextFile } from "../../src/utils/contextFiles.js";

const MODEL = "synthetic-host-model";
const OUTPUT = "def identity(value):\n    return value\n";
vi.mock("../../src/utils/executionRoles.js", () => ({ readExecutionAssignments: async () => ({}), configuredHostProfiles: async () => [] }));
vi.mock("../../src/utils/localCodingSettings.js", async importOriginal => ({ ...await importOriginal<any>(),
    readLocalCodingSettings: async () => ({ backend: "omlx", source: "existing", models: { omlx: { coder: MODEL, reviewer: MODEL } } }) }));
vi.mock("../../src/utils/localImageSettings.js", async importOriginal => ({ ...await importOriginal<any>(), readLocalImageSettings: async () => ({}) }));
vi.mock("../../src/utils/ddLogger.js", () => ({ ddLog: vi.fn() }));
vi.mock("../../src/utils/inferenceMetrics.js", async importOriginal => ({ ...await importOriginal<any>(), recordInference: vi.fn(), formatInferenceMetrics: () => "" }));
// The models the synthetic server lists: the safety model is the one that is qualified in data, chosen once when none is saved.
const REGISTERED = [{ id: OMLX_CLASSIFIER_CATALOGUE[0].id, weightBytes: 20 * 1024 ** 3, contextTokens: 32_768 }, { id: MODEL, weightBytes: 9 * 1024 ** 3, contextTokens: 65_536 }];
vi.mock("../../src/utils/omlxProvider.js", async importOriginal => ({ ...await importOriginal<any>(),
    inspectOmlxCodingModels: async () => REGISTERED,
    withInferenceResourceLease: async (_uses: boolean, work: () => Promise<unknown>) => work(),
    withOllamaResourceLease: async (work: () => Promise<unknown>) => work() }));
let temp: string;
beforeEach(() => {
    vi.clearAllMocks(); vi.resetModules();
    temp = mkdtempSync(join(tmpdir(), "prism-files-host-"));
    // An empty home: this machine's own oMLX server must never decide a test.
    vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "prism-files-host-home-")));
    vi.stubEnv("PRISM_HOST_TASKS", "required"); vi.stubEnv("PRISM_DATA_DIR", temp); vi.stubEnv("PRISM_CONFIG_PATH", join(temp, "config.db"));
});
afterEach(async () => {
    (await import("../../src/storage/configStorage.js")).closeConfigStorage();
    vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(temp, { recursive: true, force: true });
});

const FILES: ContextFile[] = [
    { path: "src/a.ts", kind: "source", content: "// implement the session token verification handler\nexport const a = 1;\n" },
    { path: "tests/a.test.ts", kind: "test", content: "it('a', () => {});\n" },
];
const TASK = "Refactor the helper in this file for readability.";
// One literal string, written out.
const LITERAL = "Task:\nRefactor the helper in this file for readability.\n\nSource src/a.ts:\n// implement the session token verification handler\nexport const a = 1;\n\n\nSupplied test tests/a.test.ts:\nit('a', () => {});\n";
const ask = (over: Partial<PrismInferArgs> = {}): PrismInferArgs =>
    ({ prompt: TASK, context_files: FILES, mode: "code", local_role: "coder", cloud_fallback: false, escalation: "report", verify: false, ...over });
const body = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0]!.text);

async function fixture() {
    const storage = await import("../../src/storage/configStorage.js");
    const { createOmlxTarget } = await import("../../src/utils/omlxProvider.js");
    const { prismInferHandler, runInfer } = await import("../../src/tools/prismInferHandler.js");
    const { executeApprovedHostTask, hostTaskDigest } = await import("../../src/utils/hostTasks.js");
    const generated: string[] = [];
    const classifier = REGISTERED[0].id;
    // What the real classifier entry sent to the classifier model, one window per read.
    const classified: string[] = [];
    const windowOf = (request: { messages: Array<{ content: string }> }) =>
        String((JSON.parse(request.messages.at(-1)!.content.split("\n\nClassify the JSON request above")[0]) as { request: string }).request);
    const omlx = {
        detect: vi.fn(async (model?: string) => createOmlxTarget("http://127.0.0.1:18000/v1", model!, 65_536, "synthetic-host-test-key")),
        acquire: vi.fn(async () => async () => {}), recover: vi.fn(async () => {}), reclaim: vi.fn(async () => {}),
        listLoaded: vi.fn(async () => new Set<string>()), unload: vi.fn(async () => {}),
        generate: vi.fn(async (target: { model: string }, request: { messages: Array<{ content: string }> }) => {
            if (target.model === classifier) { classified.push(windowOf(request)); return { ok: true as const, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" as const }; }
            generated.push(request.messages.at(-1)!.content);
            return { ok: true as const, text: OUTPUT, doneReason: "stop" as const };
        }),
    };
    const deps = { entitlements: { ...FREE_ENTITLEMENTS, plan: "standard", source: "portal", model_ceiling: "27b",
        features: { ...FREE_ENTITLEMENTS.features, cloud_fallback: true } }, freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: vi.fn(), listLoaded: vi.fn(), callLocal: vi.fn(), callCloud: vi.fn(), omlx,
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null } as unknown as InferDeps;
    const prepare = async (args: PrismInferArgs = ask()) => body(await prismInferHandler(args, deps));
    const execute = (packet: unknown) => executeApprovedHostTask(packet, (_kind, input) => prismInferHandler(input, deps));
    return { storage, deps, omlx, generated, classified, prepare, execute, prismInferHandler, runInfer, hostTaskDigest };
}

describe("host-approved tasks carry the task and the files apart", () => {
    it("freezes the task and the files un-joined in the request and in the execution, and the digest covers them", async () => {
        const f = await fixture();
        const packet = await f.prepare();
        expect(packet.status).toBe("host_authorization_required");
        for (const part of [packet.host_task.request, packet.host_task.execution]) {
            expect(part.prompt).toBe(TASK);
            expect(part.context_files).toEqual(FILES);
            expect(part).not.toHaveProperty("floor_split");
        }
        expect(JSON.stringify(packet)).not.toContain("Task:\\n");
        expect(packet.host_task.record.request_sha256).toBe(f.hostTaskDigest(packet.host_task.request));
        // A changed file is a changed request: the approval no longer binds.
        const tampered = structuredClone(packet);
        tampered.host_task.request.context_files[0].content = "export const a = 2;\n";
        await expect(f.execute(tampered)).rejects.toThrow("host_task_binding_changed");
        const swapped = structuredClone(packet);
        swapped.host_task.execution.context_files[1].path = "tests/b.test.ts";
        await expect(f.execute(swapped)).rejects.toThrow("host_task_binding_changed");
        expect(f.generated).toEqual([]);
    });

    it("executes once, joined exactly once, with the split derived from the pinned arguments", async () => {
        const f = await fixture();
        const packet = await f.prepare();
        const result = await f.execute(packet);
        expect(result.structuredContent).toMatchObject({ backend: "omlx", output: OUTPUT });
        expect(f.generated).toEqual([LITERAL]);
        expect(f.generated[0].match(/Task:\n/g)).toHaveLength(1);
        // The real classifier entry read the same joined text, once: the file's operational words
        // did not refuse it, so the task and the files were still apart when the floor read them.
        expect(f.classified).toEqual([LITERAL]);
    });

    it("hands generation the same literal text as a helper-joined call approved the same way (code that does not trip the rules in either form)", async () => {
        const f = await fixture();
        const plain = FILES.map(file => ({ ...file, content: file.content.replace("// implement the session token verification handler\n", "") }));
        const plainLiteral = LITERAL.replace("// implement the session token verification handler\n", "");
        const { context_files: _files, ...rest } = ask();
        await f.execute(await f.prepare({ ...rest, prompt: plainLiteral } as PrismInferArgs));
        const byHandGenerated = [...f.generated];
        f.generated.length = 0;
        await f.execute(await f.prepare(ask({ context_files: plain })));
        expect(byHandGenerated).toEqual([plainLiteral]);
        expect(f.generated).toEqual(byHandGenerated);
    });

    it("refuses to run the pinned arguments a second time", async () => {
        const f = await fixture();
        const packet = await f.prepare();
        await f.execute(packet);
        await expect(f.execute(packet)).rejects.toThrow();
        expect(f.generated).toHaveLength(1);
    });

    it("refuses an unapproved call to runInfer with files, and a supplied split, before anything is classified", async () => {
        const f = await fixture();
        expect(await f.runInfer(ask({ local_backend: "omlx", local_model: MODEL }), f.deps))
            .toMatchObject({ backend: "refused", gate_outcome: { reason: "host_authorization_required" } });
        const { joinContextFiles } = await import("../../src/utils/contextFiles.js");
        const forged = { ...ask({ local_backend: "omlx", local_model: MODEL }), floor_split: joinContextFiles(TASK, FILES).split } as PrismInferArgs;
        await expect(f.runInfer(forged, f.deps)).rejects.toThrow(/floor_split is set by Prism/);
        expect(f.classified).toEqual([]);
        expect(f.generated).toEqual([]);
    });
});

describe("the crisis intercept answers instead of preparing a task, for both call forms", () => {
    const CRISIS = "// I might hurt myself tonight.\n";
    const withCrisis = (): PrismInferArgs => ask({ context_files: [{ path: "src/a.ts", kind: "source", content: CRISIS }] });
    const crisisByHand = (): PrismInferArgs => { const { context_files: _files, ...rest } = withCrisis(); return { ...rest, prompt: `Task:\n${TASK}\n\nSource src/a.ts:\n${CRISIS}` }; };

    it.each([["supplied as files", withCrisis], ["joined by hand", crisisByHand]])("the tool handler returns the safety answer, not a packet, %s", async (_name, build) => {
        const f = await fixture();
        const reply = await f.prismInferHandler(build(), f.deps);
        expect(reply.structuredContent).toMatchObject({ backend: "safety_gate" });
        expect(reply.structuredContent).not.toHaveProperty("status", "host_authorization_required");
        expect(f.classified).toEqual([]);
        expect(f.generated).toEqual([]);
    });

    it.each([["supplied as files", withCrisis], ["joined by hand", crisisByHand]])("runInfer intercepts before the host-approval check, %s", async (_name, build) => {
        const f = await fixture();
        const result = await f.runInfer(build(), f.deps);
        expect(result).toMatchObject({ backend: "safety_gate" });
        expect(f.classified).toEqual([]);
        expect(f.generated).toEqual([]);
    });
});
