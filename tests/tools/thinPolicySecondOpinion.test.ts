/**
 * The routing second opinion sends the served fixed prompt: routing-feature inference.second_opinion, with the task cut to its cap and
 * escaped with the served replacement strings, and the parser unchanged.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/config.js", async (importOriginal) => {
    const actual = await importOriginal() as Record<string, unknown>;
    return {
        ...actual,
        // Above every heuristic confidence, so each task that is not a hard host boundary asks the second opinion.
        PRISM_TASK_ROUTER_CONFIDENCE_THRESHOLD: () => 0.99,
        PRISM_TASK_ROUTER_MAX_CLAW_COMPLEXITY: () => 10,
        PRISM_LOCAL_LLM_ENABLED: true,
    };
});

const mockGetSetting = vi.fn();
const mockGetExperienceBias = vi.fn();
const mockInferText = vi.fn();
const execution = vi.hoisted(() => ({ roles: vi.fn(async () => ({} as Record<string, unknown>)), hosts: vi.fn(async () => [] as unknown[]) }));
vi.mock("../../src/utils/executionRoles.js", () => ({ readExecutionAssignments: execution.roles, configuredHostProfiles: execution.hosts }));
vi.mock("../../src/storage/configStorage.js", () => ({ getSetting: (...args: unknown[]) => mockGetSetting(...args) }));
vi.mock("../../src/storage/index.js", () => ({ getStorage: vi.fn(async () => ({})) }));
vi.mock("../../src/utils/keywordExtractor.js", () => ({ toKeywordArray: vi.fn(() => []) }));
vi.mock("../../src/tools/routerExperience.js", () => ({ getExperienceBias: (...args: unknown[]) => mockGetExperienceBias(...args) }));
vi.mock("../../src/tools/prismInferHandler.js", () => ({ inferText: (...args: unknown[]) => mockInferText(...args) }));

import { sessionTaskRouteHandler } from "../../src/tools/taskRouterHandler.js";
import { validateServedPaths } from "../../src/utils/thinPolicyEval.js";
import { defaultRoutingFeature } from "../fixtures/thinPolicySynthetic.js";

type SecondOpinion = { prompt: string; max_task_chars: number };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const feature = (): any => defaultRoutingFeature();
const so = (): SecondOpinion => feature().inference.second_opinion;
// The escaping, with its replacement strings as served.
const escapes = (): [string, string] => { const f = feature().task_router.functions.askLocalLlmForRoute; return [f[1], f[2]]; };
const render = (task: string) => so().prompt.replace("{task}", () => task.substring(0, so().max_task_chars).replace(/</g, escapes()[0]).replace(/>/g, escapes()[1]));
async function sent(task: string): Promise<string> {
    await sessionTaskRouteHandler({ task_description: task });
    expect(mockInferText).toHaveBeenCalledOnce();
    expect(mockInferText.mock.calls[0][1]).toEqual({ mode: "route", failOnHandoff: true });
    return mockInferText.mock.calls[0][0] as string;
}

beforeEach(() => {
    vi.clearAllMocks();
    mockGetSetting.mockResolvedValue("true");
    mockGetExperienceBias.mockResolvedValue({ bias: 0, sampleCount: 0, rationale: "" });
    mockInferText.mockResolvedValue("claw");
    execution.roles.mockResolvedValue({}); execution.hosts.mockResolvedValue([]);
});

describe("routing second opinion", () => {
    it("a second opinion the inference hands back ends the routing at the host; the heuristic route is not kept", async () => {
        const { DecisionModuleUnavailable } = await import("../../src/utils/decisionModule.js");
        const task = { task_description: "synthetic-local: rename the variable x in one function." };
        mockInferText.mockResolvedValue("claw");                                      // control: this task is delegated
        expect(JSON.parse((await sessionTaskRouteHandler(task)).content[0].text)).toMatchObject({ target: "claw" });
        mockInferText.mockRejectedValue(new DecisionModuleUnavailable("failed", "prism_infer"));
        const reply = await sessionTaskRouteHandler(task);
        expect(mockInferText).toHaveBeenCalledTimes(2);
        expect(JSON.parse(reply.content[0].text)).toMatchObject({ target: "host", recommended_tool: null });
    });
    it("sends the served prompt with the task escaped", async () => {
        const task = "Rename the variable <x> in one function.";
        expect(await sent(task)).toBe(render(task));
    });

    it("cuts the task to the served cap", async () => {
        const task = "Rename a local variable in one helper. ".repeat(100);
        expect(task.length).toBeGreaterThan(so().max_task_chars);
        const prompt = await sent(task);
        expect(prompt).toBe(render(task));
        expect(prompt.includes(task)).toBe(false);
    });

    it("keeps $ sequences in the task literal", async () => {
        const task = "Rename $& and $1 in one helper function.";
        const prompt = await sent(task);
        expect(prompt).toBe(render(task));
        expect(prompt).toContain("$& and $1");
    });

    it("a routing feature whose second opinion cannot be rendered is rejected", () => {
        const base = feature();
        const valid = validateServedPaths("routing-feature");
        const withSo = (value: unknown) => ({ ...base, inference: { ...base.inference, second_opinion: value } });
        expect(valid(base)).toBe(true);
        expect(valid(withSo({ ...so(), prompt: "no slot here" }))).toBe(false);
        expect(valid(withSo({ ...so(), prompt: "{task} and {task}" }))).toBe(false);
        expect(valid(withSo({ ...so(), max_task_chars: 0 }))).toBe(false);
        expect(valid(withSo({ ...so(), max_task_chars: 1.5 }))).toBe(false);
        expect(valid(withSo(undefined))).toBe(false);
    });
});
