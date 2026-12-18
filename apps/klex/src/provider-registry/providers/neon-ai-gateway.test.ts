import { experimental_evaluate as evaluate } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getProviderSettingsJsonSchema, parseProviderSettings } from '@/config';

import type { ProviderContext, ProviderInstance } from '../provider-registry';
import { neonAiGatewayProviderDefinition as provider } from './neon-ai-gateway';

const instance: ProviderInstance = {
  id: 'neon',
  type: 'neon-ai-gateway',
  settings: {
    baseUrl: 'https://br-test.neon.tech',
    apiKey: 'nt_live_synthetic',
    headers: {
      authorization: 'wrong',
      'X-Custom': 'value',
      'X-Api-Key': 'wrong',
      'X-Goog-Api-Key': 'wrong',
    },
  },
};
const signal = () => new AbortController().signal;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Neon AI Gateway', () => {
  it('requires an environment-aware URL and token and marks secrets', () => {
    expect(
      parseProviderSettings('neon-ai-gateway', {
        baseUrl: '${env:NEON_URL}',
        apiKey: '${env:NEON_TOKEN}',
        headers: { tenant: '${env:TENANT}' },
      }),
    ).toMatchObject({ baseUrl: '${env:NEON_URL}' });
    for (const settings of [
      { apiKey: 'key' },
      { baseUrl: 'https://branch.example' },
      { baseUrl: 'invalid', apiKey: 'key' },
      { baseUrl: 'https://branch.example', apiKey: '' },
      { ...instance.settings, headers: { a: 1 } },
    ])
      expect(() =>
        parseProviderSettings('neon-ai-gateway', settings),
      ).toThrow();
    expect(getProviderSettingsJsonSchema('neon-ai-gateway')).toMatchObject({
      required: ['apiKey', 'baseUrl'],
      properties: { apiKey: { writeOnly: true }, headers: { writeOnly: true } },
    });
  });

  it.each([
    '',
    '/',
    '/v1',
    '/v1/chat/completions',
    '/v1/responses',
    '/v1/models',
    '/openai/v1',
    '/openai/v1/chat/completions',
    '/openai/v1/responses',
    '/openai/v1/models',
    '/anthropic',
    '/anthropic/v1',
    '/anthropic/v1/messages',
    '/gemini',
    '/gemini/v1beta',
    '/gemini/v1beta/models',
    '/gemini/v1beta/models/gemini-3-pro:generateContent',
    '/typesafe',
    '/typesafe/v1',
    '/typesafe/v1/systemone',
    '/ai-gateway/mlflow/v1',
  ])('normalizes %s for authenticated discovery', async (suffix) => {
    const fetch = vi.fn(async () =>
      Response.json({ object: 'list', data: [] }),
    );
    vi.stubGlobal('fetch', fetch);
    const abortSignal = signal();
    await provider.discoverModels(
      {
        ...instance,
        settings: {
          ...instance.settings,
          baseUrl: `https://br-test.neon.tech${suffix}///`,
        },
      },
      abortSignal,
    );
    expect(fetch).toHaveBeenCalledWith(
      new URL('https://br-test.neon.tech/v1/models'),
      expect.objectContaining({ signal: abortSignal }),
    );
  });

  it.each([
    ['claude-sonnet-4-6', '/anthropic/v1/messages', 'anthropic.messages'],
    [
      'anthropic/claude-sonnet-4-5',
      '/anthropic/v1/messages',
      'anthropic.messages',
    ],
    [
      'databricks-anthropic/claude-sonnet-4-5',
      '/anthropic/v1/messages',
      'anthropic.messages',
    ],
    [
      'databricks-claude-sonnet-4-6',
      '/anthropic/v1/messages',
      'anthropic.messages',
    ],
    ...[
      'gpt-5-3-codex',
      'gpt-5-5-pro',
      'gpt-5-4-mini',
      'gpt-5.4',
      'openai/gpt-5.4',
      'databricks-openai/gpt-5.4',
      'codex-mini-latest',
      'openai/codex-mini-latest',
      'gpt-5.4-pro',
      'gpt-5.3-codex',
      'gpt-6-custom',
      'chatgpt-custom',
      'o1',
      'o3-mini',
      'o3',
      'o4-mini',
    ].map((id) => [id, '/openai/v1/responses', 'openai.responses']),
    [
      'gemini-3-pro',
      '/gemini/v1beta/models/gemini-3-pro:generateContent',
      'google.generative-ai',
    ],
    ...[
      'gemini-4-hydrogen',
      'google/gemini-4-hydrogen',
      'gpt-3.5-turbo',
      'openai/gpt-3.5-turbo',
      'gpt-oss-120b',
      'gpt-oss-20b',
      'gpt-audio-mini',
      'gpt-audio-1.5',
      'databricks-gpt-audio-mini',
      'gemma-3-12b',
      'qwen3',
      'llama-4',
      'deepseek-v3',
      'custom',
    ].map((id) => [id, '/v1/chat/completions', 'openai.chat']),
    ...['google/gemini-2.5-pro', 'databricks-google/gemini-2.5-pro'].map(
      (id) => [
        id,
        `/gemini/v1beta/${id}:generateContent`,
        'google.generative-ai',
      ],
    ),
  ])(
    'sends %s to its native dialect with bearer authentication',
    async (id, path, sdk) => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'environment-anthropic');
      vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'environment-google');
      const requests: { url: string; init: RequestInit }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url, init) => {
          requests.push({ url: String(url), init });
          return new Response('{}', { status: 400 });
        }),
      );
      if (!id) throw new Error('Missing test model ID');
      const model = provider.createLanguageModel(instance, id);
      expect(model.provider).toBe(sdk);
      expect(model.modelId).toBe(id);
      await expect(
        model.doGenerate({
          prompt: [
            { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          ],
        }),
      ).rejects.toThrow();
      expect(requests).toHaveLength(1);
      const request = requests[0];
      if (!request) throw new Error('Missing generation request');
      expect(request.url).toBe(`https://br-test.neon.tech${path}`);
      const headers = new Headers(request.init.headers);
      expect(headers.get('authorization')).toBe('Bearer nt_live_synthetic');
      expect(headers.get('x-custom')).toBe('value');
      expect(headers.get('x-api-key')).toBeNull();
      expect(headers.get('x-goog-api-key')).toBeNull();
      if (sdk !== 'google.generative-ai')
        expect(JSON.parse(String(request.init.body)).model).toBe(id);
    },
  );

  it('posts evaluation to typesafe/v1/systemone with the upstream ID intact', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        requests.push({ url: String(url), init });
        return new Response('{}', { status: 400 });
      }),
    );
    await expect(
      evaluate({
        model: provider.createEvaluationModel(
          instance,
          'typesafeai-jev-1-14-0',
        ),
        state: 'test',
        questions: { flag: { type: 'boolean', instructions: 'Flag?' } },
        maxRetries: 0,
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      'https://br-test.neon.tech/typesafe/v1/systemone',
    );
    expect(new Headers(requests[0]?.init.headers).get('authorization')).toBe(
      'Bearer nt_live_synthetic',
    );
    expect(JSON.parse(String(requests[0]?.init.body)).model).toBe(
      'typesafeai-jev-1-14-0',
    );
  });

  it.each([
    'typesafeai-jev-1-14-0',
    'openjev-qwen35-4b',
    'databricks-typesafeai-jev-custom',
    'databricks-openjev-custom',
    'typesafe/typesafeai-jev-1-14-0',
    'databricks-typesafe/openjev-qwen35-4b',
  ])('rejects evaluation-only %s as language', (id) => {
    expect(() => provider.createLanguageModel(instance, id)).toThrow(
      'Evaluation-only model cannot generate language',
    );
    expect(provider.resolveModelMetadata(id)?.kind).toBe('evaluation');
  });

  it('rejects a known custom evaluator without discovery context', () => {
    expect(() =>
      provider.createLanguageModel(
        {
          ...instance,
          knownModels: { 'custom-evaluator': { kind: 'evaluation' } },
        },
        'custom-evaluator',
      ),
    ).toThrow('Evaluation-only model cannot generate language');
  });

  it('resolves evaluation and prefixed native metadata', () => {
    expect(
      provider.resolveModelMetadata('typesafeai-jev-1-14-0')?.displayName,
    ).toBe('Jev 1.14');
    expect(
      provider.resolveModelMetadata('openjev-qwen35-4b')?.displayName,
    ).toBe('OpenJev (Qwen 3.5 4B)');
    for (const id of [
      'gpt-4o',
      'claude-sonnet-4-6',
      'gemini-2.5-pro',
      'qwen3-32b',
    ])
      expect(provider.resolveModelMetadata(`databricks-${id}`)).toEqual(
        provider.resolveModelMetadata(id),
      );
  });

  it.each([
    ['anthropic', 'claude-sonnet-4-5'],
    ['openai', 'gpt-5.4'],
    ['google', 'gemini-2.5-pro'],
    ['google', 'gemini-4-hydrogen'],
    ['openai', 'gpt-3.5-turbo'],
    ['typesafe', 'typesafeai-jev-1-14-0'],
    ['typesafe', 'openjev-qwen35-4b'],
  ])('resolves %s/%s metadata without the vendor prefix', (vendor, id) => {
    const expected = provider.resolveModelMetadata(id);
    expect(expected).toBeDefined();
    expect(provider.resolveModelMetadata(`${vendor}/${id}`)).toEqual(expected);
    expect(provider.resolveModelMetadata(`databricks-${vendor}/${id}`)).toEqual(
      expected,
    );
  });

  it('discovers enabled language and evaluation models, metadata and modalities', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        expect(new Headers(init.headers).get('authorization')).toBe(
          'Bearer nt_live_synthetic',
        );
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'gpt-4o',
              name: 'Custom GPT',
              context_length: 12345,
              created: 1700000000,
              top_provider: { max_completion_tokens: 1024 },
              architecture: {
                input_modalities: ['text', 'image', 'audio'],
                output_modalities: ['text'],
              },
            },
            { id: 'custom-evaluator', dialects: ['systemone'] },
            { id: 'typesafeai-jev-1-14-0' },
            { id: 'disabled', enabled: false },
            { id: 'text-embedding-3-small' },
            { id: 'reranker' },
            {
              id: 'image-only',
              architecture: { output_modalities: ['image'] },
            },
            { id: 'moderator', type: 'moderation' },
          ],
        });
      }),
    );
    const result = await provider.discoverModels(instance, signal());
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Discovery failed');
    expect(result.value).toHaveLength(3);
    expect(result.value[0]).toMatchObject({
      modelId: 'gpt-4o',
      displayName: 'Custom GPT',
      contextSize: 12345,
      maxOutputTokens: 1024,
      createdAt: '2023-11-14T22:13:20.000Z',
      capabilities: { input: { image: {}, audio: {} } },
    });
    expect(result.value[1]?.kind).toBe('evaluation');
    const context: ProviderContext = {
      credential: async () => undefined,
      invalidate: async () => undefined,
      discoveredModel: (id) =>
        result.value.find((model) => model.modelId === id),
    };
    expect(() =>
      provider.createLanguageModel(instance, 'custom-evaluator', context),
    ).toThrow('Evaluation-only model cannot generate language');
    expect(result.value[2]?.displayName).toBe('Jev 1.14');
  });

  it('checks connectivity without inference and surfaces disabled credits', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ data: [{ id: 'gpt-4o' }] }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(await provider.testConnection(instance, signal())).toMatchObject({
      ok: true,
      value: { target: 'https://br-test.neon.tech' },
    });
    fetch.mockImplementation(async () =>
      Response.json({
        data: [
          {
            id: 'gpt-4o',
            enabled: false,
            unavailable_reason: 'paid_plan_required: enable prepaid credits',
          },
        ],
      }),
    );
    expect(await provider.discoverModels(instance, signal())).toMatchObject({
      ok: false,
      code: 'discovery_failed',
      message: expect.stringContaining('paid_plan_required'),
    });
    expect(await provider.testConnection(instance, signal())).toMatchObject({
      ok: false,
      code: 'connectivity_failed',
      message: expect.stringContaining('prepaid credits'),
    });
  });

  it.each([null, {}, { data: 'invalid' }])(
    'rejects malformed discovery %j',
    async (body) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body)),
      );
      expect(await provider.discoverModels(instance, signal())).toMatchObject({
        ok: false,
        code: 'discovery_failed',
      });
    },
  );

  it('sanitizes network failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('nt_live_synthetic private');
      }),
    );
    expect(await provider.testConnection(instance, signal())).toMatchObject({
      ok: false,
      code: 'connectivity_failed',
      message: 'Provider request failed',
    });
  });
});
