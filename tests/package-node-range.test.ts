/** The main package and its wrapper are installed together, so they state one Node range: the one their dependencies need. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (path: string) => JSON.parse(readFileSync(new URL("../" + path, import.meta.url), "utf8"));

describe("the Node versions the packages state", () => {
    it("prism-mcp-server and prism-coder state the same range", () => {
        const wrapper = read("packages/prism-coder/package.json").engines?.node;
        expect(wrapper).toBe("^22.13.0 || >=24.0.0");
        expect(read("package.json").engines?.node).toBe(wrapper);
    });
    it("the lock file carries the main package's range", () => {
        const { engines } = read("package.json");
        expect(engines).toBeDefined();
        expect(read("package-lock.json").packages[""].engines).toEqual(engines);
    });
});
