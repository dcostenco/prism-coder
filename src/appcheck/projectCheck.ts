import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AcceptanceState } from "./acceptance.js";
import type { CheckInput } from "./runner.js";

export function projectInput(
  args: CheckInput & { check_id?: unknown },
  project: AcceptanceState,
): CheckInput | null {
  if (project.mode === "ordinary") {
    return Object.hasOwn(args, "check_id") ? null : args;
  }

  if (project.mode === "unavailable") {
    return null;
  }

  const c = project.criteria;
  const n = Reflect.ownKeys(args).length;

  if (n === 1 && Object.hasOwn(args, "compare_to") && typeof args.compare_to === "string" && args.compare_to.length > 0) {
    return args;
  }

  if (
    Object.hasOwn(args, "origin") &&
    Object.hasOwn(args, "config") &&
    (Object.hasOwn(args, "check_id") ? n === 3 && args.check_id !== null && args.check_id === c.test_id : n === 2) &&
    args.origin === c.origin &&
    c.configs.some((x) => x === args.config)
  ) {
    return { origin: c.origin, start: c.start, spec: c.spec, config: args.config };
  }

  return null;
}

export function projectTool(tool: Tool, project: AcceptanceState): Tool {
  if (project.mode === "ordinary") {
    return tool;
  }

  if (project.mode === "unavailable") {
    return {
      ...tool,
      description: "Unavailable",
      inputSchema: { type: "object", properties: {}, not: {} },
    };
  }

  const c = project.criteria;

  return {
    ...tool,
    description:
      "One fixed local project check for the running app. A real click/tap may change data. On the first call supply only origin (scheme + host + port, never a path) and config (M390 phone or D1280 desktop); do not send steps or an id. Replay later with compare_to alone. Needs element visibility and a transition.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        check_id: { type: "string", enum: [c.test_id] },
        config: { type: "string", enum: [...c.configs] },
        origin: { type: "string" },
        compare_to: { type: "string", minLength: 1 },
      },
      if: { required: ["compare_to"] },
      then: { properties: { check_id: false, origin: false, config: false } },
      else: { required: ["origin", "config"] },
    },
    annotations: tool.annotations,
  };
}
