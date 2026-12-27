/**
 * The sign-in that the runs of `prism verify-behavior` share for a minute, and
 * that nothing else in Prism does.
 *
 * "Another run" here is a fresh copy of the modules with the same HOME;
 * tests/verification/start-without-plan.test.ts runs real commands and servers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const saved = vi.hoisted(() => new Map<string, string>());
/** As the real one: without `fresh` it answers from the copy a process read at its start. */
vi.mock("../src/storage/configStorage.js", () => {
  const atStart = new Map(saved);
  return { getSetting: vi.fn(async (key: string, fallback = "", options: { fresh?: boolean } = {}) => (options.fresh ? saved : atStart).get(key) || fallback) };
});
vi.mock("../src/config.js", async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), PRISM_SYNALUX_BASE_URL: "", PRISM_SYNALUX_API_KEY: "",
}));

const KEY = ["synalux", "sk", "saved"].join("_"), OTHER_KEY = ["synalux", "sk", "launcher"].join("_");
const PORTAL = "https://portal.synalux.test", START = Date.parse("2026-12-25T12:04:00Z");

describe.skipIf(process.platform === "win32")("the sign-in that the checks share", () => {
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let home: string, given: number, tick: number;
  const request = vi.fn<typeof fetch>();
  const folder = () => join(home, ".prism-mcp", "sign-in"), file = () => join(folder(), "session.json");
  const content = () => JSON.parse(readFileSync(file(), "utf8")) as { account: string; jwt: string; ttlMs: number; at: number; tick: number };
  /** Time goes by on both clocks. */
  const later = (seconds: number) => { vi.setSystemTime(Date.now() + seconds * 1000); tick += seconds * 1000; };
  /** A newly started `prism verify-behavior` signs in. */
  const run = async () => {
    vi.resetModules();
    return (await import("../src/utils/sharedSignIn.js")).commandSignIn;
  };
  const signIn = async () => (await run()).get();
  const key = (init?: RequestInit) => String((init?.headers as Record<string, string>).Authorization).replace("Bearer ", "");
  const answer = (jwt = `token-${++given}`) => new Response(JSON.stringify({ status: "success", jwt, expires_in: 900 }), { status: 200 });
  /** The portal: tokens at the sign-in, `other` for every other request (by the token it was sent with). */
  const portal = (other: (jwt: string, url: string) => Response, signIn_ = () => answer()) => {
    const signIns = vi.fn(signIn_);
    request.mockReset().mockImplementation(async (url, init) => String(url).endsWith("/auth/jwt") ? signIns() : other(key(init), String(url)));
    return signIns;
  };
  const ok = (more = {}) => new Response(JSON.stringify({ status: "success", ...more }), { status: 200 });
  const no = (status: number, more = {}) => new Response(JSON.stringify(more), { status });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "prism-shared-sign-in-"));
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.PRISM_SYNALUX_BASE_URL = PORTAL;
    process.env.PRISM_SYNALUX_API_KEY = KEY;
    saved.clear();
    saved.set("PRISM_SYNALUX_BASE_URL", PORTAL).set("PRISM_SYNALUX_API_KEY", KEY).set("PRISM_SYNALUX_SIGNED_OUT", "false");
    given = 0;
    tick = 5_000_000;
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    vi.spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(tick) * 1_000_000n);
    request.mockReset().mockImplementation(async () => answer());
    vi.spyOn(globalThis, "fetch").mockImplementation(request);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.assign(process.env, before);
    delete process.env.PRISM_SYNALUX_BASE_URL;
    delete process.env.PRISM_SYNALUX_API_KEY;
    rmSync(home, { recursive: true, force: true });
  });

  it("runs sign in once a minute, and the others ask nothing at all", async () => {
    for (let n = 0; n < 6; n++) expect(await signIn()).toBe("token-1");
    later(59);
    expect(await signIn()).toBe("token-1");
    expect(request).toHaveBeenCalledTimes(1);
    later(1);
    for (let n = 0; n < 3; n++) expect(await signIn()).toBe("token-2");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("a commit of 60 files, eight checks at once, makes eight sign-ins at most", async () => {
    request.mockImplementation(async () => { await new Promise(done => setTimeout(done, 20)); return answer(); });
    const files = Array.from({ length: 60 }, (_, n) => n);
    const runs = await Promise.all(files.map(run));
    await Promise.all(Array.from({ length: 8 }, async () => { while (files.length) { files.pop(); expect(await runs.pop()!.get()).toMatch(/^token-/); } }));
    expect(request.mock.calls.length).toBeLessThanOrEqual(8);
    expect(readdirSync(folder())).toEqual(["session.json"]);     // no temporary file stays
  });

  it("a run never waits for another one that is signing in", async () => {
    let arrive = () => {};
    request.mockImplementationOnce(() => new Promise(done => { arrive = () => done(answer("slow")); })).mockImplementation(async () => answer("own"));
    const first = signIn();
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    expect(await signIn()).toBe("own");
    arrive();
    expect(await first).toBe("slow");
  });

  it("the minute counts from the beginning of the sign-in", async () => {
    request.mockImplementation(async () => { later(8); return answer(); });
    await signIn();
    later(51);
    expect(await signIn()).toBe("token-1");
    later(1);
    expect(await signIn()).toBe("token-2");
  });

  it("neither a clock that is set back or forward nor a restart makes it longer", async () => {
    for (const [name, clock, ticks] of [["set back two minutes", -120 + 140, 140], ["set back a little more than the time that went by", 30 - 31, 30],
      ["set forward", 3600, 30], ["a restart", 300, -4_000]] as const) {
      rmSync(folder(), { recursive: true, force: true });
      request.mockReset().mockImplementation(async () => answer("first"));
      await signIn();
      vi.setSystemTime(Date.now() + clock * 1000);
      tick += ticks * 1000;
      request.mockReset().mockImplementation(async () => answer("own"));
      expect(await signIn(), name).toBe("own");
      tick = 5_000_000;
    }
  });

  it("a failed sign-in leaves nothing: every run asks for itself, once, as ever", async () => {
    for (const [name, failed] of [["offline", async () => { throw new TypeError("fetch failed"); }], ["too many requests", async () => no(429)],
      ["server error", async () => no(503)], ["no token", async () => ok()]] as const) {
      request.mockReset().mockImplementation(failed);
      for (let n = 0; n < 2; n++) expect(await signIn(), name).toBeNull();
      expect(request, name).toHaveBeenCalledTimes(2);
      expect(existsSync(folder()), name).toBe(false);
    }
  });

  it("only the account that is saved in the settings is shared", async () => {
    process.env.PRISM_SYNALUX_API_KEY = OTHER_KEY;               // a launcher with a key of its own
    expect([await signIn(), await signIn()]).toEqual(["token-1", "token-2"]);
    expect(existsSync(folder())).toBe(false);
    process.env.PRISM_SYNALUX_API_KEY = KEY;
    expect(await signIn()).toBe("token-3");
    process.env.PRISM_SYNALUX_API_KEY = OTHER_KEY;
    expect(await signIn()).toBe("token-4");                      // never the saved account's token
    process.env.PRISM_SYNALUX_API_KEY = KEY;
    process.env.PRISM_SYNALUX_BASE_URL = "https://another.synalux.test";
    expect(await signIn()).toBe("token-5");                      // nor for another portal
    expect(content().jwt).toBe("token-3");
    process.env.PRISM_SYNALUX_BASE_URL = PORTAL;
    process.env.PRISM_SYNALUX_API_KEY = OTHER_KEY;
    saved.set("PRISM_SYNALUX_API_KEY", OTHER_KEY);               // another account is linked, and the old token stayed behind
    expect(await signIn()).toBe("token-6");
    process.env.PRISM_SYNALUX_BASE_URL = "https://another.synalux.test";
    saved.set("PRISM_SYNALUX_BASE_URL", "https://another.synalux.test");       // the same with another portal
    expect(await signIn()).toBe("token-7");
  });

  it("a revoked launcher key: the token of the saved key is shared under the saved key", async () => {
    process.env.PRISM_SYNALUX_API_KEY = OTHER_KEY;
    request.mockImplementation(async (_url, init) => key(init) === OTHER_KEY ? no(401) : answer());
    expect(await signIn()).toBe("token-1");
    process.env.PRISM_SYNALUX_API_KEY = KEY;
    expect(await signIn()).toBe("token-1");
  });

  it("a sign-out or a new account during a run's sign-in: its token does not stay", async () => {
    for (const change of [() => saved.set("PRISM_SYNALUX_SIGNED_OUT", "true"), () => saved.set("PRISM_SYNALUX_API_KEY", OTHER_KEY),
      () => saved.set("PRISM_SYNALUX_BASE_URL", "https://another.synalux.test")]) {
      saved.set("PRISM_SYNALUX_BASE_URL", PORTAL).set("PRISM_SYNALUX_API_KEY", KEY).set("PRISM_SYNALUX_SIGNED_OUT", "false");
      request.mockImplementation(async () => { change(); return answer(); });
      await signIn();
      expect(existsSync(file()), String(change)).toBe(false);
    }
  });

  it("after a sign-out in another process nobody takes the token, also before the file is gone", async () => {
    const waiting = await run();                                 // it has read its settings
    await signIn();
    saved.set("PRISM_SYNALUX_SIGNED_OUT", "true");
    request.mockReset().mockImplementation(async () => no(401));
    expect(await waiting.get()).toBeNull();
  });

  it("a sign-out removes the token, whoever wrote it", async () => {
    await signIn();
    vi.resetModules();
    (await import("../src/utils/sharedSignIn.js")).dropSharedToken();
    expect(readdirSync(folder())).toEqual([]);
  });

  it("when the shared token is refused every check asks once more with a new one, also eight at once", async () => {
    const scenario = { requires_verification: true, domain: "auth", scenario: "the scenario", rules: [] };
    const check = async (signedIn: Awaited<ReturnType<typeof run>>, verify: typeof import("../src/tools/behavioralVerifierHandler.js").verifyBehaviorHandler) =>
      (await verify({ file_path: "a.ts", change_summary: "e" }, signedIn)).content[0].text;
    const newRun = async () => [await run(), (await import("../src/tools/behavioralVerifierHandler.js")).verifyBehaviorHandler] as const;
    await signIn();                                              // and then the portal replaces its signing key
    const used: string[] = [], signIns = portal(jwt => { used.push(jwt); return jwt === "token-1" ? no(401) : ok(scenario); });
    const runs: Array<Awaited<ReturnType<typeof newRun>>> = [];
    for (let n = 0; n < 8; n++) runs.push(await newRun());
    for (const text of await Promise.all(runs.map(one => check(...one)))) expect(text).toContain("the scenario");
    expect(used.filter(jwt => jwt === "token-1")).toHaveLength(8);
    expect(used).toHaveLength(16);
    expect(signIns.mock.calls.length).toBeLessThanOrEqual(8);
    const last = content().jwt;
    expect(await check(...await newRun())).toContain("the scenario");
    expect(used.at(-1)).toBe(last);                              // the new one is shared

    // A revoked key, or a portal that gives out the refused token again: once, and then the answer of this machine.
    for (const [name, again, requests] of [["revoked", () => no(401), 1], ["the same again", () => answer("same"), 1], ["the next one is refused as well", () => answer(), 2]] as const) {
      rmSync(folder(), { recursive: true, force: true });
      request.mockReset().mockImplementation(async () => answer("same"));
      await signIn();
      used.length = 0;
      portal(jwt => { used.push(jwt); return no(401); }, again);
      expect(await check(...await newRun()), name).toContain("OFFLINE MODE");
      expect(used, name).toHaveLength(requests);
      if (name === "revoked") expect(existsSync(file())).toBe(false);
    }
    // Its own new token is refused: a second sign-in would bring no better one, and the limit counts it.
    for (const [name, prepare] of [["nothing shared yet", () => {}], ["a key that is not shared", () => { process.env.PRISM_SYNALUX_API_KEY = OTHER_KEY; }]] as const) {
      rmSync(folder(), { recursive: true, force: true });
      prepare();
      const once = portal(() => no(401));
      expect(await check(...await newRun()), name).toContain("OFFLINE MODE");
      expect(once, name).toHaveBeenCalledTimes(1);
      expect(existsSync(file()), name).toBe(false);
    }
    process.env.PRISM_SYNALUX_API_KEY = KEY;

    // Another check was faster: its new token stays and is used, without one more sign-in.
    rmSync(folder(), { recursive: true, force: true });
    request.mockReset().mockImplementation(async () => answer("same"));
    await signIn();
    const newer = readFileSync(file(), "utf8").replace("same", "newer");
    const none = portal(jwt => { if (jwt === "newer") return ok(scenario); writeFileSync(file(), newer, { mode: 0o600 }); return no(401); });
    expect(await check(...await newRun())).toContain("the scenario");
    expect(none).not.toHaveBeenCalled();

    // The file cannot be removed: the refused token is not taken from it again.
    if (process.getuid?.() !== 0) {
      rmSync(folder(), { recursive: true, force: true });
      await signIn();
      const stuck = content().jwt;
      portal(jwt => jwt === stuck ? no(401) : ok(scenario));
      chmodSync(folder(), 0o500);
      const locked = await newRun(), text = await check(...locked);
      chmodSync(folder(), 0o700);
      expect(text).toContain("the scenario");
    }

    const others = portal(() => no(503));                        // any other failure is no reason to sign in or ask again
    expect(await check(...await newRun())).toContain("OFFLINE MODE");
    expect([others.mock.calls.length, request.mock.calls.length]).toEqual([0, 1]);
  });

  it("the same tool in a server is as it was: a refusal is answered from this machine and disturbs no other sign-in", async () => {
    vi.resetModules();
    const { getSynaluxJwt } = await import("../src/utils/synaluxJwt.js"), { verifyBehaviorHandler } = await import("../src/tools/behavioralVerifierHandler.js");
    expect(await getSynaluxJwt()).toBe("token-1");
    let refuse = () => {}, arrive = () => {};
    request.mockReset().mockImplementation((url: unknown) => new Promise(done => {
      if (String(url).endsWith("/auth/jwt")) arrive = () => done(answer()); else refuse = () => done(no(401));
    }));
    const check = verifyBehaviorHandler({ file_path: "a.ts", change_summary: "e" });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    later(14 * 60);
    const renewal = getSynaluxJwt();                             // for example of skill_save
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    refuse();
    expect((await check).content[0].text).toContain("OFFLINE MODE");
    arrive();
    expect(await renewal).toBe("token-2");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("a refusal removes only the token it is about, never a newer one", async () => {
    await signIn();
    const { dropSharedToken } = await import("../src/utils/sharedSignIn.js");
    dropSharedToken("an older one");
    expect(content().jwt).toBe("token-1");
    dropSharedToken("token-1");
    expect(readdirSync(folder())).toEqual([]);
  });

  it("nothing else changes: a server, its cloud memory and its skills sign in for themselves, whatever is shared", async () => {
    const skill = (text: string) => ({ name: "mine", content: `---\nname: mine\ndescription: d\n---\n${text}\n` });
    const server = async () => { vi.resetModules(); return { ...await import("../src/utils/synaluxJwt.js"), ...await import("../src/tools/skillScopeHandlers.js"), memory: new (await import("../src/storage/synalux.js")).SynaluxStorage() }; };
    await signIn();
    const filed = readFileSync(file(), "utf8"), signIns = portal(() => ok({ projects: [] }));
    let one = await server();
    expect(await one.getSynaluxJwt()).toBe("token-2");
    await one.memory.listProjects();
    expect(signIns).toHaveBeenCalledTimes(2);
    expect(readFileSync(file(), "utf8")).toBe(filed);

    // The limit is met: no token, so a skill is saved here, also after the server's own work in the background.
    portal(() => no(403, { error: "requires a paid plan" }), () => no(429));
    one = await server();
    expect(await one.getSynaluxJwt()).toBeNull();
    expect((await one.skillSaveHandler(skill("while limited"))).content[0].text).toContain("LOCALLY");
    // It is over: the portal decides, and what is here stays.
    portal(() => no(403, { error: "requires a paid plan" }));
    one = await server();
    expect((await one.skillSaveHandler(skill("another version"))).content[0].text).toContain("403");
    expect(readFileSync(join(home, ".agents", "skills", "mine", "SKILL.md"), "utf8")).toContain("while limited");
  });

  it("the file is private and holds no lasting key", async () => {
    await signIn();
    expect(Object.keys(content()).sort()).toEqual(["account", "at", "jwt", "tick", "ttlMs"]);
    expect(readFileSync(file(), "utf8")).not.toContain(KEY);
    expect([statSync(file()).mode & 0o777, statSync(folder()).mode & 0o777]).toEqual([0o600, 0o700]);
    chmodSync(folder(), 0o755);
    later(61);
    await signIn();
    expect(statSync(folder()).mode & 0o777).toBe(0o700);
  });

  it("a file that is damaged, readable by others or a link is not used", async () => {
    await signIn();
    const good = content(), elsewhere = join(home, "elsewhere.json");
    const put = (value: unknown, mode = 0o600) => { rmSync(file(), { force: true }); writeFileSync(file(), typeof value === "string" ? value : JSON.stringify(value), { mode }); chmodSync(file(), mode); };
    const cases: Record<string, () => void> = {
      damaged: () => put("{"), "nothing in it": () => put("null"), "with a number as token": () => put({ ...good, jwt: 5 }), "without a time": () => put({ ...good, at: null }),
      "without the other time": () => put({ ...good, tick: undefined }), "without an end": () => put({ ...good, ttlMs: null }), "readable by others": () => put(good, 0o644),
      "a link": () => { writeFileSync(elsewhere, JSON.stringify(good), { mode: 0o600 }); rmSync(file(), { force: true }); symlinkSync(elsewhere, file()); },
      "a folder": () => { rmSync(file(), { force: true }); mkdirSync(file()); },
    };
    for (const [name, make] of Object.entries(cases)) {
      make();
      request.mockReset().mockImplementation(async () => answer("own"));
      expect(await signIn(), name).toBe("own");
      expect(readdirSync(folder()), name).toEqual(["session.json"]);
    }
    expect(JSON.parse(readFileSync(elsewhere, "utf8"))).toEqual(good); // nothing was written through the link
  });

  it("a folder that is a link gets no token", async () => {
    mkdirSync(join(home, ".prism-mcp"), { mode: 0o700 });
    mkdirSync(join(home, "elsewhere"));
    symlinkSync(join(home, "elsewhere"), folder());
    expect(await signIn()).toBe("token-1");
    expect(readdirSync(join(home, "elsewhere"))).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("without a writable folder every run signs in for itself, as before", async () => {
    mkdirSync(join(home, ".prism-mcp"), { mode: 0o500 });
    try { expect([await signIn(), await signIn()]).toEqual(["token-1", "token-2"]); }
    finally { chmodSync(join(home, ".prism-mcp"), 0o700); }
  });

  it("on Windows, where a file mode protects nothing, nothing is shared", async () => {
    await signIn();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(await signIn()).toBe("token-2");
    expect(content().jwt).toBe("token-1");
  });

  it("neither the token nor the key is ever logged", async () => {
    const lines: string[] = [];
    for (const name of ["error", "log", "warn"] as const) vi.spyOn(console, name).mockImplementation((...args) => { lines.push(args.join(" ")); });
    vi.resetModules();
    vi.doMock("../src/utils/logger.js", () => ({ debugLog: (line: string) => lines.push(line) }));
    const { commandSignIn } = await import("../src/utils/sharedSignIn.js");
    await commandSignIn.renew((await commandSignIn.get())!);
    vi.doUnmock("../src/utils/logger.js");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toMatch(/token-\d|synalux_sk_/);
  });
});
