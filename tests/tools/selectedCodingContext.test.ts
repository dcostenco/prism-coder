import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { callOllamaGenerate, groundAnswer, probeTemplateOverhead } from '../../src/tools/prismInferHandler.js';
import { parseAnswerCheckPolicy } from '../../src/utils/inferencePolicy.js';
const text = readFileSync(new URL('../fixtures/answer-check-policy.synthetic.json', import.meta.url), 'utf8');
const policy = parseAnswerCheckPolicy(text, createHash('sha256').update(text).digest('hex'))!;
afterEach(() => vi.unstubAllGlobals());
describe('selected model context binding', () => {
    it('pins generation, template probes and all answer-check attempts to the admitted context', async () => {
        const requests: any[] = [];
        const fetcher = vi.fn(async (url: any, init?: RequestInit) => {
            if (String(url).endsWith('/api/show')) return new Response(JSON.stringify({ system: '' }));
            requests.push(JSON.parse(String(init?.body)));
            return new Response(JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 3, message: { content: 'PASS' } }));
        });
        vi.stubGlobal('fetch', fetcher);
        const id = 'context-binding:tag';
        await callOllamaGenerate('http://local', id, 'code', 'system', 128, 0, 1000, false, undefined, undefined, 4096);
        await probeTemplateOverhead('http://local', id, true, 4096);
        await groundAnswer({ policy, ollamaUrl: 'http://local', model: id, prompt: 'code', messages: [], answer: 'answer', numCtx: 4096, fetchImpl: fetcher });
        expect(requests.length).toBeGreaterThanOrEqual(3);
        expect(requests.every(request => request.model === id && request.options.num_ctx === 4096)).toBe(true);
        // A cache entry probed at another context must not bypass the pin.
        await probeTemplateOverhead('http://local', id, true, 2048);
        expect(requests.at(-1).options.num_ctx).toBe(2048);
    });
});
describe('reasoning left in an Ollama answer', () => {
    const reply = (content: string) => vi.fn(async (_url: any, _init?: RequestInit) => new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content } })));
    const ask = async (content: string, think: boolean | undefined = false, execution?: { keepLoaded?: boolean }) => {
        const fetcher = reply(content); vi.stubGlobal('fetch', fetcher);
        const result = await callOllamaGenerate('http://local', 'm:tag', 'code', 'system', 128, 0, 1000, think, undefined, undefined, undefined, execution);
        return { result, body: JSON.parse(String(fetcher.mock.calls.at(-1)![1]!.body)) };
    };
    it('drops reasoning closed by </think> at the start of a line outside code; reasoning alone is think_only', async () => {
        expect((await ask("```python\ndraft()\n```\n</think>```python\nfinal()\n```")).result).toMatchObject({ ok: true, text: "```python\nfinal()\n```" });
        expect((await ask('only reasoning\n</think>  ')).result).toEqual({ ok: false, reason: 'think_only' });
        expect((await ask('plain answer')).result).toMatchObject({ ok: true, text: 'plain answer' });
    });
    it('keeps a literal </think> in code, mid-line, after a real <think>, or when thinking was asked for', async () => {
        const inCode = "```js\nconst close =\n</think>\n```\nDone.";
        expect((await ask(inCode)).result).toMatchObject({ ok: true, text: inCode });
        const midLine = 'The closing tag is </think> in this template.';
        expect((await ask(midLine)).result).toMatchObject({ ok: true, text: midLine });
        const tagged = '<think>plan</think>\nanswer';
        expect((await ask(tagged)).result).toMatchObject({ ok: true, text: tagged });
        const thinking = 'reasoning\n</think>answer';
        expect((await ask(thinking, true)).result).toMatchObject({ ok: true, text: thinking });
    });
    it('asks Ollama to keep a kept-loaded model resident, and only that model', async () => {
        expect((await ask('a', false, { keepLoaded: true })).body.keep_alive).toBe(-1);
        expect((await ask('a', false)).body).not.toHaveProperty('keep_alive');
    });
});
describe('the answer check on a kept-loaded model', () => {
    it('asks Ollama to keep it resident only when its Keep loaded setting is on', async () => {
        for (const keepLoaded of [true, false]) {
            const fetcher = vi.fn(async (url: any, _init?: RequestInit) => new Response(JSON.stringify(String(url).endsWith('/api/show') ? { system: '' }
                : { done: true, done_reason: 'stop', prompt_eval_count: 3, message: { content: 'PASS' } })));
            await groundAnswer({ policy, ollamaUrl: 'http://local', model: 'm:tag', prompt: 'code', messages: [], answer: 'answer', numCtx: 4096, fetchImpl: fetcher, keepLoaded });
            const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/chat')).map(([, init]) => JSON.parse(String(init!.body)));
            expect(bodies.length).toBeGreaterThan(0);
            expect(bodies.every(body => keepLoaded ? body.keep_alive === -1 : !('keep_alive' in body))).toBe(true);
        }
    });
});
