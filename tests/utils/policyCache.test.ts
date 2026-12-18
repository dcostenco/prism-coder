/** The sha-verified on-disk policy cache and the slot a pinned policy lives in. The test HOME is a per-process empty folder (tests/setup.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createPolicySlot, policySlotTestHooks, policyCacheDir, POLICY_CACHE_MAX_BYTES, readPolicyCache, readUnservedMarker, writePolicyCache } from "../../src/utils/policyCache.js";

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const BYTES = Buffer.from(JSON.stringify({ synthetic: "zebra" }));
const SHA = sha(BYTES);
const ACCOUNT = sha("synthetic-account");

beforeEach(() => { rmSync(policyCacheDir(), { recursive: true, force: true }); });
afterEach(() => { vi.useRealTimers(); });

describe("writePolicyCache / readPolicyCache", () => {
    it("writes a 0700 directory and a 0600 file named by the hash, and reads the exact bytes back", () => {
        expect(writePolicyCache(SHA, BYTES)).toBe(true);
        expect(statSync(policyCacheDir()).mode & 0o777).toBe(0o700);
        expect(statSync(join(policyCacheDir(), `${SHA}.json`)).mode & 0o777).toBe(0o600);
        expect(readPolicyCache(SHA)?.equals(BYTES)).toBe(true);
        expect(readdirSync(policyCacheDir())).toEqual([`${SHA}.json`]);   // no temp file left behind
    });
    it("tightens a directory that already exists with looser permissions", () => {
        mkdirSync(policyCacheDir(), { recursive: true, mode: 0o755 });
        chmodSync(policyCacheDir(), 0o755);
        expect(writePolicyCache(SHA, BYTES)).toBe(true);
        expect(statSync(policyCacheDir()).mode & 0o777).toBe(0o700);
    });
    it("is not under the settings or session-export locations: it sits in its own folder of the data directory", () => {
        expect(policyCacheDir()).toBe(join(process.env.HOME!, ".prism-mcp", "policy-cache"));
    });
    it("refuses to write bytes that do not hash to the name, an empty or oversized body, or a non-hash name", () => {
        expect(writePolicyCache(sha("other"), BYTES)).toBe(false);
        expect(writePolicyCache(SHA, Buffer.alloc(0))).toBe(false);
        expect(writePolicyCache("not-a-hash", BYTES)).toBe(false);
        const big = Buffer.alloc(POLICY_CACHE_MAX_BYTES + 1, 97);
        expect(writePolicyCache(sha(big), big)).toBe(false);
        expect(readPolicyCache(SHA)).toBeNull();
    });
    it("a file whose bytes are not the named artifact is no policy (a tampered cache is ignored)", () => {
        writePolicyCache(SHA, BYTES);
        writeFileSync(join(policyCacheDir(), `${SHA}.json`), Buffer.from("{}"));
        expect(readPolicyCache(SHA)).toBeNull();
    });
    it("a symlink in the cache is never followed", () => {
        mkdirSync(policyCacheDir(), { recursive: true, mode: 0o700 });
        const real = join(policyCacheDir(), "real.bin");
        writeFileSync(real, BYTES);
        symlinkSync(real, join(policyCacheDir(), `${SHA}.json`));
        expect(lstatSync(join(policyCacheDir(), `${SHA}.json`)).isSymbolicLink()).toBe(true);
        expect(readPolicyCache(SHA)).toBeNull();
    });
    it("missing, oversized or malformed names read as absent, never as an error", () => {
        expect(readPolicyCache(SHA)).toBeNull();
        expect(readPolicyCache("../../etc/passwd")).toBeNull();
        mkdirSync(policyCacheDir(), { recursive: true, mode: 0o700 });
        const big = Buffer.alloc(POLICY_CACHE_MAX_BYTES + 10, 97);
        writeFileSync(join(policyCacheDir(), `${sha(big)}.json`), big);
        expect(readPolicyCache(sha(big))).toBeNull();
    });
});

describe("non-regular cache files", () => {
    beforeEach(() => { mkdirSync(policyCacheDir(), { recursive: true, mode: 0o700 }); });

    it("does not follow a symlink to a valid unserved marker", () => {
        const real = join(policyCacheDir(), "marker.json");
        const until = 123;
        writeFileSync(real, JSON.stringify({ account: ACCOUNT, until }));
        symlinkSync(real, join(policyCacheDir(), `${SHA}.unserved.json`));
        expect(readUnservedMarker(SHA, ACCOUNT)).toBeNull();
    });

    it("rejects a directory for either cache entry", () => {
        mkdirSync(join(policyCacheDir(), `${SHA}.json`));
        mkdirSync(join(policyCacheDir(), `${SHA}.unserved.json`));
        expect(readPolicyCache(SHA)).toBeNull();
        expect(readUnservedMarker(SHA, ACCOUNT)).toBeNull();
    });

    it.skipIf(process.platform === "win32")("rejects FIFOs without waiting for a writer", () => {
        execFileSync("mkfifo", [join(policyCacheDir(), `${SHA}.json`), join(policyCacheDir(), `${SHA}.unserved.json`)]);
        // A Vitest timeout cannot interrupt a synchronous open. Limit the child process instead.
        const source = new URL("../../src/utils/policyCache.ts", import.meta.url).href;
        const script = `import { readPolicyCache, readUnservedMarker } from ${JSON.stringify(source)};
            console.log(JSON.stringify([readPolicyCache(${JSON.stringify(SHA)}), readUnservedMarker(${JSON.stringify(SHA)}, ${JSON.stringify(ACCOUNT)})]));`;
        const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 3000 });
        expect(JSON.parse(output)).toEqual([null, null]);
    });
});

describe("a policy slot", () => {
    const parse = (text: string, expected: string) => (sha(text) === expected ? { text } : null);
    it("is absent until something verified is loaded; provenance says so", () => {
        const slot = createPolicySlot(SHA, parse);
        expect(slot.current()).toBeNull();
        expect(slot.provenance()).toEqual({ sha: SHA, source: "absent", loaded: false });
    });
    it("reads the verified disk cache by itself, synchronously, and reports source disk", () => {
        writePolicyCache(SHA, BYTES);
        const slot = createPolicySlot(SHA, parse);
        expect(slot.current()).toEqual({ text: BYTES.toString("utf8") });
        expect(slot.provenance()).toEqual({ sha: SHA, source: "disk", loaded: true });
    });
    it("a cache file for a different hash is not this slot's policy", () => {
        const other = Buffer.from("{\"other\":1}");
        writePolicyCache(sha(other), other);
        expect(createPolicySlot(SHA, parse).current()).toBeNull();
    });
    it("a file that is not canonical UTF-8 is no policy, even with the right hash (decoding would repair it)", () => {
        const bad = Buffer.concat([BYTES, Buffer.from([0xff, 0xfe])]);
        writePolicyCache(sha(bad), bad);
        expect(readPolicyCache(sha(bad))?.equals(bad)).toBe(true);
        expect(createPolicySlot(sha(bad), (text) => ({ text })).current()).toBeNull();
    });
    it("reports the slot's real state without any read: a policy cached on disk is disk, not absent", () => {
        writePolicyCache(SHA, BYTES);
        const slot = createPolicySlot(SHA, parse);
        expect(slot.provenance()).toEqual({ sha: SHA, source: "disk", loaded: true });
    });
    it("exposes no way to unload or re-pin a slot in its public surface", () => {
        const slot = createPolicySlot(SHA, parse);
        expect(Object.keys(slot).sort()).toEqual(["current", "currentAsync", "pinSha", "provenance", "register"]);
        expect(Object.getOwnPropertyNames(slot).some(name => name.startsWith("_"))).toBe(false);
    });
    it("does not re-judge a bad cached artifact on every sync call while a background read is in flight", async () => {
        writePolicyCache(SHA, BYTES);
        const syncParse = vi.fn(() => null);
        let finish!: () => void;
        const slow = new Promise<null>(resolve => { finish = () => resolve(null); });
        const slot = createPolicySlot(SHA, syncParse, () => slow);
        const reading = slot.currentAsync();                 // a background read starts and is still working
        for (let i = 0; i < 10; i++) expect(slot.current()).toBeNull();
        expect(syncParse).toHaveBeenCalledTimes(1);          // judged once, then the 10-minute judgement is reused
        finish(); await reading;
    });
    it("looks again on disk, but not on every call: a policy seeded after a miss appears after the retry window", () => {
        vi.useFakeTimers(); vi.setSystemTime(1_000_000);
        const slot = createPolicySlot(SHA, parse);
        expect(slot.current()).toBeNull();
        writePolicyCache(SHA, BYTES);
        expect(slot.current()).toBeNull();                 // inside the window: not re-read
        vi.setSystemTime(1_000_000 + 2_500);
        expect(slot.current()).not.toBeNull();
    });
    it("a registered network policy reports source network, and the test pin swaps the accepted hash", () => {
        const slot = createPolicySlot(SHA, parse);
        slot.register({ text: "x" }, "network", SHA);
        expect(slot.provenance()).toEqual({ sha: SHA, source: "network", loaded: true });
        const hooks = policySlotTestHooks(slot);
        hooks.setPin(sha("synthetic"));
        expect(slot.provenance()).toEqual({ sha: sha("synthetic"), source: "absent", loaded: false });
        hooks.reset();
        expect(slot.pinSha()).toBe(SHA);
    });
});
