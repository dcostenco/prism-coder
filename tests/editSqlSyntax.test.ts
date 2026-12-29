import { describe, expect, it } from "vitest";
import { checkSqlSyntax } from "../src/utils/editSqlSyntax.js";

const tools = { python: process.env.TEST_PG_PYTHON ?? "", library: process.env.TEST_PG_LIBRARY ?? "" };
const limits = { inputBytes: 65536, outputBytes: 1024, timeoutMs: 5000 };
const check = (source: string) => checkSqlSyntax(source, tools, limits);

it("never validates only the prefix before a NUL", () => {
    expect(check("SELECT 1;\0SELECT (").status).toBe("invalid");
});
it("requires explicit trusted tool paths and checks the input budget first", () => {
    const absent = { python: "python3", library: "." };
    expect(checkSqlSyntax("select 1", absent, limits).reason).toBe("parser_unavailable");
    expect(checkSqlSyntax("東京", absent, { ...limits, inputBytes: 5 }).reason).toBe("limit");
});

describe.skipIf(!tools.python || !tools.library)("offline PostgreSQL parser", () => {
    it.each([
        ["BEGIN; CREATE TABLE invoices (id int); COMMIT;", "valid"],
        ["SELECT $tag$ SELECT ( ; $tag$;", "valid"],
        ["SELECT (", "invalid"],
        ["SELECT $tag$unclosed;", "invalid"],
        ["DO $$ BEGIN PERFORM 1; END $$;", "valid"],
        ["CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $f$ BEGIN RETURN 1; END $f$;", "valid"],
        ["CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN (; END $$;", "invalid"],
        ["SELECT '東京'; DO $$ BEGIN END $$; DO $$ BEGIN IF THEN END; $$;", "invalid"],
        ["CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT ( $$;", "unchecked"],
        ["DO LANGUAGE plpython3u $$pass$$;", "unchecked"],
    ])("%s", (source, status) => {
        const result = check(source);
        expect(result.status).toBe(status);
        expect(JSON.stringify(result)).not.toContain(source);
    });
    it("distinguishes timeout from bad SQL", () => {
        expect(checkSqlSyntax("SELECT (", tools, { ...limits, timeoutMs: 1 }).reason).toBe("timeout");
    });
});

describe.skipIf(!tools.python || !tools.library)("PostgreSQL error positions", () => {
    it.each([
        ["SELEC 1", 1, 1],
        ["SELECT '東京';\nSELECT 1 + ;", 2, 12],
        ["SELECT '🦊';\r\nSELECT 1 + ;", 2, 12],
        ["SELECT (", 1, 9],
    ] as const)("preserves character positions from outer SQL without source text", (source, line, column) => {
        expect(check(source)).toEqual({parser:"pglast",status:"invalid",reason:"syntax_error",line,column});
    });
    it("does not invent a file coordinate for an embedded procedural diagnostic", () => {
        expect(check("SELECT 1; DO $$ BEGIN IF THEN END; $$;"))
            .toEqual({parser:"pglast",status:"invalid",reason:"syntax_error"});
    });
});
