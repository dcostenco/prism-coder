import * as policy from "../../src/utils/thinPolicy.js";
const decide = policy.decide;
function answerWith(id: string | null) {
    return vi.spyOn(policy, "decide").mockImplementation((name, ...args) =>
        name === "taskHostId" ? id : decide(name, ...args));
}
import { it, expect, vi, afterEach } from "vitest";
import { closeConfigStorage, setSetting, getSetting } from "../../src/storage/configStorage.js";
import { parseTaskHosts, selectTaskHost, TASK_HOSTS_KEY } from "../../src/utils/taskHostRoles.js";
import { sessionTaskRouteHandler } from "../../src/tools/taskRouterHandler.js";
import { isSessionTaskRouteArgs } from "../../src/tools/sessionMemoryDefinitions.js";
import * as roles from "../../src/utils/executionRoles.js";

const hosts = ["alpha","beta"].map((provider, i) => ({ provider, id: String(i).repeat(64), model: "test", effort: "high", status: "configured" as const }));
const a = hosts[0].id, b = hosts[1].id;
const assignments = { complex_coder: a, critical_coder: b, milestone_reviewer: b, second_opinion: a };
afterEach(() => { vi.restoreAllMocks(); closeConfigStorage(); });

it("keeps host-only assignments distinct from local models and legacy roles", () => {
    expect(parseTaskHosts(assignments)).toEqual(assignments);
    expect(parseTaskHosts({})).toEqual({});
    for (const bad of [[], null, { coder: a }, { complex_coder: "model" }, { critical_coder: [a] }, { constructor: b }])
        expect(() => parseTaskHosts(bad)).toThrow();
    expect(() => roles.parseExecutionAssignments(assignments)).toThrow();
});

it("honors the served decision using only available assigned profiles", () => {
    const pick = () => selectTaskHost(assignments, hosts, "complex_coder");
    const decision = answerWith(null);
    expect(pick()).toBeUndefined();
    expect(decision).toHaveBeenCalledWith("taskHostId", assignments,
        hosts.map(({ id, provider }) => ({ id, provider })), "complex_coder", undefined);
    decision.mockReturnValue(b);
    expect(pick()).toBe(hosts[1]);
    expect(selectTaskHost({ complex_coder: a }, hosts, "complex_coder")).toBeUndefined();
    expect(selectTaskHost(assignments, hosts.slice(0, 1), "complex_coder")).toBeUndefined();
});

it("rejects invalid role requests instead of falling through to local coding", () => {
    const prompt = { task_description: "Format a list" };
    for (const extra of [{ task_role: "bogus" }, { task_role: "second_opinion" }, { author_provider: "alpha" },
        { task_role: "complex_coder", author_provider: "alpha" }])
        expect(isSessionTaskRouteArgs({ ...prompt, ...extra })).toBe(false);
});

it("hands off a configured profile without invoking it or silently choosing another worker", async () => {
    vi.spyOn(roles, "configuredHostProfiles").mockResolvedValue(hosts);
    await setSetting("delegation_enabled", "true");
    await setSetting(TASK_HOSTS_KEY, JSON.stringify(assignments));
    const call = async (task_role: string, author_provider?: string) => JSON.parse((await sessionTaskRouteHandler({
        task_description: "Format a list of words", task_role, author_provider,
    })).content[0].text);
    for (const [key,id] of Object.entries(assignments)) {
        if (key === "second_opinion") continue;
        const decision = answerWith(id);
        expect(await call(key)).toMatchObject({ target: "host", recommended_tool: null, host_profile: { id, effort: "high" }, executed: false });
        decision.mockRestore();
    }
    const decision = answerWith(b);
    expect(await call("second_opinion","ALPHA")).toMatchObject({ target:"host", author_provider:"alpha", host_profile:hosts[1], executed:false });
    expect(decision).toHaveBeenCalledWith("taskHostId", assignments, expect.any(Array), "second_opinion", "alpha");
    decision.mockRestore();
    answerWith(null);
    const missing = await call("second_opinion","other");
    expect(missing).toMatchObject({ target:"host", recommended_tool:null });
    expect(missing).not.toHaveProperty("host_profile");
    await setSetting("delegation_enabled", "false");
    expect(await call("complex_coder")).not.toHaveProperty("host_profile");
    expect(await getSetting(TASK_HOSTS_KEY, "")).toBe(JSON.stringify(assignments));
});
