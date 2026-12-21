import { expect, it } from "vitest";
import { APP_CHECK_TOOL } from "../../src/tools/appCheckDefinitions.js";
import { validateSpec } from "../../src/appcheck/specPolicy.js";

it("teaches a runnable help interaction without suggesting a shopping workflow", () => {
    const raw = APP_CHECK_TOOL.description!.match(/Example spec: (\{.*?\}) config:/)![1];
    const spec = JSON.parse(raw);
    expect(validateSpec(spec).ok).toBe(true);
    const [go, before, action, after] = spec.steps;
    expect(spec.steps).toHaveLength(4);
    expect(go).toEqual({ op: "goto", path: "/help" });
    expect(before).toMatchObject({ op: "check", expect: { kind: "hidden", locator: { by: "role", role: "heading" } } });
    expect(action).toMatchObject({ op: "activate", locator: { by: "role", role: "button" } });
    expect(after).toEqual({ op: "check", expect: { kind: "visible", locator: before.expect.locator } });
    expect(raw).not.toMatch(/cart|checkout|continue|review/i);
});
