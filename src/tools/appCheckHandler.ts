import { createRequire } from "node:module";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadAcceptance } from "../appcheck/acceptance.js";
import { defaultOutput } from "../appcheck/report.js";
import type { CheckInput, RunOutput } from "../appcheck/runner.js";
import { projectInput, projectTool } from "../appcheck/projectCheck.js";
import { catalogCheck } from "../appcheck/projectCatalog.js";
import { ACCEPTANCE_ENV, type AcceptanceState } from "../appcheck/acceptance.js";

export function loadProjectCheck(env: NodeJS.ProcessEnv = process.env): AcceptanceState {
  if (env.PRISM_APP_CHECK_PROJECT === undefined) {
    return env[ACCEPTANCE_ENV] === undefined ? catalogCheck() : { mode: "ordinary" };
  }
  if (env[ACCEPTANCE_ENV] !== undefined) {
    return { mode: "unavailable" };
  }
  return loadAcceptance({ [ACCEPTANCE_ENV]: env.PRISM_APP_CHECK_PROJECT });
}

export const projectCheck = loadProjectCheck();

export { projectTool };

type Check = (input: CheckInput, signal?: AbortSignal) => Promise<RunOutput>;
const ARGUMENTS = new Set(["check_id", "origin", "start", "spec", "config", "compare_to", "timeout_ms"]);
const INVALID = "app_check_invalid_arguments";
const FAILED = "app_check_failed";

const errorResult = (reason: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: reason }] });

/** A plain object whose own keys are known inputs held as data properties (no getters, no inherited fields). */
function validArgs(args: unknown): args is CheckInput {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const prototype = Object.getPrototypeOf(args);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const descriptors = Object.getOwnPropertyDescriptors(args);
  return Reflect.ownKeys(args).every(key => typeof key === "string" && ARGUMENTS.has(key) && "value" in descriptors[key]);
}

/**
 * The host receives only report.ts's allow-listed output. Every exception is caught and replaced by a fixed code,
 * so no browser, application or filesystem text reaches the SDK's error serialization.
 */
export function createAppCheckHandler(getCheck: () => Promise<Check>, project: AcceptanceState = {mode:"ordinary"}) {
  return async (args: unknown, signal?: AbortSignal): Promise<CallToolResult> => {
    try {
      if (!validArgs(args)) return errorResult(INVALID);
      const input = projectInput(args, project);
      if (input === null) {
        return project.mode === "acceptance" && Object.hasOwn(args, "compare_to") && Reflect.ownKeys(args).length > 1
          ? errorResult(INVALID + ". Retry with compare_to alone using the original run_id. Omit origin and config. Do not start a new baseline.")
          : errorResult(INVALID);
      }
      const check = await getCheck();
      return { content: [{ type: "text", text: JSON.stringify(defaultOutput(await check(input, signal))) }] };
    } catch {
      return errorResult(FAILED);
    }
  };
}

let processHandler: ReturnType<typeof createAppCheckHandler> | undefined;

/**
 * One runner per Prism process, which is one session. Acceptance criteria are read on the first call of this
 * function — server start — and frozen; the browser engine is loaded only when a check is first requested, so Prism
 * startup does not pay for it.
 */
export function appCheckHandler() {
  if (!processHandler) {
    const acceptance = loadAcceptance();
    let check: Promise<Check> | undefined;
    processHandler = createAppCheckHandler(() => check ??= import("../appcheck/runner.js").then(({ createRunner }) => createRunner({
      acceptance,
      requireTransition: projectCheck.mode === "acceptance",
      engineVersion: (createRequire(import.meta.url)("playwright-core/package.json") as { version: string }).version,
    }).check), projectCheck);
  }
  return processHandler;
}
