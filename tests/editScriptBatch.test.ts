import { describe, expect, it, vi } from "vitest";
import child from "node:child_process";
import { checkScriptBatch } from "../src/utils/editScriptBatch.js";

const limits = { inputBytes: 65536, outputBytes: 4096, timeoutMs: 10000, heapMiB: 128 };
const targets = [
    { id: 3, mode: "ts", code: 'throw Error("never expose this");' },
    { id: 7, mode: "jsx", code: "export default <X/>;" },
];

describe("offline script batch", () => {
    it("checks a mixed batch in one process without exposing source", () => {
        const call = vi.spyOn(child, "spawnSync");
        try {
            const result = checkScriptBatch([...targets, { id: 9, mode: "js", code: "const x: number = 2;" }], limits);
            expect(result.status).toBe("invalid");
            expect(result.targets.map(t => t.id)).toEqual([3, 7, 9]);
            expect(result.targets.map(t => t.status)).toEqual(["valid", "valid", "invalid"]);
            expect(result.targets[2]).toMatchObject({ parser: "typescript", line: 1, column: 10 });
            expect(JSON.stringify(result)).not.toContain("never expose");
            expect(call).toHaveBeenCalledTimes(1);
            const [, args, options] = call.mock.calls[0];
            expect(JSON.stringify(args)).not.toContain("never expose");
            expect(options).toMatchObject({ env: {}, timeout: limits.timeoutMs, killSignal: "SIGKILL" });
            expect(Object.keys(options!.env!)).toEqual([]);
        } finally { call.mockRestore(); }
    });

    it.each([
        [{ timeoutMs: 1 }, "timeout"],
        [{ timeoutMs: 0 }, "limit"],
        [{ outputBytes: 8 }, "limit"],
        [{ inputBytes: 80 }, "limit"],
    ] as const)("fails the entire batch on %j", (override, reason) => {
        const result = checkScriptBatch(targets, { ...limits, ...override });
        expect(result.status).toBe("unchecked");
        expect(result.targets.map(t => t.reason)).toEqual([reason, reason]);
    });

    it("rejects repeated IDs before spawning", () => {
        expect(() => checkScriptBatch([targets[0], targets[0]], limits)).toThrow();
    });
});

it("discards partial or inconsistent worker replies without accepting any sibling", () => {
    const call = vi.spyOn(child, "spawnSync");
    const a = { id: 3, status: "valid", reason: "parsed", parser: "typescript" };
    const b = { ...a, id: 7 };
    try {
        for (const reply of [
            { version: 2, targets: [a, b] },
            { version: 1, targets: [a] },
            { version: 1, targets: [a, a] },
            { version: 1, targets: [a, { ...b, reason: "timeout" }] },
            { version: 1, targets: [a, { ...b, status: "invalid", reason: "syntax_error" }] },
        ]) {
            call.mockReturnValueOnce({ status: 0, stdout: JSON.stringify(reply) } as ReturnType<typeof child.spawnSync>);
            const result = checkScriptBatch(targets, limits);
            expect(result.status).toBe("unchecked");
            expect(result.targets.map(t => t.reason)).toEqual(["parser_error", "parser_error"]);
        }
    } finally { call.mockRestore(); }
});

it.each([
    ["valid", "parsed"], ["invalid", "syntax_error"], ["unchecked", "timeout"],
])("rejects an array in place of the worker's %s status", (status, reason) => {
    const call = vi.spyOn(child, "spawnSync");
    try {
        const reply = { version: 1, targets: [{ id: 3, parser: "typescript", status: [status], reason }] };
        call.mockReturnValueOnce({ status: 0, stdout: JSON.stringify(reply) } as ReturnType<typeof child.spawnSync>);
        const result = checkScriptBatch([targets[0]], limits);
        expect(result.status).toBe("unchecked");
        expect(result.targets).toEqual([{ id: 3, status: "unchecked", reason: "parser_error" }]);
    } finally { call.mockRestore(); }
});
