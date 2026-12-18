/**
 * A sha-verified ON-DISK cache for the pinned safety policies, and the slot a
 * pinned policy lives in.
 *
 * Local first: a device that fetched a pinned policy once keeps it across
 * restarts, offline, and across sign-in and sign-out. The cache is keyed by the
 * artifact's SHA-256 and every read re-checks it, so a file that is not exactly
 * the pinned artifact is no policy. It lives under the Prism data directory
 * (never in settings, which session exports copy): the directory is 0700, each
 * file 0600, written atomically, read through a no-follow open.
 *
 * "Not yet loaded" is absence. A slot never throws and never loads from the
 * network by itself; the loader (inferencePolicy.ts) registers what it fetched.
 * There is no environment variable or flag here that turns a policy off.
 */
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, chmodSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

/** The largest artifact the cache and the fetch accept, for any kind; each kind's parser applies its own (smaller or equal) limit. The decision
 *  module (decisionModule.ts) is the largest kind. */
export const POLICY_CACHE_MAX_BYTES = 1024 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;
/** An absent policy is looked for on disk at most this often (the classifier floor runs per read). */
const DISK_RETRY_MS = 2_000;

export type PolicySource = "disk" | "network" | "absent";
/** Thrown by a parser that cannot judge an artifact yet (what it needs to accept one is not available): the slot answers absent for now
 *  and reads the cached artifact again next time, without the wait a rejected artifact earns. */
export class PolicyPending extends Error {
    constructor() { super("policy_pending"); this.name = "PolicyPending"; }
}
export interface PolicyProvenance { sha: string; source: PolicySource; loaded: boolean }

/** The cache directory for the current user (read at call time, so a harness HOME is honoured). */
export function policyCacheDir(): string {
    return join(homedir(), ".prism-mcp", "policy-cache");
}

/** The exact bytes cached for `sha`, or null: no file, a symlink, not a regular file, oversize, or bytes that do not hash to `sha`. */
export function readPolicyCache(sha: string): Buffer | null {
    if (!HEX64.test(sha)) return null;
    try {
        const file = join(policyCacheDir(), `${sha}.json`);
        const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size <= 0 || stat.size > POLICY_CACHE_MAX_BYTES) return null;
            const buffer = Buffer.alloc(POLICY_CACHE_MAX_BYTES + 1);
            let length = 0;
            while (length < buffer.length) {
                const count = readSync(fd, buffer, length, buffer.length - length, null);
                if (count === 0) break;
                length += count;
            }
            if (length === 0 || length > POLICY_CACHE_MAX_BYTES) return null;
            const bytes = buffer.subarray(0, length);
            return createHash("sha256").update(bytes).digest("hex") === sha ? Buffer.from(bytes) : null;
        } finally { closeSync(fd); }
    } catch { return null; }
}

/** Removes the cached copy of `sha`, if any (a policy this account is no longer served). Best effort. */
export function removePolicyCache(sha: string): void {
    if (!HEX64.test(sha)) return;
    try { unlinkSync(join(policyCacheDir(), `${sha}.json`)); } catch { /* none */ }
}

/** Caches `bytes` (already verified to hash to `sha`) for the next start. Best effort: a failure leaves the in-memory policy as it was. */
export function writePolicyCache(sha: string, bytes: Buffer): boolean {
    if (!HEX64.test(sha) || bytes.byteLength === 0 || bytes.byteLength > POLICY_CACHE_MAX_BYTES) return false;
    if (createHash("sha256").update(bytes).digest("hex") !== sha) return false;
    const dir = policyCacheDir();
    const temp = join(dir, `.${sha}.${randomBytes(6).toString("hex")}.tmp`);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
            let written = 0;
            while (written < bytes.byteLength) written += writeSync(fd, bytes, written, bytes.byteLength - written);
        } finally { closeSync(fd); }
        chmodSync(temp, 0o600);
        renameSync(temp, join(dir, `${sha}.json`));
        return true;
    } catch {
        try { unlinkSync(temp); } catch { /* nothing to remove */ }
        return false;
    }
}

// ── The owner of an account-scoped cached policy ──────────────────────────

/** Who a cached account-scoped policy belongs to (an account key, or "denied"): written beside it, read before it is used. */
export function writePolicyOwner(sha: string, owner: string): boolean {
    if (!HEX64.test(sha) || !(HEX64.test(owner) || owner === "denied")) return false;
    const dir = policyCacheDir();
    const temp = join(dir, `.${sha}.owner.${randomBytes(6).toString("hex")}.tmp`);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try { writeSync(fd, Buffer.from(JSON.stringify({ owner }))); } finally { closeSync(fd); }
        chmodSync(temp, 0o600);
        renameSync(temp, join(dir, `${sha}.owner.json`));
        return true;
    } catch {
        try { unlinkSync(temp); } catch { /* nothing to remove */ }
        return false;
    }
}

/** The owner written for `sha`, or null (none, malformed). */
export function readPolicyOwner(sha: string): string | null {
    if (!HEX64.test(sha)) return null;
    try {
        const fd = openSync(join(policyCacheDir(), `${sha}.owner.json`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            if (!fstatSync(fd).isFile()) return null;
            const buffer = Buffer.alloc(256);
            const length = readSync(fd, buffer, 0, buffer.length, null);
            const owner = (JSON.parse(buffer.subarray(0, length).toString("utf8")) as { owner?: unknown }).owner;
            return typeof owner === "string" ? owner : null;
        } finally { closeSync(fd); }
    } catch { return null; }
}

// ── The backoff marker of an unserved pin ──────────────────────────────────

/** Remember, for this account, that the portal does not serve `sha` until `until` (ms since the epoch): a restart then does not ask again within the hour. */
export function writeUnservedMarker(sha: string, account: string, until: number): boolean {
    if (!HEX64.test(sha) || !HEX64.test(account)) return false;
    const dir = policyCacheDir();
    const temp = join(dir, `.${sha}.unserved.${randomBytes(6).toString("hex")}.tmp`);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try { writeSync(fd, Buffer.from(JSON.stringify({ until, account }))); } finally { closeSync(fd); }
        chmodSync(temp, 0o600);
        renameSync(temp, join(dir, `${sha}.unserved.json`));
        return true;
    } catch {
        try { unlinkSync(temp); } catch { /* nothing to remove */ }
        return false;
    }
}

/** Forgets the marker for a hash (a sign-in or sign-out: the account may be served what the last answer said it was not). */
export function clearUnservedMarker(sha: string): void {
    if (!HEX64.test(sha)) return;
    try { unlinkSync(join(policyCacheDir(), `${sha}.unserved.json`)); } catch { /* none */ }
}

/** When the marker for this account and hash says to ask again, or null (none, another account's, malformed). */
export function readUnservedMarker(sha: string, account: string): number | null {
    if (!HEX64.test(sha)) return null;
    try {
        const file = join(policyCacheDir(), `${sha}.unserved.json`);
        const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            if (!fstatSync(fd).isFile()) return null;
            const buffer = Buffer.alloc(512);
            const length = readSync(fd, buffer, 0, buffer.length, null);
            const marker = JSON.parse(buffer.subarray(0, length).toString("utf8")) as { until?: unknown; account?: unknown };
            return marker.account === account && typeof marker.until === "number" && Number.isFinite(marker.until) ? marker.until : null;
        } finally { closeSync(fd); }
    } catch { return null; }
}

// ── The slot ────────────────────────────────────────────────────────────────

/** How long after a miss on disk the next look waits. */
const DISK_MISS_RETRY_MS = DISK_RETRY_MS;
/** How long after a cached artifact (its bytes verified) FAILED its acceptance checks the next look waits: the same bytes fail the same way. */
export const FAILED_PARSE_RETRY_MS = 10 * 60 * 1000;

/** One pinned policy: its compiled form, where it came from, and the provenance reported for it. Nothing here can unload or re-pin a slot. */
export interface PolicySlot<T> {
    /** The pin this slot accepts. */
    pinSha(): string;
    /** The compiled policy: held in memory, else read from the verified disk cache (synchronously); null (absent) otherwise. */
    current(): T | null;
    /** The same without blocking the thread on a slow acceptance check: the background load uses this. Resolves when any read in flight has finished. */
    currentAsync(): Promise<T | null>;
    /** {sha, source, loaded} for a result or a report: the sha is the one actually loaded, and a policy cached on disk is reported as disk even before the first read. */
    provenance(): PolicyProvenance;
    /** Keeps a policy a verified load produced. A policy whose sha is not the pin is refused. */
    register(value: T, source: Exclude<PolicySource, "absent">, sha: string): boolean;
}
export interface PolicySlotTestHooks { reset(): void; setPin?(sha: string | null): void; hold?(value: unknown): void }

const TEST_HOOKS = new WeakMap<object, PolicySlotTestHooks>();
/** Attaches test hooks to a holder (a slot or a loader). The hooks can be read only through policySlotTestHooks, which only tests call. */
export function attachPolicyTestHooks(holder: object, hooks: PolicySlotTestHooks): void { TEST_HOOKS.set(holder, hooks); }
/** Test-only: the hooks of a slot or a loader. No product module calls this (tests/utils/policyTestHooksIsolation.test.ts). */
export function policySlotTestHooks(holder: unknown): PolicySlotTestHooks {
    const hooks = typeof holder === "function" || (typeof holder === "object" && holder !== null) ? TEST_HOOKS.get(holder) : undefined;
    if (!hooks) throw new Error("no test hooks");
    return hooks;
}

/** `parse` receives the artifact's exact bytes (decoded as UTF-8) and the sha they were verified to have; null for anything but the expected artifact.
 *  `parseAsync` is the same without blocking the caller's thread (optional). */
export function createPolicySlot<T>(releasePin: string, parse: (bytes: string, sha: string) => T | null, parseAsync?: (bytes: string, sha: string) => Promise<T | null>): PolicySlot<T> {
    let pin = releasePin;
    let held: { value: T; source: Exclude<PolicySource, "absent">; sha: string } | null = null;
    let nextDiskTry = 0;
    let reading: Promise<T | null> | null = null;
    /** The verified, canonical cached text for the pin, or null (a miss is stamped here; a hit is not, until it has been judged). */
    const cachedText = (): string | null => {
        const raw = readPolicyCache(pin);
        if (!raw) { nextDiskTry = Date.now() + DISK_MISS_RETRY_MS; return null; }
        const text = raw.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(raw)) { nextDiskTry = Date.now() + FAILED_PARSE_RETRY_MS; return null; }   // canonical bytes only
        return text;
    };
    /** Stamped AFTER the attempt: a slow acceptance check must not count against the wait that follows it. */
    const judged = (value: T | null): T | null => {
        if (value) { held = { value, source: "disk", sha: pin }; return value; }
        nextDiskTry = Date.now() + FAILED_PARSE_RETRY_MS;
        return null;
    };
    const current = (): T | null => {
        if (held) return held.value;
        // A background read in flight is not a reason to answer "absent" to a caller that needs the answer now: a valid cached policy is read
        // here, once, instead (callers that can wait settle the read first, see settle()).
        if (Date.now() < nextDiskTry) return null;
        const text = cachedText();
        if (text === null) return null;
        try { return judged(parse(text, pin)); } catch (e) {
            if (e instanceof PolicyPending) return null;   // not judged: read again next time, no wait
            return judged(null);
        }
    };
    const slot: PolicySlot<T> = {
        pinSha: () => pin,
        current,
        currentAsync(): Promise<T | null> {
            if (held) return Promise.resolve(held.value);
            if (reading) return reading;
            if (Date.now() < nextDiskTry) return Promise.resolve(null);
            const text = cachedText();
            if (text === null) return Promise.resolve(null);
            const forPin = pin;
            const pending = Symbol("pending");
            const load = (parseAsync ? parseAsync(text, forPin) : Promise.resolve().then(() => parse(text, forPin)))
                .catch((e: unknown) => (e instanceof PolicyPending ? pending : null))
                .then(value => (value === pending ? null : forPin === pin ? judged(value as T | null) : null))
                .finally(() => { if (reading === load) reading = null; });
            reading = load;
            return load;
        },
        provenance() {
            if (!held) current();
            return held ? { sha: held.sha, source: held.source, loaded: true } : { sha: pin, source: "absent", loaded: false };
        },
        register(value, source, sha) {
            if (sha !== pin) return false;
            held = { value, source, sha };
            return true;
        },
    };
    attachPolicyTestHooks(slot, {
        reset() { held = null; nextDiskTry = 0; reading = null; pin = releasePin; },
        setPin(sha) { pin = sha ?? releasePin; held = null; nextDiskTry = 0; reading = null; },
    });
    return slot;
}
