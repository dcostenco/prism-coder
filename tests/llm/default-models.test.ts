/** The default models and current models' answers. Only the network is replaced: the real SDKs send and raise. */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({} as Record<string, string>));
vi.mock('../../src/storage/configStorage.js', async original => ({
  ...await original<typeof import('../../src/storage/configStorage.js')>(),
  getSettingSync: (key: string, fallback = '') => settings[key] ?? fallback,
}));
vi.mock('../../src/config.js', async original => ({ ...await original<typeof import('../../src/config.js')>(), GOOGLE_API_KEY: 'local-test-key' }));
import { invokeClawAgent } from '../../src/darkfactory/clawInvocation.js';
import { isDashboardSettingKeyAllowed } from '../../src/dashboard/settingsPolicy.js';
import { researchPaperAnalysisHandler } from '../../src/tools/handlers.js';
import { localDefaults } from '../../src/utils/localDefaults.js';
const TEXT = (text: string) => ({ type: 'text', text });
const THINKING = { type: 'thinking', thinking: '', signature: 'x' };
let sent: { model: string; body: any }[];
// gone: names answered with 404; status: another error for all; blocks: an Anthropic answer; stop: an unusual finish.
let gone: Set<string>, status: number, blocks: object[], stop: string | undefined;

async function network(input: any, init?: any): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const body = JSON.parse(String(init.body));
  const google = url.hostname === 'generativelanguage.googleapis.com';
  const model: string = google ? /models\/([^:]+):/.exec(url.pathname)![1] : body.model;
  sent.push({ model, body });
  const reply = (code: number, json: object) => new Response(JSON.stringify(json), { status: code, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } });
  const refuse = (code: number, message: string) => reply(code, { type: 'error', error: { type: 'refused', message } });
  if (status !== 200) return refuse(status, 'the provider says no');
  if (gone.has(model)) return refuse(404, `model ${model} was not found.`);
  if (google) return reply(200, { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: stop ?? 'STOP' }] });
  if (url.hostname === 'api.anthropic.com') {
    if (['tool', 'any'].includes(body.tool_choice?.type)) return refuse(400, 'tool_choice: forced tool use is not supported');
    return reply(200, { type: 'message', role: 'assistant', content: blocks, stop_reason: stop ?? 'end_turn' });
  }
  if ((/(^|\.)api\.openai\.com$/.test(url.hostname) || (model === 'gpt-6-luna' && url.hostname !== '127.0.0.1')) && 'max_tokens' in body) return refuse(400, "Unsupported parameter: 'max_tokens'");
  return reply(200, { choices: [{ index: 0, finish_reason: stop ?? 'stop', message: { role: 'assistant', content: 'ok' } }] });
}
const load = {
  anthropic: async () => new (await import('../../src/utils/llm/adapters/anthropic.js')).AnthropicAdapter(),
  openai: async () => new (await import('../../src/utils/llm/adapters/openai.js')).OpenAIAdapter(),
  gemini: async () => new (await import('../../src/utils/llm/adapters/gemini.js')).GeminiAdapter(),
};
const PROVIDERS = ['anthropic', 'openai', 'gemini'] as const;
/** A saved model for each provider, so that a test does not depend on what the default is. */
const saved = (model?: string) => {
  Object.assign(settings, { anthropic_model: model ?? 'claude-current', openai_model: model ?? 'gpt-current' });
  vi.stubEnv('PRISM_TEXT_MODEL', model ?? 'gemini-current');
};
const image = (llm: { generateImageDescription(data: string, type: string): Promise<string> }) => llm.generateImageDescription('AA==', 'image/png');
const explained = (model: string, where = 'AI Providers') => new RegExp(`answered 404 for the model "${model}": .*${where}`, 's');

beforeEach(() => {
  vi.resetModules();                    // the adapters keep the default model and the limit once read
  for (const key of Object.keys(settings)) delete settings[key];
  Object.assign(settings, { anthropic_api_key: 'local-test-key', openai_api_key: 'local-test-key' });
  for (const name of ['PRISM_ANTHROPIC_MODEL', 'PRISM_ANTHROPIC_MAX_TOKENS', 'PRISM_TEXT_MODEL', 'PRISM_TEXT_PROVIDER', 'ANTHROPIC_BASE_URL']) vi.stubEnv(name, undefined);
  sent = []; gone = new Set(['claude-sonnet-4-20250514', 'gpt-4o-mini', 'gemini-2.5-flash']); status = 200; blocks = [TEXT('ok')]; stop = undefined;
  vi.stubGlobal('fetch', network);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('current models', () => {
  it.each([['anthropic', 'claude-sonnet-5-5'], ['openai', 'gpt-6-luna'], ['gemini', 'gemini-3.5-flash-lite']] as const)('%s: without a saved model the new default is asked for', async (name, model) => {
    await expect((await load[name]()).generateText('hi')).resolves.toBe('ok');
    expect(sent.map(r => r.model)).toEqual([model]);
  });
  it('Anthropic: the text is read wherever it stands, and an answer without text says why', async () => {
    saved();
    const claude = await load.anthropic();
    blocks = [THINKING, TEXT('one')];
    await expect(claude.generateText('hi')).resolves.toBe('one');
    await expect(image(claude)).resolves.toBe('one');
    blocks = [THINKING, TEXT('one'), TEXT('two')];
    await expect(claude.generateText('hi')).resolves.toBe('onetwo');
    blocks = []; stop = 'refusal';
    await expect(claude.generateText('hi')).rejects.toThrow(/stop reason: refusal, the model declined the request/);
    await expect(image(claude)).resolves.toBe('');
  });
  it('Anthropic: JSON is asked for without a tool', async () => {
    saved();
    const claude = await load.anthropic();
    const json = () => claude.generateText('json', 'Be brief.', { json: true, requireCompleteResponse: true });
    for (const answer of ['{"ok":true}', '```json\n{"ok":true}\n```', '```{"ok":true}```', 'Here it is:\n{"ok":true}', 'Here:\n```json\n{"ok":true}\n```\nDone.', '[{"ok":true}]']) {
      blocks = [THINKING, TEXT(answer)];
      await expect(json()).resolves.toBe('{"ok":true}');
    }
    for (const { body } of sent) {
      expect(body).not.toHaveProperty('tools');
      expect(body).not.toHaveProperty('tool_choice');
      expect(body.system).toMatch(/^Be brief\..*one JSON object/s);
    }
    for (const answer of ['wrong', '[1]', 'null', '{"a":1} or {"b":2}', '}{', '']) {
      blocks = [TEXT(answer)];
      await expect(json()).rejects.toThrow(/Structured response missing: not a JSON object \(stop reason: end_turn\)/);
    }
    blocks = [TEXT('{"ok":true}')]; stop = 'max_tokens';
    await expect(json()).rejects.toThrow(/did not complete/);
  });
  it('Anthropic: the limits leave room for thinking', async () => {
    saved();
    const claude = await load.anthropic();
    await claude.generateText('hi');
    await claude.generateText('hi', undefined, { maxOutputTokens: 4096 });
    await image(claude);
    expect(sent.map(r => r.body.max_tokens)).toEqual([16000, 12288, 9216]);
    expect(sent.some(r => 'system' in r.body)).toBe(false);   // JSON is asked for only where it is wanted
  });
  it.each(['https://api.openai.com/v1', 'https://eu.api.openai.com/v1'])('OpenAI at %s gets max_completion_tokens', async address => {
    saved(); settings.openai_base_url = address;
    const openai = await load.openai();
    await openai.generateText('hi', undefined, { maxOutputTokens: 4096 });
    await image(openai);
    expect(sent.map(r => r.body.max_completion_tokens)).toEqual([12288, 9216]);
    expect(sent.some(r => 'max_tokens' in r.body || 'temperature' in r.body)).toBe(false);
  });
  it('OpenAI: without a saved model the default gets the same form behind a gateway', async () => {
    settings.openai_base_url = 'https://gateway.example.test/v1';
    const openai = await load.openai();
    await openai.generateText('hi', undefined, { maxOutputTokens: 4096 });
    await image(openai);
    expect(sent.map(r => [r.model, r.body.max_completion_tokens])).toEqual([['gpt-6-luna', 12288], ['gpt-6-luna', 9216]]);
  });
});

describe('embeddings of a server of one\'s own', () => {
  it.each([['sends plain numbers whatever is asked', false], ['packs them when it is asked to', true]] as const)('a server that %s: the vector arrives as sent', async (_name, packs) => {
    const vector = Array.from({ length: 768 }, (_, i) => Math.fround(i / 1000));
    settings.openai_base_url = 'http://localhost:1234/v1';
    vi.stubGlobal('fetch', async (_input: any, init: any) => {
      const packed = packs && JSON.parse(String(init.body)).encoding_format === 'base64';
      const embedding = packed ? Buffer.from(new Float32Array(vector).buffer).toString('base64') : vector;
      return new Response(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding }] }), { headers: { 'content-type': 'application/json' } });
    });
    await expect((await load.openai()).generateEmbedding('text')).resolves.toEqual(vector);
  });
});

describe('a model the provider no longer offers', () => {
  it.each(PROVIDERS)('%s names it and where to change it, for every kind of request', async name => {
    saved('gone-model'); gone.add('gone-model');
    const llm: any = await load[name]();
    const where = name === 'gemini' ? 'PRISM_TEXT_MODEL' : 'AI Providers';   // the dashboard has no Gemini model field
    const calls: [string, () => Promise<unknown>, string?][] = [['gone-model', () => llm.generateText('hi')], ['gone-model', () => image(llm)]];
    if (llm.extractImageText) calls.push(['gone-model', () => llm.extractImageText('AA==', 'image/png')]);
    if (name !== 'anthropic') {
      const embedding = localDefaults().embedding[name];
      gone.add(embedding); calls.push([embedding, () => llm.generateEmbedding('text'), name === 'gemini' ? 'update Prism' : where]);
    }
    for (const [model, call, place = where] of calls) {
      const error = await call().then(() => null, (e: any) => e);
      expect(error?.message).toMatch(explained(model, place));
      expect(error.message).not.toMatch(/auth|API key|\.\./i);   // the first two are read elsewhere as a missing key
      expect(error.cause.status).toBe(404);
    }
  });
  it('names a server of one\'s own by its host', async () => {
    saved('gone-model'); gone.add('gone-model'); settings.openai_base_url = 'http://127.0.0.1:11434/v1';
    await expect((await load.openai()).generateText('hi')).rejects.toThrow(/^127\.0\.0\.1:11434 answered 404/);
  });
  it('reaches a Factory step and the research paper tool', async () => {
    saved('gone-model'); gone.add('gone-model');
    const step = await invokeClawAgent({ objective: 'Local fixture', maxIterations: 1, modelOverride: 'gone-model' },
      { id: 'local-fixture', current_step: 'PLAN', project: 'fixture' } as any, 5_000);
    expect(step.resultText).toMatch(explained('gone-model'));   // a job's own model goes to the OpenAI adapter
    const paper = await researchPaperAnalysisHandler({ paperContent: 'A made-up sentence. '.repeat(10) });
    expect(paper.content[0].text).toMatch(explained('gone-model', 'PRISM_TEXT_MODEL'));
  });
});

describe('where the message sends a person, and what it must not break', () => {
  it('the dashboard saves every model field it offers', () => {
    expect(['anthropic_model', 'openai_model', 'openai_embedding_model'].filter(key => !isDashboardSettingKeyAllowed(key))).toEqual([]);
  });
  it.each(['claude-opus-4-20250514', 'claude-opus-4-1-20250805'])('%s is sent, so that its 404 is explained', async model => {
    saved(model); gone.add(model);    // the SDK allows these two names less without streaming
    await expect((await load.anthropic()).generateText('hi')).rejects.toThrow(explained(model));
  });
  it('an empty saved value or variable means the default', async () => {
    saved(''); vi.stubEnv('PRISM_ANTHROPIC_MODEL', ''); settings.openai_embedding_model = '';
    const claude = await load.anthropic(), openai = await load.openai();
    await claude.generateText('hi'); await image(claude);
    await openai.generateText('hi'); await image(openai);
    await openai.generateEmbedding('text').catch(() => {});   // the fake network has no vectors
    const { text, embedding } = localDefaults();
    expect(sent.map(r => r.model)).toEqual([text.anthropic, text.anthropic, text.openai, text.openai, embedding.openai]);
  });
  it('a saved name is sent without the blanks around it', async () => {
    saved(' chosen \n'); settings.openai_embedding_model = ' chosen ';
    const claude = await load.anthropic(), openai = await load.openai();
    await claude.generateText('hi'); await openai.generateText('hi'); await image(openai);
    await openai.generateEmbedding('text').catch(() => {});   // the fake network has no vectors
    expect(sent.map(r => r.model)).toEqual(['chosen', 'chosen', 'chosen', 'chosen']);
  });
  it('guard: a missing model is not read as a missing key, whatever the server is called', async () => {
    saved('gone-model'); gone.add('gone-model'); settings.openai_base_url = 'https://oauth-gateway.example.test/v1';
    vi.stubEnv('PRISM_TEXT_PROVIDER', 'openai');
    const { generateTestMeQuestions } = await import('../../src/tools/graphHandlers.js');
    await expect(generateTestMeQuestions({ contextItems: [] }, 'node')).resolves.toEqual({ questions: [], reason: 'generation_failed' });
  });
  it.each(['docs/WEB_SCHOLAR.md', 'examples/langgraph-agent/README.md', 'examples/vercel-ai-sdk-prism/README.md'])('%s names no model that has ended', page => {
    expect(readFileSync(page, 'utf8')).not.toMatch(/2\.[05] Flash|Gemini 2\.|gemini-2\.|gpt-4o|claude-sonnet-4-2025/);
  });
});

describe('guards: what stays as it was', () => {
  it.each([
    ['anthropic', 'claude-3-opus-20240229', (m: string) => { settings.anthropic_model = m; }],
    ['anthropic', 'claude-3-5-haiku-20241022', (m: string) => vi.stubEnv('PRISM_ANTHROPIC_MODEL', m)],
    ['openai', 'gpt-4-turbo', (m: string) => { settings.openai_model = m; }],
    ['gemini', 'gemini-1.5-pro', (m: string) => vi.stubEnv('PRISM_TEXT_MODEL', m)],
  ] as const)('guard: %s asks for the chosen model %s unchanged', async (name, model, choose) => {
    choose(model);
    await (await load[name]()).generateText('hi');
    expect(sent.map(r => r.model)).toEqual([model]);
  });
  it('guard: a saved Anthropic limit stays', async () => {
    saved(); settings.anthropic_max_tokens = '2000';
    await (await load.anthropic()).generateText('hi');
    expect(sent[0].body.max_tokens).toBe(2000);
  });
  it.each(['http://127.0.0.1:11434/v1', 'https://provider.example.test/v1'])('guard: %s gets max_tokens as given', async address => {
    saved(); settings.openai_base_url = address;
    const openai = await load.openai();
    await openai.generateText('hi', undefined, { maxOutputTokens: 4096 });
    await image(openai);
    expect(sent.map(r => r.body.max_tokens)).toEqual([4096, 1024]);
    expect(sent.some(r => 'max_completion_tokens' in r.body || 'temperature' in r.body)).toBe(false);
  });
  it('guard: a server on this computer gets max_tokens as given, also without a saved model', async () => {
    settings.openai_base_url = 'http://127.0.0.1:1234/v1';
    const openai = await load.openai();
    await openai.generateText('hi', undefined, { maxOutputTokens: 4096 });
    await image(openai);
    expect(sent.map(r => r.body.max_tokens)).toEqual([4096, 1024]);
  });
  it.each(PROVIDERS)('guard: %s leaves other errors unchanged', async name => {
    saved();
    const llm = await load[name]();
    for (const code of [401, 429, 500]) {
      status = code;
      const error: any = await llm.generateText('hi').then(() => null, (e: unknown) => e);
      expect(error?.status).toBe(code);
      expect(error.message).not.toMatch(/answered 404/);
    }
  });
  it.each([['anthropic', 'max_tokens'], ['openai', 'length'], ['gemini', 'MAX_TOKENS']] as const)('guard: %s refuses a cut answer when a complete one is required', async (name, cut) => {
    saved(); stop = cut;
    await expect((await load[name]()).generateText('hi', undefined, { requireCompleteResponse: true })).rejects.toThrow(/did not complete/);
  });
});

/** The published end of each packaged cloud model; where none is published, the day to look again. */
const ENDS: Record<string, [date: string, page: string]> = {
  'claude-sonnet-5-5': ['2027-09-28', 'https://platform.claude.com/docs/en/about-claude/model-deprecations'],
  'gpt-6-luna': ['2027-06-30', 'https://developers.openai.com/api/docs/deprecations and, for Codex, https://learn.chatgpt.com/docs/models'],
  'gemini-3.5-flash-lite': ['2027-06-30', 'https://aistudio.google.com/docs/deprecations'],
  'gemini-embedding-001': ['2028-05-14', 'https://aistudio.google.com/docs/deprecations'],
  'text-embedding-3-small': ['2027-06-30', 'https://developers.openai.com/api/docs/deprecations'],
  'voyage-3.5': ['2027-06-30', 'https://docs.voyageai.com/docs/embeddings'],
  'gemini-3.6-flash': ['2027-06-30', 'https://aistudio.google.com/docs/deprecations'],
};
const tooClose = (end: string, today: number) => Date.parse(end) - today < 60 * 86_400_000;

describe('the end of a default model is noticed 60 days before', () => {
  it('every packaged cloud model has a date that is far enough away', () => {
    const { embedding: { local: _local, ...embedding }, text, managed_hosts } = localDefaults();
    const due = [embedding, text, managed_hosts].flatMap(group => Object.values(group)).flatMap(model => {
      const [date, page] = ENDS[model] ?? [];
      if (!date) return [`${model} has no date: add it to ENDS with the provider's page`];
      return tooClose(date, Date.now()) ? [`${model}: ${date} is less than 60 days away. Look at ${page}; if an end is published, put the replacement into config/local-defaults.json and its date here, otherwise move the date`] : [];
    });
    expect(due).toEqual([]);
  });
  it('fails at 59 days and passes at 61', () => {
    expect([59, 61].map(days => tooClose('2030-01-01', Date.parse('2030-01-01') - days * 86_400_000))).toEqual([true, false]);
  });
});
