/**
 * A server that starts while Synalux refuses the sign-in ("too many requests").
 *
 * Seen live on 2026-12-25: every new server ended seconds after its start. The
 * plan could not be read, the storage refused to guess one, and the background
 * runner's start was not awaited, so its error ended the process.
 *
 * Drives the BUILT server over stdio against a stand-in for Synalux on the
 * loopback address, with a HOME of its own: nothing here reaches synalux.ai.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cli.js");
const STORE = new URL("../../dist/storage/configStorage.js", import.meta.url).href;
/** As the portal makes them: it gives out the same one for five minutes after its time of issue. */
const TOKEN = `h.${Buffer.from(JSON.stringify({ iat: Math.floor(Date.now() / 1000) })).toString("base64url")}.s`;
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/server.js");

describe("a start while the sign-in is refused", { timeout: 60_000 }, () => {
  const cleanup: Array<() => unknown> = [];
  let signIns = 0, asked: string[] = [], open = false;
  afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

  async function portal(limited = true) {
    signIns = 0; asked = []; open = false;
    const server = http.createServer((req, res) => {
      asked.push(String(req.url));
      if (req.url === "/api/v1/auth/jwt") signIns += 1;
      if (!limited) {
        const body = req.url === "/api/v1/auth/jwt" ? { status: "success", jwt: TOKEN, expires_in: 900 }
          : { requires_verification: false, reason: "stand-in" };
        const allowed = req.url === "/api/v1/auth/jwt" || req.headers.authorization === `Bearer ${TOKEN}`;
        setTimeout(() => { res.writeHead(allowed ? 200 : 401, { "content-type": "application/json" }); res.end(JSON.stringify(allowed ? body : {})); }, 100);
        return;
      }
      if (open) {
        const known = req.url === "/api/v1/auth/jwt" ? { status: "success", jwt: TOKEN, expires_in: 900 }
          : req.url === "/api/v1/prism/memory" ? { status: "success", projects: ["after-the-pause"], context: { last_summary: "kept through the pause", version: 1 } } : null;
        res.writeHead(known ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(known ?? {}));
        return;
      }
      res.writeHead(429, { "content-type": "application/json", "retry-after": "300" });
      res.end(JSON.stringify({ status: "error", error: "Rate limit exceeded. Try again later." }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    cleanup.push(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** A HOME of its own, signed in at the stand-in. */
  function environment(url: string): Record<string, string> {
    expect(existsSync(SERVER), `built server missing at ${SERVER}: run npm run build`).toBe(true);
    const home = mkdtempSync(path.join(tmpdir(), "prism-start-without-plan-"));
    cleanup.push(() => { try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* reclaimed later */ } });
    return { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, PRISM_SKILL_SYNC_DISABLED: "true",
      PRISM_DISABLE_HOOK_AUTOINSTALL: "1", PRISM_DEBUG_LOGGING: "true", PRISM_DARK_FACTORY_ENABLED: "true",
      PRISM_STORAGE: "auto", PRISM_SYNALUX_BASE_URL: url, PRISM_SYNALUX_API_KEY: ["synalux", "sk", "stand_in"].join("_") };
  }

  /** One Prism command as a hook runs it (not spawnSync: the stand-in answers from this process). */
  function command(env: Record<string, string>, ...args: string[]) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>(done => {
      const child = spawn(process.execPath, [CLI, ...args], { env, timeout: 20_000 });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += String(chunk); });
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      child.on("close", status => done({ status, stdout, stderr }));
    });
  }

  async function start(env: Record<string, string>) {
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], stderr: "pipe", env });
    let log = "", closed = false;
    transport.stderr!.on("data", chunk => { log += String(chunk); });
    const client = new Client({ name: "start-without-plan", version: "1.0.0" });
    await client.connect(transport);
    client.onclose = () => { closed = true; };
    cleanup.push(() => client.close());
    const until = async (what: string, condition: () => boolean, seconds: number) => {
      const end = Date.now() + seconds * 1000;
      while (!condition()) {
        if (closed || Date.now() > end) throw new Error(`${what}: ${closed ? "the server ended" : "not seen"}\n${log.slice(-1500)}`);
        await new Promise(done => setTimeout(done, 50));
      }
    };
    return { client, until, log: () => log, closed: () => closed };
  }

  it("while sign-ins are refused a check answers from this machine, and leaves nothing behind", async () => {
    const url = await portal();
    const env = environment(url);
    for (let n = 0; n < 3; n++) {
      const run = await command(env, "verify-behavior", "--file", "src/a.ts", "--summary", "edit");
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("OFFLINE MODE");
    }
    expect(signIns).toBe(3);
    expect(existsSync(path.join(env.HOME, ".prism-mcp", "sign-in"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("the checks of a signed-in user share one sign-in, one after the other and all at once; a server has its own", async () => {
    const url = await portal(false), env = environment(url);
    // Signed in as the dashboard does it: the account is saved in the settings, no launcher passes a key.
    const { PRISM_SYNALUX_API_KEY: key, PRISM_SYNALUX_BASE_URL: _url, ...hook } = env;
    const store = `const s = await import(${JSON.stringify(STORE)}); await s.setSetting("PRISM_SYNALUX_BASE_URL", ${JSON.stringify(url)});
      await s.setSetting("PRISM_SYNALUX_API_KEY", ${JSON.stringify(key)}); process.exit(0);`;
    expect(await new Promise(done => spawn(process.execPath, ["--input-type=module", "-e", store], { env: hook }).on("close", done))).toBe(0);
    const ask = () => command(hook, "verify-behavior", "--file", "src/a.ts", "--summary", "edit");
    expect((await ask()).stdout).toContain("stand-in");
    for (const run of await Promise.all(Array.from({ length: 6 }, ask))) expect(run.stdout, run.stderr).toContain("stand-in");
    for (let n = 0; n < 4; n++) expect((await ask()).stdout).toContain("stand-in");
    expect(signIns).toBe(1);
    asked = [];
    const server = await start({ ...hook, PRISM_STORAGE: "synalux" });
    await server.until("the cloud memory", () => asked.includes("/api/v1/prism/factory/verification"), 20);
    expect(signIns).toBeGreaterThan(1);
  });

  it.skipIf(process.platform === "win32")("local first: a signed-in machine that goes offline saves here, also with a shared sign-in at hand", async () => {
    const url = await portal(false), env = environment(url);
    const { PRISM_SYNALUX_API_KEY: key, PRISM_SYNALUX_BASE_URL: _url, ...hook } = env;
    const store = `const s = await import(${JSON.stringify(STORE)}); await s.setSetting("PRISM_SYNALUX_BASE_URL", ${JSON.stringify(url)});
      await s.setSetting("PRISM_SYNALUX_API_KEY", ${JSON.stringify(key)}); process.exit(0);`;
    await new Promise(done => spawn(process.execPath, ["--input-type=module", "-e", store], { env: hook }).on("close", done));
    await command(hook, "verify-behavior", "--file", "src/a.ts", "--summary", "edit");
    expect(existsSync(path.join(hook.HOME, ".prism-mcp", "sign-in", "session.json"))).toBe(true);
    await cleanup.shift()!();                                    // the portal is gone
    const { client } = await start({ ...hook, PRISM_STORAGE: "local" });
    const call = async (tool: string, args: Record<string, unknown>) =>
      ((await client.callTool({ name: tool, arguments: args })).content as Array<{ text: string }>)[0].text;
    expect(await call("skill_save", { name: "kept-here", content: "---\nname: kept-here\ndescription: d\n---\nText long enough to be a skill.\n" })).toContain("LOCALLY");
    expect(await call("skill_manage", { action: "list" })).toContain("kept-here");
  });

  it("local first: without an account nobody signs in and nothing is shared; local memory works, also while the sign-in is refused", async () => {
    const url = await portal(), signedIn = environment(url);
    const { PRISM_SYNALUX_API_KEY: _key, ...noAccount } = environment(url);
    for (const [name, env, asks] of [["no account", noAccount, false], ["refused", signedIn, true]] as const) {
      signIns = 0;
      const { client } = await start({ ...env, PRISM_STORAGE: "local" });
      const call = async (tool: string, args: Record<string, unknown>) =>
        ((await client.callTool({ name: tool, arguments: args })).content as Array<{ text: string }>)[0].text;
      const id = /conversation_id="([^"]+)"/.exec(await call("session_bootstrap", { prompt: "hello" }))![1];
      await call("session_load_context", { project: "local-first", conversation_id: id });
      expect(await call("session_save_ledger", { project: "local-first", conversation_id: id, summary: "kept on this machine" }), name).toMatch(/saved/i);
      expect(await call("knowledge_search", { project: "local-first", query: "machine" }), name).toContain("kept on this machine");
      await command(env, "verify-behavior", "--file", "src/a.ts", "--summary", "edit");
      expect(signIns > 0, name).toBe(asks);
      expect(existsSync(path.join(env.HOME, ".prism-mcp", "sign-in")), name).toBe(false);
    }
  });

  it("stays up and answers, and guesses no plan", async () => {
    const url = await portal();
    const server = await start(environment(url));
    await server.until("the refused sign-in", () => /Could not verify the Synalux cloud-memory entitlement/.test(server.log()), 20);
    await new Promise(done => setTimeout(done, 1500));
    expect(server.closed(), server.log().slice(-1500)).toBe(false);
    expect((await server.client.listTools()).tools.length).toBeGreaterThan(5);
    expect(server.log()).not.toContain("[DarkFactory] Background runner started.");
    expect(server.log()).toMatch(/\[DarkFactory\] Start failed, next try in \d+ s/);
  });

  it("a server that started during a pause shows its memory once Synalux answers again, without a new start", async () => {
    const url = await portal(), env = environment(url);
    // Another key is saved than the launcher's: the storage first checks which one is good, and does not open without an answer.
    const store = `const s = await import(${JSON.stringify(STORE)}); await s.setSetting("PRISM_SYNALUX_BASE_URL", ${JSON.stringify(url)});
      await s.setSetting("PRISM_SYNALUX_API_KEY", ${JSON.stringify(["synalux", "sk", "saved"].join("_"))}); process.exit(0);`;
    const { PRISM_SYNALUX_API_KEY: _key, ...home } = env;
    await new Promise(done => spawn(process.execPath, ["--input-type=module", "-e", store], { env: home }).on("close", done));
    const server = await start({ ...env, PRISM_STORAGE: "synalux", PRISM_DARK_FACTORY_POLL_MS: "500" });
    await server.until("the refused sign-in", () => /Storage pre-warm failed/.test(server.log()), 20);
    expect((await server.client.listResources()).resources).toEqual([]);
    open = true;
    await server.until("the start of the runner", () => server.log().includes("[DarkFactory] Background runner started."), 20);
    const { resources } = await server.client.listResources();
    expect(resources.map(one => one.name).join()).toContain("after-the-pause");
    expect(JSON.stringify(await server.client.readResource({ uri: resources[0].uri }))).toContain("kept through the pause");
  });
});
