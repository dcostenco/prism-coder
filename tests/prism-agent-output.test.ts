import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("saves model output as a new private file and keeps existing files intact", () => {
  const directory = mkdtempSync(join(tmpdir(), "prism-agent-output-"));
  try {
    const script = pathToFileURL(resolve("scripts/prism-agent.mjs"));
    const target = join(directory, "answer.py");
    const fixture = "answer = 42\n";
    const save = () => spawnSync(process.execPath, [
      "--input-type=module", "-e",
      `const { writeAgentOutput } = await import(${JSON.stringify(script.href)});
      writeAgentOutput(process.argv[1], process.argv[2]);`,
      target, fixture,
    ], { env: { ...process.env, HOME: directory, USERPROFILE: directory }, encoding: "utf8" });

    expect(save()).toMatchObject({ status: 0 });
    expect(readFileSync(target, "utf8")).toBe(fixture);
    if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);

    writeFileSync(target, "local work\n");
    expect(save()).toMatchObject({
      status: 1,
      stdout: expect.stringContaining(fixture),
      stderr: expect.stringContaining("EEXIST"),
    });
    expect(readFileSync(target, "utf8")).toBe("local work\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
