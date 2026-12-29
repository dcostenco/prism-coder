import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const run = (input: string) => {
    const call = spawnSync(process.execPath, [resolve("dist/editCheck.js")], {
        input, encoding: "utf8", timeout: 15000, env: {},
    });
    expect(call.status).toBe(0);
    expect(call.stderr).toBe("");
    expect(call.stdout).not.toContain("privateMarker");
    return JSON.parse(call.stdout);
};
const valid = { id: 5, path: "privateMarker.ts", text: "throw Error('privateMarker');" };
const batch = (...targets: unknown[]) => run(JSON.stringify({ version: 1, targets }));

it("checks reconstructed scripts together, returning positions without paths or code", () => {
    const result = batch(valid, { id: 1, path: "a.mjs", text: "const n: number = 1;" });
    expect(result).toMatchObject({ version: 1, status: "invalid", targets: [
        { id: 5, parser: "typescript", status: "valid", reason: "parsed" },
        { id: 1, parser: "typescript", status: "invalid", reason: "syntax_error", line: 1, column: expect.any(Number) },
    ] });
}, 20000);

it("never silently interprets unsupported or conflicting dialects as validated", () => {
    expect(batch(valid, { ...valid, id: 2, path: "a.py" }, { ...valid, id: 4, dialect: "js" }))
        .toMatchObject({ status: "unchecked", targets: [{ status: "valid" }, { status: "unchecked" }, { status: "unchecked" }] });
}, 20000);

it("rejects malformed, oversized, duplicate and wrong-version packets without echoing them", () => {
    for (const reply of [run("privateMarker"), run(JSON.stringify({ version: 2, targets: [valid] })),
        batch(valid, valid), batch({ ...valid, text: null }), batch({ ...valid, text: " ".repeat(65536) })]) {
        expect(reply).toEqual({ version: 1, status: "unchecked", targets: [] });
    }
}, 20000);

it("checks Python and TypeScript in answer order using only the caller's interpreter", () => {
    const python = spawnSync("python3", ["-I", "-S", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
    expect(python).toBeTruthy();
    const py = { id: 3, path: "privateMarker.py", text: "raise RuntimeError('privateMarker')" };
    const input = JSON.stringify({ version: 1, python, targets: [py, valid, { ...py, id: 8, text: "return 2" }] });
    expect(run(input)).toMatchObject({ status: "unchecked", targets: [
        { id: 3, reason: "parser_unavailable" }, { id: 5, status: "valid" }, { id: 8, reason: "parser_unavailable" },
    ] });
    const call = spawnSync(process.execPath, [resolve("dist/editCheck.js"), "--python", python], { input, encoding: "utf8", env: {}, timeout: 15000 });
    expect(call.status).toBe(0);
    expect(call.stderr).toBe("");
    expect(call.stdout).not.toContain("privateMarker");
    expect(JSON.parse(call.stdout)).toMatchObject({ status: "invalid", targets: [
        { id: 3, parser: "python", status: "valid" }, { id: 5, parser: "typescript", status: "valid" },
        { id: 8, parser: "python", status: "invalid", reason: "syntax_error", line: 1 },
    ] });
}, 20000);

it("uses the same case-insensitive modes as the inference gate", () => {
    const modes = ["TS","TsX","Js","JSX","MJS","CjS","MTS","CtS"];
    const result = batch(...modes.map((ext, id) => ({
        id, path: "module." + ext, dialect: ext.toUpperCase(), text: "const n = ;",
    })), {id: 10, path: "run.PY", text: "return 1"});
    expect(result.targets.slice(0,8).map((t: {status:string}) => t.status)).toEqual(modes.map(() => "invalid"));
    expect(result.targets[8]).toMatchObject({id:10, parser:"python", reason:"parser_unavailable"});
});

it("does not attribute unsupported files or conflicting dialects to a script parser", () => {
    const result = batch({ ...valid, id: 7, path: "report.sql" }, valid,
        { ...valid, id: 8, path: "build.sh" }, { ...valid, id: 9, path: "App.swift" },
        { ...valid, id: 10, dialect: "js" });
    expect(result.status).toBe("unchecked");
    expect(result.targets.map((t: {id:number}) => t.id)).toEqual([7,5,8,9,10]);
    for (const t of result.targets) {
        if (t.id === 5) expect(t).toMatchObject({parser:"typescript", status:"valid"});
        else expect(t).toEqual({id:t.id, status:"unchecked", reason:"unsupported"});
    }
});

function nativeBatch(args: string[], targets: unknown[]) {
    const call = spawnSync(process.execPath, [resolve("dist/editCheck.js"), ...args], {
        input: JSON.stringify({version:1, targets}), encoding:"utf8", timeout:15000, env:{},
    });
    expect(call.status).toBe(0);
    expect(call.stderr).toBe("");
    expect(call.stdout).not.toContain("privateMarker");
    return JSON.parse(call.stdout);
}

it("distinguishes configured unavailable native parsers and rejects duplicate options", () => {
    const missing = resolve("missing-native-test");
    const targets = [{id:1,path:"Example.SWIFT",text:"let x = 1"}, {id:2,path:"build.BASH",text:"exit 1"}];
    expect(nativeBatch(["--swift-frontend",missing,"--bash",missing], targets)).toMatchObject({
        status:"unchecked",targets:[{id:1,reason:"parser_unavailable"},{id:2,reason:"parser_unavailable"}],
    });
    expect(nativeBatch(["--bash",missing,"--bash",missing],targets).targets).toEqual([]);
});

it.skipIf(process.platform !== "darwin")("routes Swift and Bash with scripts without assuming sh is Bash", () => {
    const swift = spawnSync("/usr/bin/xcrun", ["--find","swift-frontend"],{encoding:"utf8"}).stdout.trim();
    expect(swift).toBeTruthy();
    const args = ["--bash","/bin/bash","--swift-frontend",swift];
    const targets = [
        {id:1,path:"build.bash",text:"exit 42"},valid,
        {id:4,path:"View.swift",text:"let a = "},
        {id:3,path:"other.sh",text:"echo hi"},
        {id:2,path:"broken.bash",text:"if true; then"},
        {id:6,path:"Order.SWIFT",text:"import MissingProject\nlet v = unknown()"},
    ];
    expect(nativeBatch(args,targets)).toMatchObject({status:"invalid",targets:[
        {id:1,status:"valid",parser:"bash"},{id:5,status:"valid",parser:"typescript"},
        {id:4,status:"invalid",parser:"swift"},{id:3,status:"unchecked",reason:"unsupported"},
        {id:2,status:"invalid",parser:"bash"},{id:6,status:"valid",parser:"swift"},
    ]});
},20000);

it("requires host-selected SQL tooling without relying on paths in the request", () => {
    const target = {id:1,path:"migration.sql",text:"SELECT 1;"};
    const missing = resolve("missing-pglast-fixture");
    expect(nativeBatch(["--pglast-library",missing],[target])).toMatchObject({
        status:"unchecked", targets:[{id:1,parser:"pglast",reason:"parser_unavailable"}],
    });
    expect(run(JSON.stringify({version:1,python:"privateMarker",library:missing,targets:[target]})))
        .toEqual({version:1,status:"unchecked",targets:[{id:1,status:"unchecked",reason:"unsupported"}]});
});

it.skipIf(!process.env.TEST_PG_PYTHON || !process.env.TEST_PG_LIBRARY)("checks SQL and embedded PL/pgSQL separately in a mixed batch", () => {
    const args = ["--python",process.env.TEST_PG_PYTHON!, "--pglast-library",process.env.TEST_PG_LIBRARY!];
    const sql = (id:number,text:string) => ({id,text,path:"privateMarker.SQL"});
    expect(nativeBatch(args,[
        sql(2,"SELECT '東京'; DO $$ BEGIN PERFORM 1; END $$;"), valid,
        sql(6,"SELECT ("), sql(0,"DO $$ BEGIN IF THEN END; $$;"),
        sql(9,"CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT ( $$;"),
        {id:7,path:"job.py",text:"print(1)"},
    ])).toMatchObject({status:"invalid",targets:[
        {id:2,parser:"pglast",status:"valid"}, {id:5,parser:"typescript",status:"valid"},
        {id:6,parser:"pglast",reason:"syntax_error"},{id:0,parser:"pglast",reason:"syntax_error"},
        {id:9,status:"unchecked",reason:"unsupported"}, {id:7,parser:"python",status:"valid"},
    ]});
},20000);

it("checks initializers and preserves declaration file context in a batch", () => {
    const result = batch(...["a.mjs", "a.ts", "a.d.ts", "b.d.mts", "c.d.cts"].map((path, id) =>
        ({ id, path, text: id ? "export const n: number;" : "const a;" })));
    expect(result.targets.map((t: { status: string }) => t.status)).toEqual(["invalid", "invalid", "valid", "valid", "valid"]);
});

it("preserves module grammar errors in an offline batch", () => {
    const result = batch(
        { id: 1, path: "rate.mjs", text: "export const rate = 1,;" },
        { id: 2, path: "load.mjs", text: "export function load(){ await work(); }" },
        { id: 3, path: "ok.mjs", text: "export async function load(){ await work(); }" },
    );
    expect(result.targets.map((t: { status: string }) => t.status)).toEqual(["invalid", "invalid", "valid"]);
});
