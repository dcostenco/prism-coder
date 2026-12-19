import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");

function python(code: string, input = ""): string {
  return execFileSync("python3", ["-c", code], { cwd: ROOT, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

describe("scripts/generate_i18n.py", () => {
  it("rewrites HTML src and href targets the same way as markdown links", () => {
    const out = python(
      "import sys, scripts.generate_i18n as g; sys.stdout.write(g.adjust_paths(sys.stdin.read()))",
      '<img src="docs/shot.png"> <a href="./LICENSE">x</a> ![s](docs/shot.png) <img src="https://x.test/a.png">',
    );
    expect(out).toBe(
      '<img src="../shot.png"> <a href="../../LICENSE">x</a> ![s](../shot.png) <img src="https://x.test/a.png">',
    );
  });

  it("reproduces the committed translations from README.md", () => {
    const generated = JSON.parse(
      python("import json, scripts.generate_i18n as g; print(json.dumps(g.generate(open('README.md', encoding='utf-8').read())))"),
    ) as Record<string, string>;
    expect(Object.keys(generated).length).toBe(11);
    for (const [code, content] of Object.entries(generated)) {
      expect(content, `docs/i18n/README_${code}.md`).toBe(
        readFileSync(join(ROOT, "docs", "i18n", `README_${code}.md`), "utf8"),
      );
    }
  });
});
