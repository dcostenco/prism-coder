/** The packaged local-first defaults (config/local-defaults.json): the shipped file is well formed, a malformed one is
 *  refused naming the file, and the defaults it holds are what the providers fall back to. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { localDefaults, parseLocalDefaults } from "../../src/utils/localDefaults.js";

const shipped = JSON.parse(readFileSync(resolve(process.cwd(), "config/local-defaults.json"), "utf8"));

describe("packaged local defaults", () => {
    it("the shipped file parses and is what the client reads", () => {
        expect(localDefaults()).toEqual(shipped);
        expect(Object.isFrozen(localDefaults())).toBe(true);
    });
    it.each([["not JSON", "{"], ["a wrong version", JSON.stringify({ ...shipped, version: 2 })],
        ["an empty model", JSON.stringify({ ...shipped, text: { ...shipped.text, openai: "" } })],
        ["a missing section", JSON.stringify({ ...shipped, managed_hosts: undefined })]])("refuses %s", (_name, text) => {
        expect(() => parseLocalDefaults(text)).toThrow();
    });
    it("is in the published package", () => {
        const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8"));
        expect(pkg.files).toContain("config/local-defaults.json");
    });
});
