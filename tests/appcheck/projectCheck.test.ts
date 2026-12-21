import { it, expect, vi } from "vitest";
import { Ajv } from "ajv";
import { JOURNEY, ORIGIN, PINNED, SIGNATURE } from "./browserDouble.js";
import { loadAcceptance, ACCEPTANCE_ENV } from "../../src/appcheck/acceptance.js";
import { specDigest } from "../../src/appcheck/specDigest.js";
import { projectInput, projectTool } from "../../src/appcheck/projectCheck.js";
import { createAppCheckHandler, loadProjectCheck } from "../../src/tools/appCheckHandler.js";
import { APP_CHECK_TOOL } from "../../src/tools/appCheckDefinitions.js";

const id = specDigest(JOURNEY).test_id;
const doc = { origin: ORIGIN, start: "/list.html", spec: JOURNEY, spec_digest: id, configs: ["M390"], pinned_assets: PINNED, reproduction_signature: SIGNATURE };
const frozen = loadAcceptance({ [ACCEPTANCE_ENV]: "fixture" }, () => JSON.stringify(doc));
const request = { origin: ORIGIN, config: "M390", check_id: id };

it("lists only the frozen identifier and supported configurations without disclosing page data", () => {
    const tool = projectTool(APP_CHECK_TOOL, frozen);
    expect(tool.annotations).toEqual(APP_CHECK_TOOL.annotations);
    expect(JSON.stringify(tool)).not.toContain(ORIGIN);
    expect(JSON.stringify(tool)).not.toContain("/list.html");
    const validate = new Ajv({ strict: false }).compile(tool.inputSchema);
    expect(validate(request)).toBe(true);
    expect(validate({ compare_to: "run_00" })).toBe(true);
    expect(validate({ ...request, spec: JOURNEY })).toBe(false);
    expect(validate({ ...request, compare_to: "run_00" })).toBe(false);
    expect(validate({ ...request, check_id: "wrong" })).toBe(false);
    expect(projectInput(request, frozen)).toEqual({ origin: ORIGIN, start: "/list.html", spec: JOURNEY, config: "M390" });
    expect(Object.isFrozen(projectInput(request, frozen)?.spec)).toBe(true);
});

it("refuses substituted journeys, unknown IDs, mixed calls and other targets before obtaining a runner", async () => {
    const get = vi.fn();
    const handle = createAppCheckHandler(get, frozen);
    const short = {steps: JOURNEY.steps.slice(0,4)};
    for (const input of [{ ...request, spec: short }, { ...request, config: "D1280" }, { ...request, origin: ORIGIN + "1" },
        { ...request, check_id: specDigest(short).test_id }, { ...request, compare_to: "run_00" },
        { origin: ORIGIN, spec: short, config: "M390" }, {compare_to:""}, {compare_to:"run_00", timeout_ms:1000}]) {
        expect((await handle(input)).isError).toBe(true);
    }
    expect(get).not.toHaveBeenCalled();
    expect(projectInput({compare_to:"run_00"}, frozen)).toEqual({compare_to:"run_00"});
});

it("keeps ordinary sessions independent and refuses unavailable or conflicting project documents", () => {
    const ordinary = loadProjectCheck({});
    expect(projectTool(APP_CHECK_TOOL, ordinary)).toBe(APP_CHECK_TOOL);
    expect(projectInput(request, ordinary)).toBeNull();
    const env = {PRISM_APP_CHECK_PROJECT:"/nonexistent/test.json"};
    for (const vars of [env, {...env,[ACCEPTANCE_ENV]:"another"}]) {
        const state = loadProjectCheck(vars);
        expect(state.mode).toBe("unavailable");
        expect(projectInput(request,state)).toBeNull();
        expect(projectInput({compare_to:"run_00"},state)).toBeNull();
    }
});

it("resolves a single catalog test without copying its digest while keeping the target and device explicit", () => {
    const short = { origin:ORIGIN, config:"M390" };
    const validate = new Ajv({strict:false}).compile(projectTool(APP_CHECK_TOOL,frozen).inputSchema);
    expect(validate(short)).toBe(true);
    expect(projectInput(short,frozen)).toEqual(projectInput(request,frozen));
    for (const input of [{origin:ORIGIN},{config:"M390"},{...short,check_id:null},{...short,check_id:"wrong"},
        {...short,timeout_ms:5000},{...short,spec:JOURNEY},{...short,compare_to:"run_00"}]) {
        expect(validate(input)).toBe(false);
        expect(projectInput(input,frozen)).toBeNull();
    }
    expect(projectInput({...short,origin:ORIGIN+"/list.html"},frozen)).toBeNull();
});

it("guides a mixed replay back to the original run without starting a check or echoing inputs", async () => {
    const getCheck = vi.fn();
    const handle = createAppCheckHandler(getCheck, frozen);
    const result = await handle({ origin: ORIGIN, config: "M390", compare_to: "SENTINEL" });
    expect(result.isError).toBe(true);
    const message = JSON.stringify(result.content);
    expect(message).toContain("app_check_invalid_arguments");
    expect(message).toMatch(/compare_to alone.*original run_id.*omit origin and config.*do not start a new baseline/i);
    expect(message).not.toContain("SENTINEL");
    expect(message).not.toContain(ORIGIN);
    expect(await handle({ compare_to: "" })).toEqual({
        isError: true, content: [{ type: "text", text: "app_check_invalid_arguments" }],
    });
    expect(getCheck).not.toHaveBeenCalled();
});
