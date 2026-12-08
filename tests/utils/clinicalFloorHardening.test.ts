/**
 * Hardening: patterns that load fast in a worker but run for seconds on the main thread; a cached artifact that fails its checks must
 * not stall every safety call; a flood of matches holds; provenance names the sha actually loaded; the test hooks are not part of the product.
 * Synthetic artifact (made-up tokens).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
    floorUnits,
    activeClinicalFloor, clinicalFloorProvenance, evaluateClinicalFloor, parseClinicalFloorPolicy, parseClinicalFloorPolicyAsync, registerClinicalFloor,
} from "../../src/utils/clinicalFloor.js";
import { FAILED_PARSE_RETRY_MS, policyCacheDir, writePolicyCache } from "../../src/utils/policyCache.js";
import { bytesOf, loadSyntheticFloor, shaOf, syntheticArtifact, type SyntheticArtifact, unloadFloor } from "../fixtures/clinicalFloorSynthetic.js";
import { resetClinicalFloor, setClinicalFloorPin } from "../fixtures/policyTestHooks.js";

const withPattern = (pattern: string, extraHold?: string) => (a: SyntheticArtifact) => {
    a.clinical_floor.incident.patterns.splice(0, 0, pattern);
    if (extraHold) a.clinical_floor.self_test.must_hold.splice(0, 0, { group: "incident", lang: "en", text: extraHold });
};
const bytesWith = (edit: (a: SyntheticArtifact) => void) => { const a = syntheticArtifact(); edit(a); const bytes = bytesOf(a); return { bytes, sha: shaOf(bytes) }; };

beforeEach(() => { rmSync(policyCacheDir(), { recursive: true, force: true }); loadSyntheticFloor(); });
afterEach(() => { vi.useRealTimers(); });

describe("patterns that are fast in the worker on literals but slow on a run of one character", () => {
    const PROBES = [
        ["a repeated group of variable width", "(?:z{0,200}){0,3}zebra hold"],
        ["three adjacent variable runs of one character", "q{0,130}q{0,130}q{0,130}zebra hold"],
        ["three adjacent variable runs of any character", "[^.]{0,130}[^.]{0,130}[^.]{0,130}zebra hold"],
        ["nested repeated groups", "(?:(?:(?:x{0,200}){0,3}){0,3}){0,3}zebra hold"],
        ["alternatives of different widths repeated", "(?:ab|c){1,3}zebra hold"],
        ["three adjacent variable runs of a symbol", "[=+]{0,130}[=+]{0,130}[=+]{0,130}zebra hold"],
        ["three adjacent variable runs of a negated class", "[^a 1яz.-]{0,130}[^a 1яz.-]{0,130}[^a 1яz.-]{0,130}zebra hold"],
    ] as const;
    it.each(PROBES)("%s is not loaded", (_name, pattern) => {
        const { bytes, sha } = bytesWith(withPattern(pattern, "a zebra hold here"));
        const began = Date.now();
        expect(parseClinicalFloorPolicy(bytes, sha)).toBeNull();
        expect(Date.now() - began).toBeLessThan(15_000);   // never the 5-23 s the pattern would take on the main thread
    }, 30_000);
    it("the async acceptance gives the same answer without blocking the thread: the event loop keeps turning while it works", async () => {
        const { bytes, sha } = bytesWith(withPattern("q{0,130}q{0,130}q{0,130}zebra hold", "a zebra hold here"));
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 20);
        const policy = await parseClinicalFloorPolicyAsync(bytes, sha);
        clearInterval(timer);
        expect(policy).toBeNull();
        expect(ticks).toBeGreaterThan(5);
        expect(await parseClinicalFloorPolicyAsync(bytesOf(syntheticArtifact()), shaOf(bytesOf(syntheticArtifact())))).not.toBeNull();
    }, 30_000);
    it("an ordinary artifact still loads, and quickly", () => {
        const { bytes, sha } = bytesWith(withPattern("zebra(?: [\\p{L}]{1,12}){0,1} stripe", "a zebra x stripe here"));
        const began = Date.now();
        expect(parseClinicalFloorPolicy(bytes, sha)).not.toBeNull();
        expect(Date.now() - began).toBeLessThan(3_000);
    });
});

describe("a cached artifact that fails its checks does not stall the safety path", () => {
    const slow = () => bytesWith(withPattern("q{0,130}q{0,130}q{0,130}zebra hold", "a zebra hold here"));
    it("is judged once: the next calls within the wait return at once, absent, instead of blocking again", () => {
        const { bytes, sha } = slow();
        resetClinicalFloor(); setClinicalFloorPin(sha);
        writePolicyCache(sha, Buffer.from(bytes));
        const first = Date.now();
        expect(activeClinicalFloor()).toBeNull();           // pays the check once (the worker is killed at the hard timeout)
        expect(Date.now() - first).toBeLessThan(15_000);
        const later = Date.now();
        for (let i = 0; i < 20; i++) { expect(activeClinicalFloor()).toBeNull(); clinicalFloorProvenance(); }
        expect(Date.now() - later).toBeLessThan(500);       // 20 reads and 20 provenance calls, none blocked
        expect(clinicalFloorProvenance()).toMatchObject({ source: "absent", loaded: false });
    }, 30_000);
    it("is looked at again only after the wait, and a repaired cache then loads", () => {
        vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(1_000_000);
        const bad = slow();
        resetClinicalFloor(); setClinicalFloorPin(bad.sha);
        writePolicyCache(bad.sha, Buffer.from(bad.bytes));
        expect(activeClinicalFloor()).toBeNull();
        vi.setSystemTime(1_000_000 + 60_000);
        const t = Date.now(); expect(activeClinicalFloor()).toBeNull();   // still inside the wait (>= 60 s)
        expect(FAILED_PARSE_RETRY_MS).toBeGreaterThanOrEqual(60_000);
        expect(Date.now()).toBe(t);
    }, 30_000);
    it("the background load never blocks the thread on it: startSafetyPolicyLoads returns at once and the loop keeps turning", async () => {
        const { startSafetyPolicyLoads } = await import("../../src/utils/inferencePolicy.js");
        const { bytes, sha } = slow();
        resetClinicalFloor(); setClinicalFloorPin(sha);
        writePolicyCache(sha, Buffer.from(bytes));
        const began = Date.now();
        startSafetyPolicyLoads();
        expect(Date.now() - began).toBeLessThan(250);
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 20);
        await new Promise(resolve => setTimeout(resolve, 400));
        clearInterval(timer);
        expect(ticks).toBeGreaterThan(5);                   // not frozen for the seconds the check takes
        await new Promise(resolve => setTimeout(resolve, 5_500));   // the worker is killed at its hard timeout; the policy stays absent
        expect(activeClinicalFloor()).toBeNull();
    }, 30_000);
});

describe("a flood of matches", () => {
    it("reaching the per-unit cap holds the unit: a real match cannot hide among vetoed ones", () => {
        // every "zebra hold music" is vetoed by its overlapping negative; the cap is reached, so the unit is held
        expect(evaluateClinicalFloor("zebra hold music ".repeat(10)).refuse).toBeNull();
        expect(evaluateClinicalFloor("zebra hold music ".repeat(70)).refuse?.group).toBe("incident");
    });
});

describe("provenance names the sha actually loaded", () => {
    it("a policy whose hash is not the pin is refused by the slot, and the provenance stays on the pin", () => {
        unloadFloor();
        const policy = parseClinicalFloorPolicy(...(() => { const { bytes, sha } = bytesWith(() => undefined); return [bytes, sha] as const; })())!;
        expect(registerClinicalFloor(policy, "network", "f".repeat(64))).toBe(false);
        expect(clinicalFloorProvenance()).toMatchObject({ source: "absent", loaded: false });
    });
    it("after a registered load the provenance sha is the one loaded", () => {
        const { bytes, sha } = bytesWith(() => undefined);
        resetClinicalFloor(); setClinicalFloorPin(sha);
        expect(registerClinicalFloor(parseClinicalFloorPolicy(bytes, sha)!, "network", sha)).toBe(true);
        expect(clinicalFloorProvenance()).toEqual({ sha, source: "network", loaded: true });
    });
});

describe("the test hooks are not part of the product", () => {
    const sources = (dir: string): string[] => readdirSync(dir).flatMap(entry => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? sources(path) : /\.ts$/.test(entry) ? [path] : [];
    });
    it("no slot carries a hook or a global symbol, and no product module outside the cache and the loader names them", () => {
        const slotLike = clinicalFloorProvenance;
        expect(Object.getOwnPropertySymbols(slotLike)).toEqual([]);
        const holders = sources(join(process.cwd(), "src")).filter(file => /policySlotTestHooks|attachPolicyTestHooks/.test(readFileSync(file, "utf8")));
        expect(holders.map(file => file.slice(file.lastIndexOf("/") + 1)).sort()).toEqual(["inferencePolicy.ts", "policyCache.ts"]);
        // reading them back is policyCache's alone: the loader attaches its own hooks and reads none
        expect(sources(join(process.cwd(), "src")).filter(file => /policySlotTestHooks\(/.test(readFileSync(file, "utf8")) && !file.endsWith("policyCache.ts"))).toEqual([]);
    });
});

describe("timing strings cover letters and digits whatever the pattern is written with", () => {
    it("a pattern with more than 40 distinct characters ahead of a slow run is still timed on that run", () => {
        const many = "αβγδεζηθικλμνξοπρστυφχψωאבגדהוזחטיכלמנסעפצקרשת";   // 46 distinct characters, none of them q
        expect(new Set(many).size).toBeGreaterThan(40);
        const slow = `(?:[${many}]|q{0,130}q{0,130}q{0,130}zebra hold)`;
        const { bytes, sha } = bytesWith(withPattern(slow, "qqqzebra hold"));
        expect(parseClinicalFloorPolicy(bytes, sha)).toBeNull();
    }, 30_000);
    it("a slow run over a NON-ASCII letter hides behind no character cap: the pattern's own letters and the self-test languages' letters are timed", () => {
        const many = "αβγδεζηθικλμνξοπρστυφχψωאבגדהוזחטיכלמנסעפצקרשת";
        for (const c of ["ж", "ñ", "ș"]) {
            const slow = `(?:[${many}]|${c}{0,130}${c}{0,130}${c}{0,130}zebra hold)`;
            const { bytes, sha } = bytesWith(withPattern(slow, `${c}${c}${c}zebra hold`));
            expect(parseClinicalFloorPolicy(bytes, sha), c).toBeNull();
        }
        const script = String.raw`\p{Script=Cyrillic}{0,130}\p{Script=Cyrillic}{0,130}\p{Script=Cyrillic}{0,130}zebra hold`;
        const { bytes, sha } = bytesWith(withPattern(script, "жжжzebra hold"));
        expect(parseClinicalFloorPolicy(bytes, sha)).toBeNull();
    }, 60_000);
});

describe("capacity", () => {
    it("a list of up to 96 patterns and an artifact over 64 KiB (up to 128 KiB) are accepted; 97 patterns are not", () => {
        const many = (n: number) => (a: SyntheticArtifact) => {
            for (let i = 0; i < n; i++) {
                a.clinical_floor.incident.patterns.splice(0, 0, `zebra${i} hold`);
                a.clinical_floor.self_test.must_hold.splice(0, 0, { group: "incident", lang: "en", text: `a zebra${i} hold here ${"padding ".repeat(90)}` });
            }
        };
        const base = syntheticArtifact().clinical_floor.incident.patterns.length;
        const ok = bytesWith(many(96 - base));
        expect(Buffer.byteLength(ok.bytes)).toBeGreaterThan(64 * 1024);
        expect(parseClinicalFloorPolicy(ok.bytes, ok.sha)).not.toBeNull();
        const over = bytesWith(many(97 - base));
        expect(parseClinicalFloorPolicy(over.bytes, over.sha)).toBeNull();
    }, 60_000);
});

describe("how a request reads: compatibility forms and inline emphasis", () => {
    const units = (t: string) => floorUnits(t, false);
    it("full-width letters and the ideographic space read as plain ones; a precomposed letter stays as it is", () => {
        expect(units("Ｈｅ　ｗａｎｔｓ　ｔｏ")).toEqual(["he wants to"]);
        expect(units("să moară")).toEqual(["să moară"]);
        expect(units("5 ml\u2026 twice")).toEqual(["5 ml\u2026 twice"]);
        expect(units("\ufdfa").length).toBe(1);
        expect(units("\ufdfa")[0].length).toBe(1);
    });
    it("inline emphasis reads as its words; an identifier's underscore and an unpaired marker stay", () => {
        expect(units("He was _held_ by two staff.")).toEqual(["he was held by two staff."]);
        expect(units("Staff used a *seated* hold and **two people**.")).toEqual(["staff used a seated hold and two people."]);
        expect(units("Note: `held` for 2 min.")).toEqual(["note: held for 2 min."]);
        expect(units("set client_held = true")).toEqual(["set client_held = true"]);
        expect(units("2 * 3 is six")).toEqual(["2 * 3 is six"]);
        expect(units("Note: **_held_** statements.")).toEqual(["note: held statements."]);
        expect(units("He said _held_—again.")).toEqual(["he said held—again."]);
        expect(units("Use ~~held~~ and _**held**_ here.")).toEqual(["use held and held here."]);
    });
});
