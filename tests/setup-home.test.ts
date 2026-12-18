import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

describe("test home directory", () => {
    it("is an empty per-process folder, so no test reads the machine's own oMLX server or settings", () => {
        const home = homedir();
        expect(home).toContain(join("tests", ".tmp"));
        // Only the policy cache the shipped state needs (tests/setup.ts caches the clinical thin-client artifacts, as a device that loaded them once has).
        expect(readdirSync(home).filter(name => name !== ".prism-mcp")).toEqual([]);
        if (existsSync(join(home, ".prism-mcp"))) expect(readdirSync(join(home, ".prism-mcp"))).toEqual(["policy-cache"]);
        expect(existsSync(join(home, ".omlx"))).toBe(false);
        expect(process.env.OMLX_API_KEY).toBeUndefined();
        expect(process.env.OMLX_BASE_URL).toBeUndefined();
    });
});
