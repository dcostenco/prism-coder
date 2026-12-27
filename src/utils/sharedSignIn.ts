/**
 * The sign-in that the runs of `prism verify-behavior` share for a minute.
 *
 * A host asks for every file of a commit and before the first edit of a file,
 * up to eight at once, and each run is a process of its own. When each signed
 * in from scratch, commits alone made hundreds of sign-ins an hour, and the
 * portal allows 600 for all processes of a user together: on 2026-12-25 new
 * servers could not start. Nothing else shares: a server signs in for itself
 * about every 13 minutes, any other command once.
 *
 * The file is a credential for at most 15 minutes: private to the user, bound
 * to the portal and the key it was given for, never the lasting key itself.
 * Without a usable file a run signs in as ever; it never waits for another one
 * and asks nothing extra. Nothing here throws or logs.
 */
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { exchangeJwt, getSynaluxJwt, invalidateSynaluxJwt, normalizePortalBaseUrl, readPersistedCredentialState } from "./synaluxJwt.js";

/** Counted from the beginning of the sign-in: what a token says about the account (plan, workspace) is never older. */
const SHARED_FOR_MS = 60_000;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** Under the Prism data directory, never in the settings (session exports copy those). */
const folder = () => join(homedir(), ".prism-mcp", "sign-in");
const file = () => join(folder(), "session.json");

/** Two clocks: the machine's can be set back, the one that runs since its start begins again with it. */
const clocks = () => ({ at: Date.now(), tick: Number(process.hrtime.bigint() / 1_000_000n) });

/** Whether a file or folder belongs to this user and nobody else can read it. */
const isPrivate = (stat: { uid: number; mode: number }) => stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;

function readSharedToken(account: string): { jwt: string; ttlMs: number } | null {
    try {
        const fd = openSync(file(), constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0));
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || !isPrivate(stat)) return null;
            const saved = JSON.parse(readFileSync(fd, "utf8"));
            const now = clocks(), recent = (age: number) => age >= 0 && age < SHARED_FOR_MS;
            return saved.account === account && typeof saved.jwt === "string" && typeof saved.ttlMs === "number"
                && recent(now.at - saved.at) && recent(now.tick - saved.tick) ? { jwt: saved.jwt, ttlMs: saved.ttlMs } : null;
        } finally { closeSync(fd); }
    } catch { return null; }
}

function writeSharedToken(value: Record<string, string | number>): void {
    const temp = join(folder(), `.${randomBytes(6).toString("hex")}.tmp`);
    try {
        mkdirSync(folder(), { recursive: true, mode: 0o700 });
        const stat = lstatSync(folder());
        if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return;     // a link, or somebody else's folder
        chmodSync(folder(), 0o700);
        const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
        try {
            writeSync(fd, JSON.stringify(value));
            renameSync(temp, file());
        } catch { unlinkSync(temp); } finally { closeSync(fd); }
    } catch { /* then every run signs in for itself */ }
}

/** Removes the shared token; with `only`, just when it is still that one. */
export function dropSharedToken(only?: string): void {
    try { if (only === undefined || JSON.parse(readFileSync(file(), "utf8")).jwt === only) unlinkSync(file()); } catch { /* none */ }
}

/** The token this run took from the file. */
let taken: string | null = null;

/** For getSynaluxJwt(): the token another run got within the last minute, unless it is the refused one; otherwise the released exchange. */
const signInTogether = (refused?: string): typeof exchangeJwt => async (baseUrl, apiKey) => {
    const origin = normalizePortalBaseUrl(baseUrl);
    /** Only the account that is saved in the settings and not signed out, as they are now. */
    const isSaved = async () => {
        const saved = await readPersistedCredentialState(true);
        return !!saved && !saved.signedOut && !!origin && saved.baseUrl === origin && saved.apiKey === apiKey;
    };
    // A file mode protects nothing on Windows.
    if (process.platform === "win32" || !await isSaved()) return exchangeJwt(baseUrl, apiKey);

    const account = createHash("sha256").update(`${origin}\n${apiKey}`).digest("hex");
    const shared = readSharedToken(account);
    if (shared && shared.jwt !== refused) {
        taken = shared.jwt;
        return { kind: "success", ...shared };
    }

    const begun = clocks(), attempt = await exchangeJwt(baseUrl, apiKey);
    if (attempt.kind === "success") {
        writeSharedToken({ account, jwt: attempt.jwt, ttlMs: attempt.ttlMs, ...begun });
        // A sign-out saves its state first and removes the file then. Whoever wrote it in between sees that state here.
        if (!await isSaved()) dropSharedToken(attempt.jwt);
    }
    return attempt;
};

/**
 * How the command signs in. A token from the file can be refused within its
 * minute (the portal's key was replaced): then once more. After a refusal of
 * its own new token a second sign-in would bring no better one.
 */
export const commandSignIn = {
    get: () => getSynaluxJwt(signInTogether()),
    renew: async (refused: string) => {
        dropSharedToken(refused);
        if (refused !== taken) return null;
        invalidateSynaluxJwt();
        return getSynaluxJwt(signInTogether(refused));
    },
};
