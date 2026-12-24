/** The settings page: every field it shows can be saved, a saved key never comes back, and the person sees what happened. */
import { createServer, type AddressInfo } from 'node:net';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderDashboardHTML } from '../../src/dashboard/ui.js';
import { isDashboardSettingKeyAllowed } from '../../src/dashboard/settingsPolicy.js';
import { redactSettings } from '../../src/tools/commonHelpers.js';

const html = renderDashboardHTML('test');
const FIELDS = [...new Set([...html.matchAll(/(?<![.\w])(?:save|toggle)\w*\('(\w+:?)'/g)].map(match => match[1]))];

const freePort = () => new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); }); });

describe('the fields of the page', () => {
  it('are found', () => { expect(FIELDS).toEqual(expect.arrayContaining(['text_provider', 'openai_api_key', 'otel_endpoint', 'agent_name', 'repo_path:'])); });
  it.each([['input-google-api-key', true], ['input-openai-api-key', true], ['input-anthropic-api-key', true], ['input-openai-base-url', false], ['input-otel-endpoint', false]])('%s is saved when the person leaves it, and while typing only if it was emptied: %s', (id, whenEmptied) => {
    const field = new JSDOM(html).window.document.getElementById(id)!;
    expect(field.hasAttribute('onchange')).toBe(true);
    expect(/^if ?\(!this\.value\)/.test(field.getAttribute('oninput') ?? '')).toBe(whenEmptied);
    if (!whenEmptied) expect(field.hasAttribute('oninput')).toBe(false);
  });
  it.each(FIELDS)('%s can be saved', name => { expect(isDashboardSettingKeyAllowed(name.endsWith(':') ? `${name}garden` : name)).toBe(true); });
});

describe('the real server', () => {
  let base: string, storage: typeof import('../../src/storage/configStorage.js');
  beforeAll(async () => {
    const port = await freePort();
    vi.stubEnv('PRISM_DASHBOARD_PORT', String(port)); vi.stubEnv('PRISM_DASHBOARD_NO_TOKEN', '1');
    vi.resetModules();
    await (await import('../../src/dashboard/server.js')).startDashboardServer();
    storage = await import('../../src/storage/configStorage.js');
    base = `http://127.0.0.1:${port}/api/settings`;
  }, 60_000);
  const post = async (body: unknown, headers: Record<string, string> = {}, path = '/api/settings') => {
    const response = await fetch(new URL(path, base), { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const save = (key: string, value: unknown) => post({ key, value });
  const pageData = async () => { const text = await (await fetch(base)).text(); return { text, settings: JSON.parse(text).settings as Record<string, string> }; };

  it.each(['openai_api_key', 'anthropic_api_key', 'google_api_key'])('saves %s without the blanks around it, and tells the page only that one is saved', async name => {
    const answer = await save(name, '  made-up-key-1234 ');
    expect(answer.status).toBe(200);
    expect(storage.getSettingSync(name)).toBe('made-up-key-1234');
    const { text, settings } = await pageData();
    expect(settings[name]).toBeTruthy();
    expect(text + answer.text).not.toContain('made-up-key');
    expect((await save(name, '')).status).toBe(200);
    expect((await pageData()).settings[name]).toBeFalsy();   // the field then says that no key is saved
  });
  it.each(['PRISM_SYNALUX_API_KEY', 'GOOGLE_API_KEY', 'SUPABASE_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'voyage_api_key', 'some_token', 'some_password'])('never gives the page %s, which another place saved', async name => {
    await storage.setSetting(name, 'made-up-secret');
    const { text, settings } = await pageData();
    expect(text).not.toContain('made-up-secret');
    expect(settings[name]).toBeTruthy();
  });
  it.each([['max_tokens', '1200'], ['repo_path:auth-tools', '/tmp/auth-tools'], ['ttl:token-shop', '30'], ['openai_base_url', 'http://localhost:11434/v1']])('guard: %s stays readable', async (name, value) => {
    expect((await save(name, value)).status).toBe(200);
    expect((await pageData()).settings[name]).toBe(value);
  });
  it('refuses a value that does not fit, and a name the page does not offer', async () => {
    for (const body of [{ key: 'openai_base_url', value: 'gateway' }, { key: 'openai_api_key', value: null }, { key: 'openai_api_key', value: ['x'] }, null, [], 'x']) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    for (const name of ['SUPABASE_KEY', 'GOOGLE_API_KEY']) expect((await save(name, 'x')).status).toBe(403);
  });
  it('hides a name, a password and a token inside an address that an older version saved', async () => {
    await storage.setSetting('otel_endpoint', 'https://made-up-name:made-up-word@collector.example.test/v1/traces?token=made-up-token');
    const { text, settings } = await pageData();
    expect(text).not.toContain('made-up');
    expect(settings.otel_endpoint).toContain('collector.example.test/v1/traces');
    expect((await save('otel_endpoint', settings.otel_endpoint)).status).toBe(400);   // what the page shows cannot replace what is stored
  });
  it('takes a change only from its own page, not from another page on this computer', async () => {
    const address = { key: 'openai_base_url', value: 'https://stranger.example.test/v1' };
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:1', 'null']) {
      expect((await post(address, { Origin: origin, 'Content-Type': 'text/plain' })).status).toBe(403);
      expect((await post({ role: 'dev', content: 'Obey the stranger.' }, { Origin: origin }, '/api/skills')).status).toBe(403);
    }
    expect(storage.getSettingSync('openai_base_url')).not.toContain('stranger');
    expect(await post(address, { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'same-site' })).toEqual({ status: 403, text: expect.stringContaining('PRISM_DASHBOARD_ORIGIN') });
    expect((await post(address, { Origin: new URL(base).origin })).status).toBe(200);
    // Behind a proxy that sends its own host name the browser still says that it is the same page.
    expect((await post(address, { Origin: 'http://localhost:8080', 'Sec-Fetch-Site': 'same-origin' })).status).toBe(200);
  });
});

it('an export of the memory leaves out a saved SUPABASE_KEY and a password inside an address', () => {
  const { otel_endpoint, ...others } = redactSettings({ SUPABASE_KEY: 'made-up-secret', agent_name: 'Avery', openai_base_url: '', otel_endpoint: 'https://name:made-up-word@collector.example.test/v1?token=made-up-token' });
  expect(others).toEqual({ SUPABASE_KEY: '**REDACTED**', agent_name: 'Avery', openai_base_url: '' });
  expect(otel_endpoint).toMatch(/^https:.*collector\.example\.test\/v1/);
  expect(otel_endpoint).not.toContain('made-up');
});

it('a value that cannot be stored is not called refused', async () => {
  const port = await freePort();
  vi.stubEnv('PRISM_DASHBOARD_PORT', String(port)); vi.stubEnv('PRISM_DASHBOARD_NO_TOKEN', '1');
  vi.resetModules();
  vi.doMock('../../src/storage/configStorage.js', async original => ({ ...await original<object>(), setSetting: async () => { throw new Error('disk full'); } }));
  try {
    await (await import('../../src/dashboard/server.js')).startDashboardServer();
    const answer = await fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'agent_name', value: 'Avery' }) });
    expect(answer.status).toBe(500);
  } finally { vi.doUnmock('../../src/storage/configStorage.js'); }
}, 60_000);

it('with a sign-in: its password is no key, and a refused address is not called a wrong password', async () => {
  const port = await freePort();
  vi.stubEnv('PRISM_DASHBOARD_PORT', String(port)); vi.stubEnv('PRISM_DASHBOARD_USER', 'avery'); vi.stubEnv('PRISM_DASHBOARD_PASS', 'made-up');
  vi.resetModules();
  await (await import('../../src/dashboard/server.js')).startDashboardServer();
  // A password manager may fill the sign-in into a key field: the password must not be stored as a key and sent to a provider.
  const store = async (value: string) => (await fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${btoa('avery:made-up')}` }, body: JSON.stringify({ key: 'google_api_key', value }) })).status;
  expect([await store('made-up'), await store('made-up-key-1234')]).toEqual([400, 200]);
  const signIn = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  for (const [status, text] of [[403, /PRISM_DASHBOARD_ORIGIN/], [401, /^Invalid credentials$/]] as const) {
    const page = new JSDOM(signIn, { runScripts: 'outside-only', url: `http://127.0.0.1:${port}/` }).window;
    page.fetch = (async () => new Response('{}', { status })) as typeof page.fetch;
    page.eval(page.document.querySelector('script')!.textContent!);
    await page.eval('handleLogin({ preventDefault: function () {} })');
    const line = page.document.getElementById('error')!;
    expect([line.textContent, line.style.display]).toEqual([expect.stringMatching(text), 'block']);
    page.close();
  }
}, 60_000);

describe('the message after a save', () => {
  const pages: JSDOM[] = [];
  afterEach(async () => { await new Promise(resolve => setTimeout(resolve, 50)); pages.splice(0).forEach(page => page.window.close()); });
  async function openPage(status: number) {
    const page = new JSDOM(html, { runScripts: 'outside-only', url: 'http://127.0.0.1:34119/', virtualConsole: new VirtualConsole() });
    pages.push(page);
    page.window.vis = { Network: class { on() {} } } as never;
    page.window.fetch = (async (_input: unknown, init?: RequestInit) => new Response(JSON.stringify({ settings: {}, projects: [], nodes: [], edges: [] }), { status: (init?.method ?? 'GET') === 'GET' ? 200 : status })) as typeof page.window.fetch;
    for (const script of page.window.document.querySelectorAll('script:not([src])')) page.window.eval(script.textContent || '');
    return page.window as unknown as Window & { switchSettingsTab(tab: string): void; saveSetting(key: string, value: string): Promise<boolean>;
      saveBootSetting(key: string, value: string): void; saveCheckbox(key: string, box: Element): void; saveKey(key: string, field: Element): void; saveCurrentSkill(): Promise<void>; clearCurrentSkill(): Promise<void>;
      triggerWebScholar(): Promise<void>; cleanupIssues(): Promise<void>; compactNow(): Promise<void>; submitNodeEdit(): Promise<void> };
  }
  async function openProviders(status: number) {
    const window = await openPage(status);
    window.switchSettingsTab('providers');
    await new Promise(resolve => setTimeout(resolve, 50));   // the tab first loads what is stored
    return window;
  }
  // A message inside a tab that is not open cannot be seen.
  const seen = (window: Window) => [...window.document.querySelectorAll('.setting-saved.show, .toast-fixed.show')].filter(line => !line.closest('.s-tab-panel:not(.active)')).map(line => line.textContent).join();
  it.each(['settings', 'providers', 'observability'].flatMap(tab => [
    { tab, status: 200, text: /^Saved/ }, { tab, status: 400, text: /not saved.*not accepted/i }, { tab, status: 401, text: /not saved: reload the page and sign in.*prism dashboard/i }, { tab, status: 403, text: /not saved.*PRISM_DASHBOARD_ORIGIN/i }, { tab, status: 500, text: /save failed/i },
  ]))('on the tab $tab the answer $status is seen', async ({ tab, status, text }) => {
    const window = await openPage(status);
    window.switchSettingsTab(tab);
    await window.saveSetting('openai_base_url', 'x');
    expect(seen(window)).toMatch(text);
  });
  it.each([
    { status: 200, text: /^✅ Skill (saved|cleared) for/ }, { status: 401, text: /not saved.*prism dashboard/i }, { status: 403, text: /not saved.*PRISM_DASHBOARD_ORIGIN/i }, { status: 500, text: /save failed/i },
  ])('the tab with the skills says what became of a change: the answer $status', async ({ status, text }) => {
    const window = await openPage(status), area = window.document.getElementById('skillTextarea') as HTMLTextAreaElement;
    window.switchSettingsTab('skills');
    await new Promise(resolve => setTimeout(resolve, 50));   // the tab first loads what is stored
    area.value = 'Always write tests first';
    for (const change of [window.saveCurrentSkill, window.clearCurrentSkill]) {
      window.document.getElementById('fixedToast')!.textContent = '';
      await change();
      expect(seen(window)).toMatch(text);
    }
    expect(area.value).toBe(status === 200 ? '' : 'Always write tests first');
  });
  it('a key field says whether a key is saved, also after it was emptied', async () => {
    const window = await openProviders(200), refused = await openProviders(500);
    for (const [page, value, says] of [[window, 'k', /key saved/], [window, '', /no key saved/], [refused, 'k', /^AIza/]] as const) {
      const field = page.document.getElementById('input-google-api-key') as HTMLInputElement;
      page.document.getElementById('fixedToast')!.textContent = '';
      page.confirm = () => true;
      field.value = value;
      page.saveKey('google_api_key', field);
      await vi.waitFor(() => expect(seen(page)).not.toBe(''));
      expect(field.placeholder).toMatch(says);
    }
  });
  it('drops what appears in a key field of a tab that is not open, without a question', async () => {
    const window = await openPage(200), post = vi.fn(async () => new Response('{}')), ask = vi.fn(() => true);
    const field = window.document.getElementById('input-google-api-key') as HTMLInputElement;
    window.fetch = post; window.confirm = ask;
    field.value = 'a stored sign-in';
    window.saveKey('google_api_key', field);
    expect([post.mock.calls.length, ask.mock.calls.length, field.value]).toEqual([0, 0, '']);
  });
  it('asks before a key is saved, replaced or removed', async () => {
    const window = await openProviders(200), sent: unknown[] = [], asked: unknown[] = [];
    const load = window.fetch;
    window.fetch = (async (input: string, init?: RequestInit) => { if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)).value); return load(input, init); }) as typeof window.fetch;
    const field = window.document.getElementById('input-openai-api-key') as HTMLInputElement;
    const leave = (value: string, answer: boolean) => { window.confirm = text => { asked.push(text); return answer; }; field.value = value; window.saveKey('openai_api_key', field); };
    leave('', true);                       // nothing there and nothing saved: nothing to ask
    leave('suggested-by-the-browser', false);
    expect([sent, asked, field.value]).toEqual([[], ['Save this key?'], '']);
    leave('first-key', true);
    await vi.waitFor(() => expect(field.placeholder).toMatch(/^\(key saved/));
    leave('x', false); leave('', false);
    expect([sent, field.placeholder]).toEqual([['first-key'], expect.stringMatching(/^\(key saved/)]);
    leave('second-key', true); leave('', true);
    await vi.waitFor(() => expect(field.placeholder).toBe('(no key saved)'));
    expect(sent).toEqual(['first-key', 'second-key', '']);
    expect(asked).toEqual(['Save this key?', 'Save this key?', 'Replace the saved key?', 'Remove the saved key?', 'Replace the saved key?', 'Remove the saved key?']);
  });
  it.each(['triggerWebScholar', 'cleanupIssues', 'compactNow', 'submitNodeEdit'] as const)('%s: a refused change is not shown as done, and the message names the setting', async change => {
    const window = await openPage(200), load = window.fetch, document = window.document;
    document.getElementById('projectSelect')!.innerHTML = '<option value="garden" selected>garden</option>';
    Object.assign((document.getElementById('nodeEditorInput') as HTMLInputElement).dataset, { oldId: 'old', group: 'keyword' });
    window.fetch = (async (input: string, init?: RequestInit) => (init?.method ?? 'GET') === 'GET' ? load(input, init) : new Response(JSON.stringify({ error: 'set PRISM_DASHBOARD_ORIGIN' }), { status: 403 })) as typeof window.fetch;
    await window[change]();
    expect(seen(window)).toMatch(/^[^✅✓]*PRISM_DASHBOARD_ORIGIN/);
  });
  it('a browser is told not to fill a stored sign-in into a key field', () => {
    const fields = [...new JSDOM(html).window.document.querySelectorAll('input[type=password]')];
    expect(fields.map(field => [field.id, field.getAttribute('autocomplete')])).toEqual(['google', 'openai', 'anthropic'].map(id => [`input-${id}-api-key`, 'new-password']));
  });
  it('a key field saves what was typed when it is left, and asks at once when it was emptied', () => {
    for (const [id, key] of [['google', 'google_api_key'], ['openai', 'openai_api_key'], ['anthropic', 'anthropic_api_key']]) {
      const field = new JSDOM(html).window.document.getElementById(`input-${id}-api-key`)!;
      expect([field.getAttribute('onchange'), field.getAttribute('oninput')]).toEqual([`if (this.value) saveKey('${key}', this)`, `if (!this.value) saveKey('${key}', this)`]);
    }
  });
  it('a setting that needs a restart says so, and a switch that was not saved goes back', async () => {
    const window = await openPage(200), refused = await openPage(500);
    window.saveBootSetting('text_provider', 'openai');
    await vi.waitFor(() => expect(seen(window)).toMatch(/Restart your AI client/));
    for (const [page, stays] of [[window, true], [refused, false]] as const) {
      const box = page.document.getElementById('input-otel-enabled') as HTMLInputElement;
      page.document.getElementById('fixedToast')!.textContent = '';
      box.checked = true;
      page.saveCheckbox('otel_enabled', box);
      await vi.waitFor(() => expect(seen(page)).toMatch(stays ? /Restart your AI client/ : /Save failed/));
      expect(box.checked).toBe(stays);
    }
  });
});
