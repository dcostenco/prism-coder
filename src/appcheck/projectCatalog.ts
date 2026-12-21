import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { ACCEPTANCE_ENV, loadAcceptance, type AcceptanceState } from "./acceptance.js";

export function catalogCheck(cwd = process.cwd(), home = homedir()): AcceptanceState {
  let raw: string;
  try {
    raw = readFileSync(join(home, ".prism-mcp", "app-checks.json"), "utf8");
  } catch (e: unknown) {
    if (e !== null && typeof e === "object" && "code" in e && (e as { code: string }).code === "ENOENT") {
      return { mode: "ordinary" };
    }
    return { mode: "unavailable" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { mode: "unavailable" };
  }

  if (!Array.isArray(parsed)) {
    return { mode: "unavailable" };
  }

  for (const record of parsed) {
    if (
      typeof record !== "object" ||
      record === null ||
      !("workspace" in record) ||
      !("criteria" in record) ||
      typeof (record as Record<string, unknown>)["workspace"] !== "string"
    ) {
      return { mode: "unavailable" };
    }
  }

  let resolvedCwd: string;
  try {
    resolvedCwd = realpathSync(cwd);
  } catch {
    return { mode: "unavailable" };
  }

  const matches: unknown[] = [];
  for (const record of parsed) {
    if ((record as Record<string, unknown>)["workspace"] === resolvedCwd) {
      matches.push((record as Record<string, unknown>)["criteria"]);
    }
  }

  if (matches.length > 1) {
    return { mode: "unavailable" };
  }

  if (matches.length === 0) {
    return { mode: "ordinary" };
  }

  const criteria = matches[0];
  return loadAcceptance({ [ACCEPTANCE_ENV]: "catalog" }, () => JSON.stringify(criteria));
}
