/**
 * The background loads of the safety policies and the portal's shared hourly bucket. An UNSERVED pin (the shipped state before the content
 * exists) is looked up by the portal's non-safety branch, which spends the account's 30-an-hour policy bucket: asked every 30 seconds it
 * would starve the three other policies. A 403/404 backs the loader off for an hour (or until the account changes); other failures for 5 minutes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { createHash, scryptSync } from "node:crypto";

const { PORTAL, jwt } = vi.hoisted(() => ({ PORTAL: "https://portal.test", jwt: vi.fn<() => Promise<string | null>>() }));
vi.mock("../../src/config.js", async importOriginal => ({ ...await importOriginal<typeof import("../../src/config.js")>(), PRISM_SYNALUX_BASE_URL: PORTAL, SYNALUX_CONFIGURED: true }));
vi.mock("../../src/utils/synaluxJwt.js", () => ({ getSynaluxJwt: jwt, invalidateSynaluxJwt: vi.fn() }));
vi.mock("node:crypto", { spy: true });

import {
    SAFETY_TRANSIENT_BACKOFF_MS, SAFETY_UNSERVED_BACKOFF_MS, awaitSafetyPolicies, clearInferencePolicies, getClinicalFloorPolicy,
    getSecondReadPolicy, startSafetyPolicyLoads,
} from "../../src/utils/inferencePolicy.js";
import { policyCacheDir, writeUnservedMarker } from "../../src/utils/policyCache.js";
import { statSync } from "node:fs";
import { join } from "node:path";
import { resetClassifierAddenda, resetClinicalFloor, resetSafetyLoaders, setClinicalFloorPin } from "../fixtures/policyTestHooks.js";
import { CLASSIFIER_ADDENDA_POLICY_SHA256, CLINICAL_FLOOR_POLICY_SHA256 } from "../../src/utils/policyPins.js";
import { bytesOf, shaOf, syntheticArtifact } from "../fixtures/clinicalFloorSynthetic.js";

const HOUR = 60 * 60 * 1000;
const SECOND_READ = JSON.stringify(JSON.parse(readFileSync(new URL("../fixtures/second-read-policy.synthetic.json", import.meta.url), "utf8")));
const SECOND_READ_SHA = createHash("sha256").update(SECOND_READ).digest("hex");

/** A portal with the shared bucket: every lookup that is not a SAFETY artifact spends it, served or not; the 31st in an hour is a 429. */
function portal(options: { safety?: Map<string, string>; others?: Map<string, string>; status?: number } = {}) {
    const hits: string[] = [];
    let spent = 0;
    const fetchImpl = vi.fn(async (input: unknown) => {
        const sha = String(input).split("/").pop()!;
        hits.splice(hits.length, 0, sha);
        const safety = options.safety?.get(sha);
        if (safety !== undefined) return new Response(safety, { status: 200 });
        if (++spent > 30) return new Response("{}", { status: 429 });
        const body = options.others?.get(sha);
        return body !== undefined ? new Response(body, { status: 200 }) : new Response("{}", { status: options.status ?? 404 });
    });
    return { fetchImpl, hits, spent: () => spent };
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(10_000_000);
    rmSync(policyCacheDir(), { recursive: true, force: true });
    resetClinicalFloor(); resetClassifierAddenda(); await resetSafetyLoaders();
    jwt.mockReset(); jwt.mockResolvedValue("jwt");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("an unserved pin", () => {
    it("is asked for ONCE per hour however often loads are started, and the shared bucket keeps serving the other policies", async () => {
        const p = portal({ others: new Map([[SECOND_READ_SHA, SECOND_READ]]) });
        vi.stubGlobal("fetch", p.fetchImpl);
        for (let minute = 0; minute < 59; minute++) {
            startSafetyPolicyLoads(); startSafetyPolicyLoads();
            await awaitSafetyPolicies();
            vi.setSystemTime(10_000_000 + (minute + 1) * 60_000);
        }
        expect(p.hits.filter(sha => sha === CLINICAL_FLOOR_POLICY_SHA256)).toHaveLength(1);
        expect(p.hits.filter(sha => sha === CLASSIFIER_ADDENDA_POLICY_SHA256)).toHaveLength(1);
        // the other policies still load in that hour: the bucket was never exhausted
        expect(await getSecondReadPolicy({ fetchImpl: p.fetchImpl as unknown as typeof fetch, expectSha256: SECOND_READ_SHA })).not.toBeNull();
        // Each unserved safety pin (the two classic ones and the five thin-client kinds) spends one request an hour, plus the second read:
        // far from the 30-an-hour bucket.
        expect(p.spent()).toBeLessThanOrEqual(3 + 5);
    });
    it("with the old 30-second retry the same hour would have spent the bucket (the failure this prevents)", async () => {
        const p = portal();
        for (let i = 0; i < 40; i++) await p.fetchImpl(`${PORTAL}/api/v1/prism/inference-policy/${CLINICAL_FLOOR_POLICY_SHA256}`);
        expect((await p.fetchImpl(`${PORTAL}/x/${SECOND_READ_SHA}`)).status).toBe(429);
    });
    it("is asked again after the hour, and again at once when the account changes", async () => {
        const p = portal();
        vi.stubGlobal("fetch", p.fetchImpl);
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(2);
        vi.setSystemTime(10_000_000 + SAFETY_UNSERVED_BACKOFF_MS - 1_000);
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(2);
        clearInferencePolicies();   // a sign-in (the same account again, or another) forgets the wait, on disk too
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(4);
        vi.setSystemTime(10_000_000 + 2 * HOUR);
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(6);
    });
    it("a 403 backs off the same way", async () => {
        const p = portal({ status: 403 });
        vi.stubGlobal("fetch", p.fetchImpl);
        await awaitSafetyPolicies(); await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(2);
    });
    it("any other failure (no token, a network error, a 500) waits 5 minutes, not an hour and not 30 seconds", async () => {
        const p = portal({ status: 500 });
        vi.stubGlobal("fetch", p.fetchImpl);
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(2);
        vi.setSystemTime(10_000_000 + SAFETY_TRANSIENT_BACKOFF_MS - 1_000);
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(2);
        vi.setSystemTime(10_000_000 + SAFETY_TRANSIENT_BACKOFF_MS + 1_000);
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(4);
        expect(SAFETY_TRANSIENT_BACKOFF_MS).toBeGreaterThan(30_000);
        expect(SAFETY_TRANSIENT_BACKOFF_MS).toBeLessThan(SAFETY_UNSERVED_BACKOFF_MS);
    });
    it("no token means no request at all, and the 5-minute wait", async () => {
        jwt.mockResolvedValue(null);
        const p = portal();
        vi.stubGlobal("fetch", p.fetchImpl);
        await awaitSafetyPolicies();
        expect(p.hits).toHaveLength(0);
    });
});

describe("an unserved pin across restarts and account changes", () => {
    it("a restart does not ask again within the hour: the answer is remembered on disk, for this account", async () => {
        const first = portal();
        vi.stubGlobal("fetch", first.fetchImpl);
        await awaitSafetyPolicies();
        expect(first.hits).toHaveLength(2);
        const file = join(policyCacheDir(), `${CLINICAL_FLOOR_POLICY_SHA256}.unserved.json`);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        // a new process: memory is gone, the cache directory stays (about 15 starts an hour would otherwise spend the whole bucket)
        await resetSafetyLoaders();
        const second = portal();
        vi.stubGlobal("fetch", second.fetchImpl);
        await awaitSafetyPolicies();
        expect(second.hits).toHaveLength(0);
        // another account on the same machine is not bound by it
        vi.stubEnv("PRISM_SYNALUX_API_KEY", "a-different-account");
        await resetSafetyLoaders();
        await awaitSafetyPolicies();
        expect(second.hits).toHaveLength(2);
        // and after the hour even the first account asks again
        vi.unstubAllEnvs();
        await resetSafetyLoaders();
        vi.setSystemTime(10_000_000 + SAFETY_UNSERVED_BACKOFF_MS + 1_000);
        const third = portal();
        vi.stubGlobal("fetch", third.fetchImpl);
        await awaitSafetyPolicies();
        expect(third.hits).toHaveLength(2);
    });
    it("a load that began before an account change does not set a wait the change cleared", async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const hits: string[] = [];
        vi.stubGlobal("fetch", vi.fn(async (input: unknown) => { hits.splice(hits.length, 0, String(input)); await gate; return new Response("{}", { status: 404 }); }));
        const waiting = awaitSafetyPolicies();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(hits).toHaveLength(2);
        vi.stubEnv("PRISM_SYNALUX_API_KEY", "the-new-account");
        clearInferencePolicies();               // sign-in as another account while the old account's loads are in flight
        release();
        await waiting;
        const fresh = portal();
        vi.stubGlobal("fetch", fresh.fetchImpl);
        await awaitSafetyPolicies();
        expect(fresh.hits).toHaveLength(2);     // the stale 404 did not back the new account off
    });
});

describe("the on-disk unserved marker", () => {
    const markerFile = () => join(policyCacheDir(), `${CLINICAL_FLOOR_POLICY_SHA256}.unserved.json`);
    const storedAccount = (): string => JSON.parse(readFileSync(markerFile(), "utf8")).account;
    const legacyAccount = (url: string, key: string) => createHash("sha256").update(`${url}\0${key}`).digest("hex");

    it("derives and caches one marker account identifier per portal and API key", async () => {
        const key = "synthetic-marker-key";
        const fetchImpl = portal().fetchImpl;
        const derive = async (url: string, apiKey: string) => {
            vi.stubEnv("PRISM_SYNALUX_BASE_URL", url);
            vi.stubEnv("PRISM_SYNALUX_API_KEY", apiKey);
            clearInferencePolicies();
            await getClinicalFloorPolicy({ fetchImpl });
            return storedAccount();
        };

        vi.mocked(scryptSync).mockClear();
        const first = await derive(PORTAL, key);
        expect(first).toMatch(/^[a-f0-9]{64}$/);
        expect(first).not.toBe(legacyAccount(PORTAL, key));
        expect(await derive(PORTAL, key)).toBe(first);
        expect(await derive(PORTAL, `${key}-other`)).not.toBe(first);
        expect(await derive("https://other-portal.test", key)).not.toBe(first);
        expect(await derive(PORTAL, key)).toBe(first);
        expect(scryptSync).toHaveBeenCalledTimes(3);
    });

    it("asks the portal again when only a legacy SHA-256 marker exists", async () => {
        const key = "synthetic-legacy-key";
        vi.stubEnv("PRISM_SYNALUX_BASE_URL", PORTAL);
        vi.stubEnv("PRISM_SYNALUX_API_KEY", key);
        const legacy = legacyAccount(PORTAL, key);
        expect(writeUnservedMarker(CLINICAL_FLOOR_POLICY_SHA256, legacy, Date.now() + HOUR)).toBe(true);
        const p = portal();
        await getClinicalFloorPolicy({ fetchImpl: p.fetchImpl });
        expect(p.hits).toEqual([CLINICAL_FLOOR_POLICY_SHA256]);
        expect(storedAccount()).not.toBe(legacy);
    });

    it("is read no further than one backoff from now: a marker written under a wrong clock does not silence the loader for good", async () => {
        await getClinicalFloorPolicy({ fetchImpl: portal().fetchImpl });
        expect(writeUnservedMarker(CLINICAL_FLOOR_POLICY_SHA256, storedAccount(), 10_000_000 + 40 * HOUR)).toBe(true);
        await resetSafetyLoaders();
        const p = portal();
        vi.stubGlobal("fetch", p.fetchImpl);
        await awaitSafetyPolicies();
        expect(p.hits).toEqual([CLASSIFIER_ADDENDA_POLICY_SHA256]);   // still held for the floor, within the hour
        vi.setSystemTime(10_000_000 + SAFETY_UNSERVED_BACKOFF_MS + 1_000);
        await awaitSafetyPolicies();
        expect(p.hits.filter(sha => sha === CLINICAL_FLOOR_POLICY_SHA256)).toHaveLength(1);   // asked after one backoff from the read, not after 40 hours
    });
    it("a timing failure on a first fetch is transient: a short wait and nothing remembered on disk", async () => {
        const { bytes, sha } = (() => {
            const a = syntheticArtifact();
            a.clinical_floor.group_a.patterns.splice(0, 0, "q{0,130}q{0,130}q{0,130}zebra hold");
            a.clinical_floor.self_test.must_hold.splice(0, 0, { group: "group_a", lang: "en", text: "a zebra hold here" });
            const b = bytesOf(a); return { bytes: b, sha: shaOf(b) };
        })();
        setClinicalFloorPin(sha);
        const p = portal({ safety: new Map([[sha, bytes]]) });
        vi.stubGlobal("fetch", p.fetchImpl);
        await awaitSafetyPolicies();               // the worker is killed at its hard timeout
        expect(p.hits.filter(h => h === sha)).toHaveLength(1);
        expect(() => statSync(join(policyCacheDir(), `${sha}.unserved.json`))).toThrow();   // not "unserved": the artifact was never judged
        vi.setSystemTime(10_000_000 + SAFETY_TRANSIENT_BACKOFF_MS + 1_000);
        await awaitSafetyPolicies();
        expect(p.hits.filter(h => h === sha)).toHaveLength(2);
    }, 30_000);
});

describe("the loader takes no hash from a caller", () => {
    it("an expectSha256 option cannot make it load or register some other artifact", async () => {
        const floor = bytesOf(syntheticArtifact()), floorSha = shaOf(floor);
        const p = portal({ safety: new Map([[floorSha, floor]]) });
        expect(await getClinicalFloorPolicy({ fetchImpl: p.fetchImpl as unknown as typeof fetch, expectSha256: floorSha })).toBeNull();
        expect(p.hits).toEqual([CLINICAL_FLOOR_POLICY_SHA256]);
        expect((await awaitSafetyPolicies()).clinical_floor).toEqual({ sha: CLINICAL_FLOOR_POLICY_SHA256, source: "absent", loaded: false });
    });
});

describe("awaitSafetyPolicies: a measurement harness waits for the settled state", () => {
    it("resolves when both are loaded (and says so), after the network answered", async () => {
        const floor = bytesOf(syntheticArtifact()), floorSha = shaOf(floor);
        const addenda = JSON.stringify({ schema: 1, evaluator: "classifier-addenda/1", addenda: { "synthetic-model": "Synthetic text." } });
        setClinicalFloorPin(floorSha);
        const { setClassifierAddendaPin } = await import("../fixtures/policyTestHooks.js");
        setClassifierAddendaPin(shaOf(addenda));
        const p = portal({ safety: new Map([[floorSha, floor], [shaOf(addenda), addenda]]) });
        vi.stubGlobal("fetch", p.fetchImpl);
        startSafetyPolicyLoads();   // a request starts them in the background and does not wait
        const settled = await awaitSafetyPolicies();
        expect(settled.both_loaded).toBe(true);
        expect(settled.clinical_floor).toEqual({ sha: floorSha, source: "network", loaded: true });
        expect(settled.classifier_addenda).toMatchObject({ source: "network", loaded: true });
    });
    it("resolves absent for a pin nothing serves, with the provenance of the declared absent state", async () => {
        const p = portal();
        vi.stubGlobal("fetch", p.fetchImpl);
        const settled = await awaitSafetyPolicies();
        expect(settled.both_loaded).toBe(false);
        expect(settled.clinical_floor).toEqual({ sha: CLINICAL_FLOOR_POLICY_SHA256, source: "absent", loaded: false });
        expect(settled.classifier_addenda).toEqual({ sha: CLASSIFIER_ADDENDA_POLICY_SHA256, source: "absent", loaded: false });
    });
    it("waits for an in-flight load rather than reporting before it finishes", async () => {
        const floor = bytesOf(syntheticArtifact()), floorSha = shaOf(floor);
        setClinicalFloorPin(floorSha);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const slow = vi.fn(async (input: unknown) => { await gate; return String(input).endsWith(floorSha) ? new Response(floor, { status: 200 }) : new Response("{}", { status: 404 }); });
        vi.stubGlobal("fetch", slow);
        let done = false;
        const waiting = awaitSafetyPolicies().then(r => { done = true; return r; });
        await Promise.resolve(); await Promise.resolve();
        expect(done).toBe(false);
        release();
        expect((await waiting).clinical_floor.loaded).toBe(true);
    });
    it("adds no switch: it cannot load a policy nothing holds, and the loader exposes no way to unload one", async () => {
        expect(await getClinicalFloorPolicy({ cacheOnly: true })).toBeNull();
        expect(Object.keys(await import("../../src/utils/inferencePolicy.js")).filter(k => /disable|bypass|unload|skip|turn_?off/i.test(k))).toEqual([]);
    });
});
