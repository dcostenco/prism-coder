import { it, expect } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { catalogCheck } from "../../src/appcheck/projectCatalog.js";
import { loadProjectCheck } from "../../src/tools/appCheckHandler.js";
import { specDigest } from "../../src/appcheck/specDigest.js";
import { JOURNEY, ORIGIN, PINNED, SIGNATURE } from "./browserDouble.js";
const doc = { origin: ORIGIN, start: "/list.html", spec: JOURNEY, spec_digest: specDigest(JOURNEY).test_id,
    configs: ["M390"], pinned_assets: PINNED, reproduction_signature: SIGNATURE };
const home = realpathSync(mkdtempSync(join(tmpdir(), "catalog-")));
const workspace = join(home,"app");
const catalog = join(home,".prism-mcp","app-checks.json");
mkdirSync(join(home,".prism-mcp")); mkdirSync(workspace);
const entry = {workspace,criteria:doc};

it("ignores repo files, matches canonical workspace only, freezes contents and rejects ambiguity", () => {
    writeFileSync(join(workspace,"app-checks.json"), JSON.stringify([entry]));
    expect(catalogCheck(workspace,home).mode).toBe("ordinary");
    writeFileSync(catalog,JSON.stringify([entry]));
    const link = join(home,"alias");
    symlinkSync(workspace,link);
    const frozen = catalogCheck(link,home);
    expect(frozen.mode).toBe("acceptance");
    expect(Object.isFrozen(frozen)).toBe(true);
    mkdirSync(join(workspace,"child"));
    expect(catalogCheck(join(workspace,"child"),home).mode).toBe("ordinary");
    for(const data of ["{","null","[{}]",JSON.stringify([entry,entry]),JSON.stringify([{workspace,criteria:{...doc,spec_digest:"stale"}}])]){
        writeFileSync(catalog,data);
        expect(catalogCheck(workspace,home).mode).toBe("unavailable");
    }
    if(frozen.mode==="acceptance") expect(frozen.criteria.test_id).toBe(doc.spec_digest);
});

it("preserves explicit startup modes", () => {
    expect(loadProjectCheck({PRISM_APP_CHECK_ACCEPTANCE:"harness"}).mode).toBe("ordinary");
    expect(loadProjectCheck({PRISM_APP_CHECK_PROJECT:""}).mode).toBe("unavailable");
});
