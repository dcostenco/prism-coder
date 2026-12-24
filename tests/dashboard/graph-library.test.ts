import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { JSDOM, VirtualConsole } from 'jsdom';
import { renderDashboardHTML } from '../../src/dashboard/ui.js';
import { DASHBOARD_READ_MESSAGES } from '../../src/dashboard/readMessages.js';

vi.mock('../../src/storage/index.js', async original => ({ ...await original<object>(), getStorage: async () => ({}) }));

const documentOf = (html: string) => new JSDOM(html).window.document;
const OUTSIDE_LINKS = 'link[href^="https:"]';
const page = documentOf(renderDashboardHTML('test'));
// The library's address and checksum are taken from the page: the worker has to agree with the page.
const tag = page.querySelector('script[src*="//"]')!;
const LIBRARY = tag.getAttribute('src')!;
const CHECKSUM = tag.getAttribute('integrity');
const SHEET = page.querySelector(`${OUTSIDE_LINKS}[rel="stylesheet"]`)!.getAttribute('href')!;
const ORIGIN = 'http://127.0.0.1:3000';
const OWN = `${ORIGIN}/later.svg`; // an own file that the install does not store
const OLD = 'prism-pwa-v2.1'; // the store of the released versions up to 20.24.1
const good = (url: string) => `good ${url}`;
const checksumOf = (file: string) => file === good(LIBRARY) ? CHECKSUM : `sha384-of ${file}`;

// The real /sw.js and offline page, as the real dashboard server hands them out.
let folder: string, worker: string, offline: string;
const servers: http.Server[] = [];

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'graph-library-'));
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, folder);
  const free = http.createServer();
  await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
  const wanted = (free.address() as AddressInfo).port;
  await new Promise(resolve => free.close(resolve));
  vi.stubEnv('PRISM_DASHBOARD_PORT', String(wanted));
  vi.stubEnv('PRISM_DASHBOARD_NO_TOKEN', '1');
  for (const name of ['PRISM_DASHBOARD_USER', 'PRISM_DASHBOARD_PASS', 'PRISM_JWKS_URI', 'AUTH_JWKS_URI']) vi.stubEnv(name, '');
  const listen = http.Server.prototype.listen;
  const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args: any[]) {
    servers.push(this);
    return listen.apply(this, args as never);
  });
  const { startDashboardServer } = await import('../../src/dashboard/server.js');
  await startDashboardServer();
  spy.mockRestore();
  const base = `http://127.0.0.1:${(servers.at(-1)!.address() as AddressInfo).port}`;
  worker = await (await fetch(`${base}/sw.js`)).text();
  offline = await (await fetch(`${base}/offline.html`)).text();
});

afterAll(async () => {
  for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  (await import('../../src/storage/configStorage.js')).closeConfigStorage();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

type Answer = Response | { ok: false; status: 0; type: 'opaque'; clone(): Answer; text(): Promise<string> };
const opaque = (): Answer => ({ ok: false, status: 0, type: 'opaque', clone: opaque, text: async () => '' });

/** A browser's stores, own cache and network, in memory. `net.answer` replaces the answers, `net.down` cuts the network,
 *  `net.silent` lets every request wait 30 seconds in vain; `net.asked` counts the requests for the library. */
function browser() {
  const stores = new Map<string, Map<string, Answer>>(); // searched in the order they were made
  const kept = new Map<string, Answer>(); // the browser's own cache, which may keep the library for a year
  const net = { down: false, silent: false, clock: 0, asked: 0, answer: undefined as undefined | (() => Answer) };
  const key = (request: string | { url: string }) => new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;
  const fetchNet = async (request: string | { url: string }, init?: { integrity?: string; cache?: string }) => {
    const url = key(request);
    if (init?.cache === 'reload') kept.delete(url); // measured: the kept copy goes before the network answers
    let answer = kept.get(url)?.clone();
    if (!answer) {
      if (url === LIBRARY) net.asked++;
      if (net.silent) net.clock += 30_000;
      if (net.down || net.silent) throw new TypeError('no answer');
      answer = net.answer ? net.answer() : new Response(good(url));
      if (url === LIBRARY && answer.ok) kept.set(url, answer.clone());
    }
    if (init?.integrity && init.integrity !== checksumOf(await answer.clone().text())) throw new TypeError('wrong checksum');
    return answer;
  };
  const store = (entries: Map<string, Answer>) => ({
    put: async (request: string, answer: Answer) => { entries.set(key(request), answer); },
    addAll: async (list: string[]) => { for (const entry of list) entries.set(key(entry), await fetchNet(entry)); },
  });
  const caches = {
    open: async (name: string) => store(stores.get(name) ?? stores.set(name, new Map()).get(name)!),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (request: string, options?: { cacheName?: string }) => [...stores]
      .find(([name, entries]) => name === (options?.cacheName ?? name) && entries.has(key(request)))?.[1].get(key(request))!.clone(),
  };
  const handlers: Record<string, (event: unknown) => void> = {};
  const self = { addEventListener: (type: string, handler: (event: unknown) => void) => { handlers[type] = handler; }, skipWaiting() {}, clients: { claim() {} } };
  return {
    net, caches, fetch: fetchNet,
    /** Installs and activates the worker, as the first load after an update does. */
    async start() {
      vm.runInNewContext(worker, { self, caches, fetch: fetchNet, Response, URL, Date: { now: () => net.clock } });
      for (const type of ['install', 'activate']) {
        let done: unknown;
        handlers[type]({ waitUntil: (promise: unknown) => { done = promise; } });
        await done;
      }
    },
    /** What the page receives for one GET; null is a network error. */
    async get(url: string, mode = 'cors') {
      let done: Promise<Answer | null> | undefined;
      handlers.fetch({ request: { method: 'GET', mode, url: key(url) }, respondWith: (promise: Promise<Answer>) => { done = promise; } });
      const answer = await done!;
      await new Promise(resolve => setImmediate(resolve)); // the worker stores after it answers
      return answer && { status: answer.status, text: await answer.text() };
    },
  };
}

describe('dashboard graph library and stored copies', () => {
  it('asks for one outside script only: an exact version with a checksum', () => {
    expect(page.querySelectorAll('script[src*="//"]')).toHaveLength(1);
    expect(LIBRARY).toMatch(/^https:\/\/unpkg\.com\/vis-network@\d+\.\d+\.\d+\/standalone\/umd\/vis-network\.min\.js$/);
    expect(CHECKSUM).toMatch(/^sha384-[A-Za-z0-9+/]{64}$/);
    expect(tag.getAttribute('crossorigin')).toBe('anonymous');
  });

  it('asks for outside styles so that the worker can see whether the answer is good', () => {
    const asked = (document: Document) => [...document.querySelectorAll(OUTSIDE_LINKS)].map(link => `${link.getAttribute('rel')} ${link.getAttribute('crossorigin')}`);
    // The early connection serves the sheet only if both ask in the same way.
    expect(asked(page)).toEqual(['preconnect anonymous', 'stylesheet anonymous']);
    expect(asked(documentOf(offline))).toEqual(['stylesheet anonymous']);
  });

  it.each([
    ['a changed file', () => new Response('changed library')],
    ['an answer 503', () => new Response('busy', { status: 503 })],
  ])('neither hands over nor stores %s, and gets the right file at the next load', async (_, bad) => {
    const device = browser();
    await device.start();
    device.net.answer = bad;
    expect(await device.get(LIBRARY)).toBeNull();
    expect(await device.caches.match(LIBRARY)).toBeUndefined();
    expect(device.net.asked).toBe(2); // once more past the browser's own cache, not for ever
    device.net.answer = undefined;
    expect(await device.get(LIBRARY)).toEqual({ status: 200, text: good(LIBRARY) });
    device.net.down = true;
    expect(await device.get(LIBRARY)).toEqual({ status: 200, text: good(LIBRARY) });
  });

  it.each([
    ['Guard: takes the right copy', undefined, { status: 200, text: good(LIBRARY) }],
    ['refuses a changed copy', () => new Response('changed library'), null],
  ])('%s from the own cache of the browser when there is no network', async (_, sent, expected) => {
    const device = browser();
    device.net.answer = sent;
    await device.fetch(LIBRARY); // the first visit: the page loads the library before there is a worker
    device.net.answer = undefined;
    await device.start();
    device.net.down = true;
    expect(await device.get(LIBRARY)).toEqual(expected);
  });

  it('does not wait a second time when the source gives no answer', async () => {
    const device = browser();
    await device.start();
    device.net.silent = true;
    expect(await device.get(LIBRARY)).toBeNull();
    expect(device.net.asked).toBe(1);
  });

  it.each([503, 404, 401, 0])('passes a failed answer (%s, 0 is unreadable) through once and does not store it', async status => {
    const failed = () => status ? new Response('failed', { status }) : opaque();
    const device = browser();
    await device.start();
    for (const url of [OWN, SHEET]) {
      device.net.answer = failed;
      expect((await device.get(url))!.status).toBe(failed().status);
      expect(await device.caches.match(url)).toBeUndefined();
      device.net.answer = undefined;
      expect(await device.get(url)).toEqual({ status: 200, text: good(url) });
    }
  });

  it('deletes the store of the released versions at the first load after the update', async () => {
    const device = browser();
    await (await device.caches.open(OLD)).put(LIBRARY, new Response('stored long ago'));
    await device.start();
    expect(await device.caches.keys()).not.toContain(OLD);
    expect(await device.caches.keys()).toHaveLength(1);
  });

  it('does not answer from a store with the old name that is written again later', async () => {
    const device = browser();
    await device.start();
    // The old worker finishes a slow download after the clean-up.
    await (await device.caches.open(OLD)).put(LIBRARY, new Response('stored long ago'));
    expect(await device.get(LIBRARY)).toEqual({ status: 200, text: good(LIBRARY) });
  });

  it.each([
    ['the library is missing', false, 200, 'Graph unavailable. Reload the page to try again.'],
    ['Guard: the data cannot be read', true, 503, DASHBOARD_READ_MESSAGES.graphUnavailable],
  ])('says what helps when there is no graph (%s)', async (_, library, status, message) => {
    const dashboard = new JSDOM(renderDashboardHTML('test'), {
      runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        if (library) window.vis = { Network: class { on() {} } } as never;
        window.fetch = (async (input: string | URL | Request) => String(input).startsWith('/api/graph')
          ? new Response(JSON.stringify({ nodes: [{ id: 'a', label: 'a', group: 'project' }], edges: [] }), { status }) : new Response('{}')) as typeof window.fetch;
      },
    });
    await (dashboard.window as unknown as { loadGraph(): Promise<void> }).loadGraph();
    // The graph box and the line beside its title.
    for (const place of ['#network-container', '.graph-stats']) expect(dashboard.window.document.querySelector(place)!.textContent).toBe(message);
    await new Promise(resolve => setTimeout(resolve, 50));
    dashboard.window.close();
  });

  it('Guard: keeps good answers and the offline page for a time without network', async () => {
    const device = browser();
    await device.start();
    for (const url of [OWN, SHEET]) await device.get(url);
    device.net.down = true;
    for (const url of [OWN, SHEET]) expect(await device.get(url)).toEqual({ status: 200, text: good(url) });
    expect((await device.get('/', 'navigate'))!.text).toBe(good(`${ORIGIN}/offline.html`));
  });
});
