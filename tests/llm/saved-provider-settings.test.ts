/** What a person saved on the page AI Providers is what the requests use. Only the network is replaced. */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ settings: {} as Record<string, string>, google: undefined as string | undefined, strict: false }));
vi.mock('../../src/storage/configStorage.js', async original => ({
  ...await original<typeof import('../../src/storage/configStorage.js')>(),
  getSettingSync: (key: string, fallback = '') => state.settings[key] ?? fallback,
}));
vi.mock('../../src/config.js', async original => ({ ...await original<typeof import('../../src/config.js')>(), get GOOGLE_API_KEY() { return state.google; }, get PRISM_STRICT_LOCAL_MODE() { return state.strict; } }));
vi.mock('../../src/utils/inferencePolicy.js', async original => ({ ...await original<object>(), requireMandatoryPolicies: async () => {} }));   // as on a signed-in computer
import { AnthropicAdapter } from '../../src/utils/llm/adapters/anthropic.js';
import { GeminiAdapter } from '../../src/utils/llm/adapters/gemini.js';
import { OpenAIAdapter } from '../../src/utils/llm/adapters/openai.js';
import { _resetLLMProvider, getEmbeddingProvider, getLLMProvider } from '../../src/utils/llm/factory.js';

let sent: { host: string; key: string | null }[];
beforeEach(() => {
  state.settings = {}; state.google = undefined; state.strict = false; sent = []; _resetLLMProvider();
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'PRISM_TEXT_PROVIDER', 'PRISM_EMBEDDING_PROVIDER']) vi.stubEnv(name, undefined);
  vi.stubGlobal('fetch', async (input: any, init?: any) => {
    const url = new URL(input instanceof Request ? input.url : String(input)); const headers = new Headers(init?.headers);
    if (url.username || url.password) throw new TypeError('Request cannot be constructed from a URL that includes credentials');   // as the real one
    sent.push({ host: url.host, key: headers.get('x-goog-api-key') ?? headers.get('x-api-key') ?? headers.get('authorization')?.replace('Bearer ', '') ?? null });
    return new Response(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }), { headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('the Google key', () => {
  it('saved on the page is used, before the one of the environment', async () => {
    state.settings.google_api_key = ' saved-key '; state.google = 'key-of-the-environment';
    await expect(new GeminiAdapter().generateText('hi')).resolves.toBe('ok');
    expect(sent.map(request => request.key)).toEqual(['saved-key']);
  });
  it('guard: one that an older version saved under the old name stays unused', () => {
    state.settings.GOOGLE_API_KEY = 'an-old-saved-key';
    expect(() => new GeminiAdapter()).toThrow(/GOOGLE_API_KEY.*dashboard/s);
  });
  it('saved on the page is not used for somebody who chose another provider that cannot start: the message names the real cause', () => {
    Object.assign(state.settings, { google_api_key: 'saved-key', text_provider: 'openai', openai_base_url: 'http://192.168.1.5:11434/v1' });
    expect(() => getLLMProvider()).toThrow(/OpenAI API key is not set/);
  });
  it('saved on the page is not used in the strict local mode, and the message does not send anybody there', () => {
    state.settings.google_api_key = 'saved-key'; state.strict = true;
    expect(() => getEmbeddingProvider()).toThrow(/GOOGLE_API_KEY(?!.*dashboard)/s);
  });
  it('guard: of the environment is used as before', async () => {
    state.google = 'key-of-the-environment';
    await new GeminiAdapter().generateText('hi');
    expect(sent.map(request => request.key)).toEqual(['key-of-the-environment']);
  });
});

describe('a field that was emptied counts as not set', () => {
  it('OpenAI: the address is the usual one, the key that of the environment', async () => {
    Object.assign(state.settings, { openai_base_url: '', openai_api_key: '' }); vi.stubEnv('OPENAI_API_KEY', 'env-key');
    await new OpenAIAdapter().generateText('hi');
    expect(sent).toEqual([{ host: 'api.openai.com', key: 'env-key' }]);
  });
  it.each([['http://localhost:11434/v1', 'ollama'], ['https://gateway.example.test/v1', null]])('OpenAI: the key of the environment does not go to %s', async (address, key) => {
    Object.assign(state.settings, { openai_base_url: address, openai_api_key: '' }); vi.stubEnv('OPENAI_API_KEY', 'env-key');
    if (key) { await new OpenAIAdapter().generateText('hi'); expect(sent.map(request => request.key)).toEqual([key]); }
    else expect(() => new OpenAIAdapter()).toThrow(/API key is not set/);
  });
  it('blanks count as nothing', async () => {
    Object.assign(state.settings, { openai_base_url: '  ', openai_api_key: ' ', anthropic_api_key: ' ' }); vi.stubEnv('OPENAI_API_KEY', 'env-key'); vi.stubEnv('ANTHROPIC_API_KEY', 'env-key');
    await new OpenAIAdapter().generateText('hi'); await new AnthropicAdapter().generateText('hi');
    expect(sent).toEqual([{ host: 'api.openai.com', key: 'env-key' }, { host: 'api.anthropic.com', key: 'env-key' }]);
  });
  it.each([['https://name:made-up-word@gateway.example.test/v1', 'saved-key'], ['https://gateway.example.test/v1', ' ']])('an odd value of an older version (%s, key "%s") never sends the text to another provider', async (address, key) => {
    Object.assign(state.settings, { text_provider: 'openai', openai_base_url: address, openai_api_key: key }); state.google = 'key-of-the-environment';
    await getLLMProvider().generateText('private text');
    expect(sent.map(request => request.host)).toEqual(['gateway.example.test']);
  });
  it('Anthropic: the key is that of the environment', async () => {
    state.settings.anthropic_api_key = ''; vi.stubEnv('ANTHROPIC_API_KEY', 'env-key');
    await new AnthropicAdapter().generateText('hi');
    expect(sent.map(request => request.key)).toEqual(['env-key']);
  });
  it('guard: what is saved goes first', async () => {
    Object.assign(state.settings, { openai_base_url: 'https://gateway.example.test/v1', openai_api_key: 'saved-key', anthropic_api_key: 'saved-key' });
    vi.stubEnv('OPENAI_API_KEY', 'env-key'); vi.stubEnv('ANTHROPIC_API_KEY', 'env-key');
    await new OpenAIAdapter().generateText('hi'); await new AnthropicAdapter().generateText('hi');
    expect(sent).toEqual([{ host: 'gateway.example.test', key: 'saved-key' }, { host: 'api.anthropic.com', key: 'saved-key' }]);
  });
});
