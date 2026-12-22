/** The main package and its wrapper are installed together, so they state one Node range: the one their dependencies need. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const text = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const read = (path: string) => JSON.parse(text(path));
/** The majors of the range below. */
const supported = (major: number) => major === 22 || major >= 24;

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
    it("GitHub tests the supported versions, and the browser tests run on one of them", () => {
        const workflow = text(".github/workflows/ci.yml");
        const list = workflow.match(/^\s*node-version: \[(.+)\]$/m)?.[1];
        expect(list, "write the matrix on one line: node-version: [22.x, 24.x]").toBeDefined();
        const matrix = list!.split(",").map(v => v.trim());
        expect(matrix).toEqual(["22.x", "24.x"]);
        // Three browser setup steps and the switch that makes a missing browser a failure: on a version outside the
        // matrix they would all be skipped, and the run would stay green.
        const named = [...workflow.matchAll(/matrix\.node-version == '([^']+)'/g)].map(m => m[1]);
        expect(named).toHaveLength(4);
        expect([...new Set(named)]).toEqual(["22.x"]);
        expect(matrix).toContain(named[0]);
    });
    it("the container images run a supported version", () => {
        for (const file of ["Dockerfile", "Dockerfile.smithery"]) {
            const majors = [...text(file).matchAll(/^FROM node:(\d+)/gm)].map(m => Number(m[1]));
            expect(majors, file).toHaveLength(2);
            expect(majors.filter(major => !supported(major)), file).toEqual([]);
        }
    });
});
