// Private entry point for the offline parser child. Only its parent supplies stdin.
import { readFileSync } from "node:fs";
import { checkScriptSyntax } from "./typescriptDiagnostics.js";
import type { ScriptTarget } from "./editScriptBatch.js";

const { targets, inputBytes }: { targets: ScriptTarget[]; inputBytes: number } =
    JSON.parse(readFileSync(0, "utf8"));
const results = targets.map(({ id, mode, code }) => ({ id, ...checkScriptSyntax(mode, code, inputBytes) }));
process.stdout.write(JSON.stringify({ version: 1, targets: results }));
