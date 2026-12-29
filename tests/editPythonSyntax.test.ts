import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkPythonSyntax } from "../src/utils/editPythonSyntax.js";

vi.mock("node:child_process", async importOriginal => {
    const real = await importOriginal<typeof import("node:child_process")>();
    return { ...real, spawnSync: vi.fn(real.spawnSync) };
});

const python = spawnSync("python3", ["-I", "-S", "-c", "import sys; print(sys.executable)"],
    { encoding: "utf8" }).stdout?.trim();
const limits = { inputBytes: 65536, outputBytes: 1024, timeoutMs: 5000 };

describe("offline complete Python modules", () => {
    it("requires an absolute interpreter and reports missing tools as unchecked", () => {
        for (const path of ["python3", "", join(process.cwd(), "nonexistent-test-interpreter")]) {
            expect(checkPythonSyntax("x =", path, limits)).toMatchObject({
                status: "unchecked", reason: "parser_unavailable",
            });
        }
    });

    it("rejects oversized UTF-8 before launching", () => {
        const launch = vi.mocked(spawnSync);
        launch.mockClear();
        expect(checkPythonSyntax("#東京", process.execPath, { ...limits, inputBytes: 6 }).reason).toBe("limit");
        expect(launch).not.toHaveBeenCalled();
    });

    it("parses and compiles once without executing imports, annotations or top-level statements", () => {
        expect(python).toBeTruthy();
        const launch = vi.mocked(spawnSync);
        launch.mockClear();
        const source = 'import no_such_dependency\r\nlabel = "東京"\r\nraise RuntimeError(label)';
        expect(checkPythonSyntax(source, python, limits)).toEqual({ parser: "python", status: "valid", reason: "parsed" });
        expect(launch).toHaveBeenCalledTimes(1);
        expect(launch).toHaveBeenCalledWith(python, ["-I", "-S", "-c", expect.any(String)],
            expect.objectContaining({ input: source, env: {}, killSignal: "SIGKILL" }));
    });

    it.each(["value = (", "return 42", "continue", "  print(0)"])("rejects syntax or compile error %s", bad => {
        const result = checkPythonSyntax("# private label\n" + bad, python, limits);
        expect(result).toMatchObject({ parser: "python", status: "invalid", reason: "syntax_error", line: 2 });
        expect(JSON.stringify(result)).not.toContain("private");
    });

    it("distinguishes deadline and output exhaustion from invalid Python", () => {
        expect(checkPythonSyntax("x =", python, { ...limits, timeoutMs: 1 }).reason).toBe("timeout");
        expect(checkPythonSyntax("x =", python, { ...limits, outputBytes: 1 }).reason).toBe("limit");
    });

    it("does not classify a crashed interpreter as a syntax error", () => {
        vi.mocked(spawnSync).mockReturnValueOnce({ status: 1, stdout: "", stderr: "source" } as ReturnType<typeof spawnSync>);
        expect(checkPythonSyntax("pass", process.execPath, limits)).toEqual({
            parser: "python", status: "unchecked", reason: "parser_error",
        });
    });
});
