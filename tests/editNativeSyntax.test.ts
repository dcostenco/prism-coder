import { describe, expect, it, vi } from "vitest";
import child from "node:child_process";
import { existsSync } from "node:fs";
import { checkNativeSyntax } from "../src/utils/editNativeSyntax.js";

const limits = { inputBytes: 65536, outputBytes: 8192, timeoutMs: 5000 };
const bash = "/bin/bash";
const swift = process.env.TEST_SWIFT_FRONTEND ||
    (process.platform === "darwin" ? child.spawnSync("/usr/bin/xcrun", ["--find", "swift-frontend"], { encoding: "utf8" }).stdout?.trim() : "");

it.each(["bash", "swift"] as const)("rejects unavailable %s and oversize input before parsing", mode => {
    expect(checkNativeSyntax(mode, "x", "relative", limits).reason).toBe("parser_unavailable");
    expect(checkNativeSyntax(mode, "x", "/no-such-tool-for-prism-test", limits).reason).toBe("parser_unavailable");
    expect(checkNativeSyntax(mode, "東京", process.execPath, { ...limits, inputBytes: 4 }).reason).toBe("limit");
});

describe.skipIf(!existsSync(bash))("Bash syntax only", () => {
    it.each([
        ["cat <\\\n<EOF\nunfinished\n", "invalid"],
        ["cat <\\\n<EOF\nfinished\nEOF\n", "valid"],
        ["exit 42", "valid"],
        ["if true; then\n", "invalid"],
        ["cat <<EOF\nmissing\n", "invalid"],
        ["cat <<EOF\nmissing\nEOF  ", "invalid"],
        ["cat <<-'END'\n\ttext\n\tEND\n", "valid"],
        ["cat <<A <<B\ntext\nA\nmore\nB", "valid"],
        ["cat <<A <<B\ntext\nA\nmore\n", "invalid"],
        ['echo "<<"', "valid"],
        ["echo $((1 << 3))", "valid"],
        ["cat <<EOF\nexit 1\nEOF", "valid"],
    ])("%s", (source, status) => {
        expect(checkNativeSyntax("bash", source, bash, limits).status).toBe(status);
    });
    it("does not inherit startup files or leak input", () => {
        const call = vi.spyOn(child, "spawnSync");
        try {
            const result = checkNativeSyntax("bash", "if private_label; then", bash, limits);
            expect(result).toMatchObject({ status: "invalid", line: 2 });
            expect(JSON.stringify(result)).not.toContain("private_label");
            expect(call.mock.calls[0][1]).toEqual(["--noprofile", "--norc", "-n", "-s"]);
            expect(call.mock.calls[0][2]?.env).toEqual({ LC_ALL: "C" });
        } finally { call.mockRestore(); }
    });
});

describe.skipIf(!swift)("Swift frontend syntax only", () => {
    it.each([
        ["import MissingProject\nlet v = unknown()", "valid"],
        ["#if DEBUG\nlet x = 1\n#else\nlet x = 2\n#endif", "valid"],
        ["#if os(iOS)\nlet broken =\n#else\nlet x = 1\n#endif", "invalid"],
        ["#if DEBUG\nlet x = 1", "invalid"],
        ["func f( {", "invalid"],
    ])("%s", (source, status) => {
        expect(checkNativeSyntax("swift", source, swift!, limits).status).toBe(status);
    });
    it("does not classify timeout as invalid Swift", () => {
        expect(checkNativeSyntax("swift", "let x =", swift!, { ...limits, timeoutMs: 1 }).reason).toBe("timeout");
    });
});
