/**
 * The Skills tab shows the rules a person has saved, or says that it cannot.
 *
 * Saving stored them under `user_skill:<role>` while the page read `skill:<role>`, so
 * the field was empty when the tab was opened again, and the next save replaced the
 * earlier rules. An empty field after a failed read would do the same.
 */
import { createServer, type AddressInfo } from 'node:net';
import { createClient } from '@libsql/client';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderDashboardHTML } from '../../src/dashboard/ui.js';

let base: string;
let storage: typeof import('../../src/storage/configStorage.js');
const pages: JSDOM[] = [];   // the settings stay between the tests, so each test takes a role of its own

beforeAll(async () => {
  const port = await new Promise<number>(resolve => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
  vi.stubEnv('PRISM_DASHBOARD_PORT', String(port));
  vi.stubEnv('PRISM_DASHBOARD_NO_TOKEN', '1');
  vi.resetModules();
  await (await import('../../src/dashboard/server.js')).startDashboardServer();
  storage = await import('../../src/storage/configStorage.js');
  base = `http://127.0.0.1:${port}`;
}, 60_000);

afterEach(() => { pages.splice(0).forEach(page => page.window.close()); });

type Read = (path: string, init?: RequestInit) => Promise<Response>;
const fromServer: Read = (path, init) => fetch(new URL(path, base), init);

/** The page in a browser window; only the calls of the Skills tab reach the server. */
async function openTab(role = 'dev', read: Read = fromServer) {
  const calls: string[] = [];
  let answers = 0;
  const page = new JSDOM(renderDashboardHTML('test'), {
    runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.fetch = (async (path: string, init?: RequestInit) => {
        if (!String(path).startsWith('/api/skills')) return new Response('{}');
        calls.push(init?.method ?? 'GET');
        const response = await read(String(path), init);
        answers++;
        return response;
      }) as typeof window.fetch;
    },
  });
  pages.push(page);
  const { document } = page.window;
  const element = <T extends HTMLElement>(selector: string) => document.querySelector(selector) as T;
  const field = element<HTMLTextAreaElement>('#skillTextarea');
  const tab = {
    calls, field,
    get note() { return element('#skillCharCount').textContent ?? ''; },
    get toast() { return element('#fixedToast').textContent ?? ''; },
    choose(next: string) {
      const select = element<HTMLSelectElement>('#skillRoleSelect');
      select.value = next;
      select.dispatchEvent(new page.window.Event('change'));
    },
    open() { (page.window as any).switchSettingsTab('skills'); },
    async ready() {
      await vi.waitFor(() => expect(answers).toBeGreaterThan(0));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(field.disabled).toBe(false);
    },
    async save(text: string) {
      field.value = text;
      element('#spanel-skills .skill-save-btn').click();
      await vi.waitFor(() => expect(tab.toast).toContain('Skill saved'));
    },
    press(selector: string) { element(selector).click(); },
  };
  element<HTMLSelectElement>('#skillRoleSelect').value = role;
  tab.open();
  return tab;
}

const stored = (role: string) => storage.getSetting(`user_skill:${role}`, '(none)');

describe('the rules a person has saved', () => {
  it('stand in the field when the tab is opened again, so a new rule is added to them', async () => {
    const first = await openTab();
    await first.ready();
    expect(first.field.value).toBe('');
    await first.save('- Write the test first');

    const second = await openTab();
    await second.ready();
    expect(second.field.value).toBe('- Write the test first');
    expect(second.note).toBe('22 chars');
    await second.save(`${second.field.value}\n- Keep functions short`);

    expect(await stored('dev')).toBe('- Write the test first\n- Keep functions short');
    const other = await openTab('qa');
    await other.ready();
    expect(other.field.value).toBe('');
  });

  it('are gone after Clear, also when the tab is opened again', async () => {
    await storage.setSetting('skill:lead', 'rules from an old version');
    await storage.setSetting('user_skill:lead', 'my rules');
    const tab = await openTab('lead');
    await tab.ready();
    expect(tab.field.value).toBe('my rules');
    tab.press('#spanel-skills .skill-clear-btn');
    await vi.waitFor(() => expect(tab.toast).toContain('Skill cleared'));

    const again = await openTab('lead');
    await again.ready();
    expect(again.field.value).toBe('');
  });

  it('are shown when another window has saved them', async () => {
    await (await openTab('qa')).ready();   // this window has read its settings
    const other = createClient({ url: `file:${process.env.PRISM_CONFIG_PATH}` });
    await other.execute({ sql: 'INSERT INTO system_settings (key, value) VALUES (?, ?)', args: ['user_skill:global', 'rules from the other window'] });
    other.close();

    const tab = await openTab('global');
    await tab.ready();
    expect(tab.field.value).toBe('rules from the other window');
  });

  it('are still shown when an old version stored them under the former name', async () => {
    await storage.setSetting('skill:pm', 'rules from an old version');
    const tab = await openTab('pm');
    await tab.ready();
    expect(tab.field.value).toBe('rules from an old version');
  });
});

describe('when the saved rules cannot be read', () => {
  it.each([
    ['the server refuses', async () => new Response('{"error":"no"}', { status: 401 })],
    ['the server fails', async () => new Response('{"error":"no"}', { status: 500 })],
    ['the answer holds no rules', async () => new Response('{}')],
    ['there is no connection', async () => { throw new TypeError('fetch failed'); }],
  ] as [string, Read][])('%s: the page says so and saves nothing over them', async (_case, read) => {
    await storage.setSetting('user_skill:dev', 'my rules');
    const tab = await openTab('dev', read);
    await vi.waitFor(() => expect(tab.note).toContain('could not be loaded'));

    expect(tab.field.disabled).toBe(true);
    tab.press('#spanel-skills .skill-save-btn');
    tab.press('#spanel-skills .skill-clear-btn');
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(tab.calls).toEqual(['GET']);
    expect(await stored('dev')).toBe('my rules');
  });

  it('a page whose sign-in has ended names the way back', async () => {
    const tab = await openTab('dev', async () => new Response('{}', { status: 401 }));
    await vi.waitFor(() => expect(tab.note).toContain('sign in, or run the command prism dashboard'));
  });

  it('what the person has typed stays in sight, but never under another role', async () => {
    let broken = false;
    const tab = await openTab('dev', (path, init) => broken ? Promise.reject(new TypeError('fetch failed')) : fromServer(path, init));
    await tab.ready();
    tab.field.value = 'typed, not saved yet';
    broken = true;

    tab.open();
    await vi.waitFor(() => expect(tab.note).toContain('could not be loaded'));
    expect(tab.field.value).toBe('typed, not saved yet');
    tab.choose('qa');
    await vi.waitFor(() => expect(tab.note).toContain('could not be loaded'));
    expect(tab.field.value).toBe('');
  });

  it('opening the tab again reads them again', async () => {
    await storage.setSetting('user_skill:dev', 'my rules');
    let broken = true;
    const tab = await openTab('dev', (path, init) => broken ? Promise.reject(new TypeError('fetch failed')) : fromServer(path, init));
    await vi.waitFor(() => expect(tab.note).toContain('could not be loaded'));

    broken = false;
    tab.open();
    await tab.ready();
    expect(tab.field.value).toBe('my rules');
    expect(tab.note).toBe('8 chars');
  });
});

describe('a late answer', () => {
  /** Holds back the answers whose turn is named; `release` lets them through. */
  function held(...turns: number[]) {
    let turn = 0;
    const waiting: (() => void)[] = [];
    const read: Read = async (path, init) => {
      const answer = await fromServer(path, init);
      if (turns.includes(turn++)) await new Promise<void>(resolve => waiting.push(resolve));
      return answer;
    };
    const release = async () => { waiting.splice(0).forEach(go => go()); await new Promise(resolve => setTimeout(resolve, 40)); };
    return { read, release, arrived: (count = 1) => vi.waitFor(() => expect(waiting).toHaveLength(count)) };
  }

  it('for one role does not stand under another role', async () => {
    await storage.setSetting('user_skill:security', 'rules of security');
    await storage.setSetting('user_skill:ux', 'rules of ux');
    const late = held(0);
    const tab = await openTab('security', late.read);
    await late.arrived();
    tab.choose('ux');
    await tab.ready();
    expect(tab.field.value).toBe('rules of ux');

    await late.release();
    expect(tab.field.value).toBe('rules of ux');
    expect(tab.field.disabled).toBe(false);
  });

  it('for the same role does not replace what the person has typed since', async () => {
    await storage.setSetting('user_skill:security', 'rules of security');
    const late = held(0);
    const tab = await openTab('security', late.read);
    await late.arrived();
    tab.open();
    await tab.ready();
    tab.field.value = 'rules of security and one more';

    await late.release();
    expect(tab.field.value).toBe('rules of security and one more');
  });

  it('that is a failure does not switch off what was read since', async () => {
    await storage.setSetting('user_skill:security', 'rules of security');
    let fail = () => {};
    let first = true;
    const tab = await openTab('security', (path, init) => {
      if (!first) return fromServer(path, init);
      first = false;
      return new Promise((_resolve, reject) => { fail = () => reject(new TypeError('fetch failed')); });
    });
    tab.open();
    await tab.ready();

    fail();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(tab.field.value).toBe('rules of security');
    expect(tab.field.disabled).toBe(false);
  });

  it('to Clear does not empty the field of another role', async () => {
    await storage.setSetting('user_skill:security', 'rules of security');
    await storage.setSetting('user_skill:ux', 'rules of ux');
    const late = held(1);
    const tab = await openTab('security', late.read);
    await tab.ready();
    tab.press('#spanel-skills .skill-clear-btn');
    await late.arrived();
    tab.choose('ux');
    await vi.waitFor(() => expect(tab.field.value).toBe('rules of ux'));

    await late.release();
    expect(tab.toast).toContain('Skill cleared for security');
    expect(tab.field.value).toBe('rules of ux');
    expect(tab.note).toBe('11 chars');
  });
});
