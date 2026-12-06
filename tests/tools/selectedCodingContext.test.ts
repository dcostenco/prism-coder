import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { callOllamaGenerate, groundAnswer, probeTemplateOverhead } from '../../src/tools/prismInferHandler.js';
import { parseAnswerCheckPolicy } from '../../src/utils/inferencePolicy.js';
const text = readFileSync(new URL('../fixtures/answer-check-policy.synthetic.json', import.meta.url), 'utf8');
const policy = parseAnswerCheckPolicy(text, createHash('sha256').update(text).digest('hex'))!;
afterEach(() => vi.unstubAllGlobals());
describe('selected model context binding', () => {
    it('refuses a non-loopback Ollama endpoint for local-only calls before fetching', async () => {
        const fetcher = vi.fn(async () => new Response('{}'));
        vi.stubGlobal('fetch', fetcher);
        const result = await callOllamaGenerate(
            'http://fixture.invalid', 'fixture-model', 'example', undefined, 16, 0, 1000,
            undefined, undefined, undefined, undefined, { localOnly: true },
        );
        expect(result).toEqual({ ok: false, reason: 'ollama_local_endpoint_required' });
        expect(fetcher).not.toHaveBeenCalled();
    });
    it('keeps local-only Ollama requests on the configured loopback endpoint without redirects', async () => {
        const origin = 'http://127.0.0.1:11434';
        const fetcher = vi.fn(async (url: string) => new Response(JSON.stringify(
            url.endsWith('/api/show') ? { system: '' } : { message: { content: 'draft' }, done_reason: 'stop' },
        )));
        vi.stubGlobal('fetch', fetcher);
        const result = await callOllamaGenerate(
            origin + '/', 'fixture-model', 'example', 'system', 16, 0, 1000,
            undefined, undefined, undefined, undefined, { localOnly: true },
        );
        expect(result).toMatchObject({ ok: true, text: 'draft' });
        expect(fetcher).toHaveBeenCalledWith(origin + '/api/chat', expect.objectContaining({ redirect: 'error' }));
        expect(fetcher.mock.calls.every(([url]) => new URL(url).origin === origin)).toBe(true);
    });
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
        // A cache entry measured at another context must not bypass the pin.
        await probeTemplateOverhead('http://local', id, true, 2048);
        expect(requests.at(-1).options.num_ctx).toBe(2048);
    });
});
