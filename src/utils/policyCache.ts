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
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, chmodSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const POLICY_CACHE_MAX_BYTES = 64 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;
/** An absent policy is looked for on disk at most this often (the classifier floor runs per read). */
const DISK_RETRY_MS = 2_000;

export type PolicySource = "disk" | "network" | "absent";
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
        if (!lstatSync(file).isFile()) return null;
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

/** One pinned policy: its compiled form, where it came from, and the provenance reported for it. Nothing here can unload or re-pin
 *  a slot: the test hooks live under a symbol and are reached only through tests/fixtures/policyTestHooks.ts. */
export interface PolicySlot<T> {
    /** The pin this slot accepts. */
    pinSha(): string;
    /** The compiled policy: held in memory, else read from the verified disk cache; null (absent) otherwise. Synchronous. */
    current(): T | null;
    /** {sha, source, loaded} for a result or a report: the slot's real state (a policy cached on disk is reported as disk even before the first read). */
    provenance(): PolicyProvenance;
    /** Keeps a policy a verified load produced. */
    register(value: T, source: Exclude<PolicySource, "absent">): void;
}
/** The key the test hooks of a slot are stored under. */
export const POLICY_SLOT_TEST_HOOKS = Symbol.for("prism.policy-slot.test-hooks");
export interface PolicySlotTestHooks { reset(): void; setPin(sha: string | null): void }

/** `parse` receives the artifact's exact bytes (decoded as UTF-8) and the sha they were verified to have; null for anything but the expected artifact. */
export function createPolicySlot<T>(releasePin: string, parse: (bytes: string, sha: string) => T | null): PolicySlot<T> {
    let pin = releasePin;
    let held: { value: T; source: Exclude<PolicySource, "absent"> } | null = null;
    let lastDiskTry = 0;
    const fromDisk = (): T | null => {
        lastDiskTry = Date.now();
        const raw = readPolicyCache(pin);
        if (!raw) return null;
        const text = raw.toString("utf8");
        // Canonical bytes only: a byte-order mark or invalid UTF-8 is another artifact.
        if (!Buffer.from(text, "utf8").equals(raw)) return null;
        return parse(text, pin);
    };
    const current = (): T | null => {
        if (held) return held.value;
        if (Date.now() - lastDiskTry < DISK_RETRY_MS && lastDiskTry !== 0) return null;
        const value = fromDisk();
        if (value) held = { value, source: "disk" };
        return value;
    };
    const slot: PolicySlot<T> = {
        pinSha: () => pin,
        current,
        provenance() {
            current();
            return held ? { sha: pin, source: held.source, loaded: true } : { sha: pin, source: "absent", loaded: false };
        },
        register(value, source) { held = { value, source }; },
    };
    const hooks: PolicySlotTestHooks = {
        reset() { held = null; lastDiskTry = 0; pin = releasePin; },
        setPin(sha) { pin = sha ?? releasePin; held = null; lastDiskTry = 0; },
    };
    Object.defineProperty(slot, POLICY_SLOT_TEST_HOOKS, { value: hooks, enumerable: false });
    return slot;
}
