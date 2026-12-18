import { afterEach, describe, expect, it, vi } from 'vitest';

import { getProviderSettingsJsonSchema, parseProviderSettings } from '@/config';

import type {
  ProviderContext,
  ProviderDefinition,
  ProviderInstance,
} from '../provider-registry';
import { resolveGoogleModelMetadata } from './google-gemini';
import {
  klexCloudProtocol,
  klexCloudProviderDefinition as provider,
} from './klex-cloud';

const instance: ProviderInstance = {
  id: 'stagewise-managed-cloud',
  type: 'klex-cloud',
  settings: {
    baseUrl: 'https://gateway.example/v1',
    apiKey: 'sk_sw_synthetic',
  },
};
const withProtocols = (protocols: Record<string, unknown>) => ({
  ...instance,
  settings: { ...instance.settings, protocols },
});
const signal = () => new AbortController().signal;
const prompt = [
  { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] },
];

function captureRequests() {
  const requests: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response('{}', { status: 400 });
    }),
  );
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Klex Cloud settings', () => {
  it('accepts gateway settings, the protocol map and realtime fields', () => {
    const settings = {
      baseUrl: 'https://gateway.example/v1',
      apiKey: '${env:KLEX_CLOUD_TOKEN}',
      protocols: {
        'openai/gpt-6-luna': 'responses',
        'openai/gpt-audio-mini': 'chat-completions',
        'anthropic/claude-sonnet-5': 'anthropic-messages',
        'openai/gpt-live-1': 'openai-live',
      },
      realtimeBaseUrl: 'wss://gateway.example/v1',
    };
    expect(parseProviderSettings('klex-cloud', settings)).toEqual(settings);
    expect(
      parseProviderSettings('klex-cloud', {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'sk_sw_synthetic',
      }),
    ).toEqual({
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'sk_sw_synthetic',
    });
  });

  it('accepts native Gemini routing and a catalog type', () => {
    const settings = {
      baseUrl: 'https://gateway.example/byok/key-1/v1',
      apiKey: 'sk_sw_synthetic',
      protocols: { 'gemini-4-carbon': 'google-generative' },
      catalogType: 'google-gemini',
    };
    expect(parseProviderSettings('klex-cloud', settings)).toEqual(settings);
    expect(getProviderSettingsJsonSchema('klex-cloud')).toMatchObject({
      properties: {
        catalogType: { type: 'string', readOnly: true },
        protocols: {
          additionalProperties: {
            enum: expect.arrayContaining(['google-generative']),
          },
        },
      },
    });
  });

  it.each([
    ['missing base URL', { apiKey: 'key' }],
    ['missing API key', { baseUrl: 'https://gateway.example/v1' }],
    ['environment base URL', { baseUrl: '${env:GATEWAY_URL}', apiKey: 'key' }],
    [
      'environment realtime URL',
      {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'key',
        realtimeBaseUrl: '${env:REALTIME_URL}',
      },
    ],
    [
      'non-HTTP realtime URL',
      {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'key',
        realtimeBaseUrl: 'ftp://gateway.example/v1',
      },
    ],
    [
      'unknown protocol',
      {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'key',
        protocols: { model: 'google' },
      },
    ],
    [
      'empty catalog type',
      {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'key',
        catalogType: '',
      },
    ],
    [
      'empty model ID',
      {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'key',
        protocols: { '': 'responses' },
      },
    ],
    [
      'custom headers',
      {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'key',
        headers: { 'X-Upstream': 'other' },
      },
    ],
  ])('rejects %s', (_name, settings) => {
    expect(() => parseProviderSettings('klex-cloud', settings)).toThrow();
  });

  it('marks the token secret and the realtime URL read-only', () => {
    expect(getProviderSettingsJsonSchema('klex-cloud')).toMatchObject({
      required: ['baseUrl', 'apiKey'],
      properties: {
        apiKey: { writeOnly: true, format: 'password' },
        realtimeBaseUrl: { readOnly: true },
      },
    });
  });
});

describe('Klex Cloud routing', () => {
  it.each([
    ['openai/gpt-6-luna', 'klex-cloud.responses'],
    ['gpt-6-luna', 'klex-cloud.responses'],
    ['google/gemini-3-pro', 'klex-cloud.responses'],
    ['openai/gpt-audiobook', 'klex-cloud.responses'],
    ['openai/claude-compatible', 'klex-cloud.responses'],
    ['openai/gpt-audio-mini', 'klex-cloud.chat'],
    ['openai/gpt-audio', 'klex-cloud.responses'],
    ['gpt-audio-mini', 'klex-cloud.chat'],
    ['GPT-AUDIO-2', 'klex-cloud.chat'],
    ['anthropic/claude-sonnet-5', 'klex-cloud.messages'],
    ['Anthropic/custom', 'klex-cloud.messages'],
    ['claude-opus-5', 'klex-cloud.messages'],
  ])('routes %s by name to %s', (modelId, sdk) => {
    const model = provider.createLanguageModel(instance, modelId);
    expect(model.provider).toBe(sdk);
    expect(model.modelId).toBe(modelId);
  });

  it('prefers the protocols setting over name rules', () => {
    const configured = withProtocols({
      'anthropic/claude-sonnet-5': 'responses',
      'openai/gpt-audio-mini': 'responses',
      'vendor/voice-model': 'chat-completions',
      'vendor/messages-model': 'anthropic-messages',
    });
    expect(
      provider.createLanguageModel(configured, 'anthropic/claude-sonnet-5')
        .provider,
    ).toBe('klex-cloud.responses');
    expect(
      provider.createLanguageModel(configured, 'openai/gpt-audio-mini')
        .provider,
    ).toBe('klex-cloud.responses');
    expect(
      provider.createLanguageModel(configured, 'vendor/voice-model').provider,
    ).toBe('klex-cloud.chat');
    expect(
      provider.createLanguageModel(configured, 'vendor/messages-model')
        .provider,
    ).toBe('klex-cloud.messages');
  });

  it('matches protocol entries exactly and ignores invalid values', () => {
    const configured = withProtocols({
      'openai/GPT-6-luna': 'chat-completions',
      'claude-opus-5': 'google',
    });
    expect(klexCloudProtocol(configured, 'openai/gpt-6-luna')).toBe(
      'responses',
    );
    expect(klexCloudProtocol(configured, 'claude-opus-5')).toBe(
      'anthropic-messages',
    );
  });

  it('never routes from discovery', () => {
    const context: ProviderContext = {
      credential: async () => undefined,
      invalidate: async () => undefined,
      discoveredModel: (modelId) => ({ modelId, kind: 'language' }),
    };
    expect(
      (provider as ProviderDefinition).createLanguageModel?.(
        instance,
        'vendor/discovered',
        context,
      ).provider,
    ).toBe('klex-cloud.responses');
  });

  it.each([
    'gpt-live-1.2',
    'openai/gpt-live-1.2',
    'gpt-live-1.1',
    'openai/gpt-live-1.1',
    'gpt-live-1',
    'openai/gpt-live-1',
    'gpt-live-1-2026-11-01',
    'GPT-LIVE-2',
  ])('routes %s by name to openai-live', (modelId) => {
    expect(klexCloudProtocol(instance, modelId)).toBe('openai-live');
  });

  it('lets the protocols setting move models on or off openai-live', () => {
    const configured = withProtocols({
      'gpt-live-1': 'responses',
      'vendor/voice': 'openai-live',
    });
    expect(klexCloudProtocol(configured, 'gpt-live-1')).toBe('responses');
    expect(klexCloudProtocol(configured, 'vendor/voice')).toBe('openai-live');
  });

  it.each([
    'gemini-live-1',
    'google/gemini-live-1',
    'gemini-3.8-live',
    'google/gemini-3.1-flash-live-preview',
    'gemini-2.5-flash-native-audio-preview-12-2025',
  ])('routes %s by name to gemini-live as speech-to-speech', (modelId) => {
    expect(klexCloudProtocol(instance, modelId)).toBe('gemini-live');
    expect(provider.resolveModelMetadata?.(modelId)?.kind).toBe(
      'speech-to-speech',
    );
    expect(() => provider.createLanguageModel(instance, modelId)).toThrow(
      /'gemini-live' protocol, which serves realtime voice only/,
    );
  });

  it.each([
    'gemini-4-live-translate',
    'gemini-3.5-transcribe-live',
    'gemini-3-flash',
  ])('keeps %s off gemini-live', (modelId) => {
    expect(klexCloudProtocol(instance, modelId)).toBe('responses');
  });

  it('refuses language generation on the openai-live protocol', () => {
    for (const [settings, modelId] of [
      [instance, 'gpt-live-1'],
      [withProtocols({ 'vendor/voice': 'openai-live' }), 'vendor/voice'],
    ] as const)
      expect(() => provider.createLanguageModel(settings, modelId)).toThrow(
        /'openai-live' protocol, which serves realtime voice only/,
      );
  });
});

describe('Klex Cloud requests', () => {
  it.each([
    ['openai/gpt-6-luna', 'https://gateway.example/v1/responses'],
    ['openai/gpt-audio-mini', 'https://gateway.example/v1/chat/completions'],
    ['anthropic/claude-sonnet-5', 'https://gateway.example/v1/messages'],
  ])('sends %s to %s with only the gateway token', async (modelId, url) => {
    vi.stubEnv('OPENAI_API_KEY', 'environment-openai-key');
    vi.stubEnv('ANTHROPIC_API_KEY', 'environment-anthropic-key');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://environment.example/v1');
    const requests = captureRequests();
    const model = provider.createLanguageModel(instance, modelId);
    await expect(model.doGenerate({ prompt })).rejects.toThrow();
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error('Missing request');
    expect(request.url).toBe(url);
    const headers = new Headers(request.init.headers);
    expect(headers.get('authorization')).toBe('Bearer sk_sw_synthetic');
    expect(headers.get('x-api-key')).toBeNull();
    expect(headers.get('x-title')).toBe('Klex');
    expect(JSON.parse(String(request.init.body)).model).toBe(modelId);
  });

  it('reads provider options from the klex-cloud namespace on every protocol', async () => {
    const requests = captureRequests();
    const generate = (modelId: string, options: Record<string, unknown>) =>
      expect(
        provider.createLanguageModel(instance, modelId).doGenerate({
          prompt,
          providerOptions: { 'klex-cloud': options } as never,
        }),
      ).rejects.toThrow();
    await generate('openai/gpt-6-luna', { reasoningEffort: 'high' });
    await generate('openai/gpt-audio-mini', { reasoningEffort: 'low' });
    await generate('anthropic/claude-sonnet-5', {
      thinking: { type: 'enabled', budgetTokens: 2048 },
    });
    const [responses, chat, messages] = requests.map((request) =>
      JSON.parse(String(request.init.body)),
    );
    expect(responses.reasoning).toMatchObject({ effort: 'high' });
    expect(chat.reasoning_effort).toBe('low');
    expect(messages.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
  });

  it('sends native Gemini models to the Google API with the token as its key', async () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'environment-google-key');
    const requests = captureRequests();
    const model = provider.createLanguageModel(
      withProtocols({ 'gemini-4-carbon': 'google-generative' }),
      'gemini-4-carbon',
    );
    await expect(
      model.doGenerate({
        prompt,
        providerOptions: {
          google: { thinkingConfig: { thinkingLevel: 'low' } },
        },
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error('Missing request');
    expect(request.url).toBe(
      'https://gateway.example/v1/models/gemini-4-carbon:generateContent',
    );
    const headers = new Headers(request.init.headers);
    expect(headers.get('x-goog-api-key')).toBe('sk_sw_synthetic');
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-title')).toBe('Klex');
    expect(
      JSON.parse(String(request.init.body)).generationConfig.thinkingConfig,
    ).toEqual({ thinkingLevel: 'low' });
  });

  it('keeps Anthropic prompt caching', async () => {
    const requests = captureRequests();
    await expect(
      provider
        .createLanguageModel(instance, 'anthropic/claude-sonnet-5')
        .doGenerate({ prompt }),
    ).rejects.toThrow();
    expect(JSON.parse(String(requests[0]?.init.body)).cache_control).toEqual({
      type: 'ephemeral',
    });
  });

  it('forwards cache control set in the klex-cloud namespace', async () => {
    const requests = captureRequests();
    await expect(
      provider
        .createLanguageModel(instance, 'anthropic/claude-sonnet-5')
        .doGenerate({
          prompt,
          providerOptions: {
            'klex-cloud': { cacheControl: { type: 'ephemeral', ttl: '1h' } },
          },
        }),
    ).rejects.toThrow();
    expect(JSON.parse(String(requests[0]?.init.body)).cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    });
  });
});

describe('Klex Cloud discovery', () => {
  it('lists gateway models from IDs-only metadata', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        calls.push({ url: String(url), init });
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'openai/gpt-6-luna',
              object: 'model',
              created: 1764000000,
              owned_by: 'openai',
            },
            { id: 'anthropic/claude-sonnet-5', object: 'model' },
            { id: 'openai/text-embedding-3-small', object: 'model' },
            { id: 'openai/gpt-live-1.2', object: 'model' },
            { id: 'openai/gpt-live-1.1', object: 'model' },
            { id: 'openai/gpt-live-1', object: 'model' },
            { id: 'openai/gpt-live-1-2026-11-01', object: 'model' },
            { id: 'openai/gpt-live-2', object: 'model' },
            { id: 'gpt-live-1.2', object: 'model' },
            { id: 'gpt-live-1.1', object: 'model' },
            { id: 'gpt-live-1', object: 'model' },
            { id: 'gpt-live-transcribe', object: 'model' },
            { id: 'openai/gpt-transcribe', object: 'model' },
            { id: 'vendor/uncatalogued', object: 'model' },
            { id: 42 },
            { id: '' },
            'invalid',
          ],
        });
      }),
    );
    const result = await provider.discoverModels(instance, signal());
    expect(result).toEqual({
      ok: true,
      code: 'available',
      value: [
        {
          modelId: 'openai/gpt-6-luna',
          createdAt: new Date(1764000000 * 1000).toISOString(),
        },
        { modelId: 'anthropic/claude-sonnet-5' },
        { modelId: 'openai/gpt-live-1.2' },
        { modelId: 'openai/gpt-live-1.1' },
        { modelId: 'openai/gpt-live-1' },
        { modelId: 'openai/gpt-live-1-2026-11-01' },
        { modelId: 'gpt-live-1.2' },
        { modelId: 'gpt-live-1.1' },
        { modelId: 'gpt-live-1' },
        { modelId: 'vendor/uncatalogued' },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://gateway.example/v1/models');
    expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe(
      'Bearer sk_sw_synthetic',
    );
  });

  it.each([
    ['an HTTP error', () => new Response('{}', { status: 401 })],
    ['a body without data', () => Response.json({ models: [] })],
  ])('reports %s as unavailable', async (_name, response) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response()),
    );
    expect(await provider.discoverModels(instance, signal())).toMatchObject({
      ok: false,
      code: 'discovery_failed',
    });
    expect(await provider.testConnection(instance, signal())).toMatchObject({
      ok: false,
      code: 'connectivity_failed',
    });
  });

  it('tests connectivity by listing models without inference', async () => {
    const fetch = vi.fn(async () => Response.json({ data: [] }));
    vi.stubGlobal('fetch', fetch);
    expect(await provider.testConnection(instance, signal())).toMatchObject({
      ok: true,
      value: { target: 'https://gateway.example' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.at(0))).toBe(
      'https://gateway.example/v1/models',
    );
  });

  it.each([
    ['openai/gpt-6-luna', 'language'],
    ['gpt-6-luna', 'language'],
    ['openai/gpt-oss-120b', 'language'],
    ['anthropic/claude-sonnet-5', 'language'],
    ['claude-sonnet-5', 'language'],
    ['openai/gpt-live-1.2', 'speech-to-speech'],
    ['gpt-live-1.2-2027-03-01', 'speech-to-speech'],
    ['openai/gpt-live-1.1', 'speech-to-speech'],
    ['gpt-live-1.1-2027-01-15', 'speech-to-speech'],
    ['openai/gpt-live-1', 'speech-to-speech'],
    ['openai/gpt-live-1-2026-11-01', 'speech-to-speech'],
    ['vendor/unknown-model', undefined],
  ])('resolves catalog metadata for %s', (modelId, kind) => {
    expect(provider.resolveModelMetadata(modelId)?.kind).toBe(kind);
  });

  it.each([
    ['openai/gpt-6-luna', 'GPT-6 Luna'],
    ['openai/gpt-6.1-sol', 'GPT-6.1 Sol'],
    ['openai/gpt-6.2-sol', 'GPT-6.2 Sol'],
    ['openai/gpt-6.1-terra', 'GPT-6.1 Terra'],
    ['openai/gpt-6-astra', 'GPT-6 Astra'],
    ['openai/gpt-6.2-astra', 'GPT-6.2 Astra'],
    ['openai/gpt-6.3-astra', 'GPT-6.3 Astra'],
  ])('resolves exact catalog metadata for managed %s', (modelId, name) => {
    const metadata = {
      kind: 'language',
      displayName: name,
      contextSize: 1_050_000,
      capabilities: {
        input: {
          image: {
            mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
          },
        },
        tools: true,
        reasoning: true,
      },
      provenance: [expect.objectContaining({ source: 'provider-exact' })],
    };
    expect(provider.resolveModelMetadata(modelId)).toEqual(metadata);
    expect(provider.resolveAuthoritativeModelMetadata(modelId)).toEqual(
      metadata,
    );
  });

  it('resolves exact catalog metadata for managed openai/gpt-audio-mini', () => {
    expect(
      provider.resolveAuthoritativeModelMetadata('openai/gpt-audio-mini'),
    ).toEqual({
      kind: 'language',
      displayName: 'GPT-Audio Mini',
      contextSize: 128_000,
      capabilities: {
        input: { audio: { mediaTypes: ['audio/mpeg', 'audio/wav'] } },
        tools: true,
        reasoning: false,
      },
      provenance: [expect.objectContaining({ source: 'provider-exact' })],
    });
  });

  it.each([
    'openai/gpt-7-preview',
    'openai/gpt-audio-2',
    'claude-unreleased',
    'vendor/unknown-model',
  ])(
    'does not let family rules or unknown IDs outrank knownModels for %s',
    (modelId) => {
      expect(
        provider.resolveAuthoritativeModelMetadata(modelId),
      ).toBeUndefined();
    },
  );

  it('treats exact shared and Anthropic catalog entries as authoritative', () => {
    expect(
      provider.resolveAuthoritativeModelMetadata('openai/gpt-oss-120b')
        ?.contextSize,
    ).toBe(131_072);
    expect(
      provider.resolveAuthoritativeModelMetadata('anthropic/claude-sonnet-5')
        ?.displayName,
    ).toBe('Claude Sonnet 5');
  });

  it('declares audio input for gateway audio models', () => {
    expect(
      provider.resolveModelMetadata('openai/gpt-audio-mini')?.capabilities
        ?.input?.audio,
    ).toBeDefined();
    expect(
      provider.resolveModelMetadata('anthropic/claude-sonnet-5')?.contextSize,
    ).toBeGreaterThan(0);
  });
});

describe('Klex Cloud catalog types', () => {
  const gemini = {
    ...instance,
    settings: {
      ...instance.settings,
      protocols: { 'gemini-4-carbon': 'google-generative' },
      catalogType: 'google-gemini',
    },
  };

  it('describes models from the catalog the entry names', () => {
    const catalog = resolveGoogleModelMetadata('gemini-4-carbon');
    expect(catalog?.contextSize).toBeGreaterThan(0);
    expect(
      provider.resolveModelMetadata?.('gemini-4-carbon', gemini.settings),
    ).toEqual(catalog);
    expect(
      provider.resolveAuthoritativeModelMetadata?.(
        'gemini-4-carbon',
        gemini.settings,
      )?.contextSize,
    ).toBe(catalog?.contextSize);
  });

  it('ignores catalog types this release does not know', () => {
    expect(
      provider.resolveModelMetadata?.('gemini-4-carbon', {
        ...gemini.settings,
        catalogType: 'future-provider',
      }),
    ).toEqual(provider.resolveModelMetadata?.('gemini-4-carbon'));
    expect(
      provider.resolveEffortCapability?.(
        {
          ...gemini,
          settings: { ...gemini.settings, catalogType: 'constructor' },
        },
        'gemini-4-carbon',
      ),
    ).toBeUndefined();
  });

  it('takes reviewed effort controls where the adapter reads them', () => {
    expect(
      provider.resolveEffortCapability?.(gemini, 'gemini-4-carbon'),
    ).toMatchObject({
      kind: 'controlled',
      encoding: 'google-level',
      namespace: 'google',
    });
    expect(
      provider.resolveEffortCapability?.(
        {
          ...gemini,
          settings: { ...gemini.settings, catalogType: 'google-vertex' },
        },
        'gemini-4-carbon',
      ),
    ).toMatchObject({ kind: 'controlled', namespace: 'google' });
  });

  it('leaves effort unknown on protocols that read the klex-cloud namespace', () => {
    expect(
      provider.resolveEffortCapability?.(
        { ...gemini, settings: { ...gemini.settings, protocols: {} } },
        'gemini-4-carbon',
      ),
    ).toBeUndefined();
    expect(
      provider.resolveEffortCapability?.(instance, 'gemini-4-carbon'),
    ).toBeUndefined();
  });
});

describe('Klex Cloud voices', () => {
  const schema = {
    openapi: '3.1.0',
    components: {
      schemas: {
        VoiceIdsShared: { enum: ['alloy'] },
        LiveInitialSessionAudioOutputParam: {
          properties: { voice: { enum: ['marin', 'quartz'] } },
        },
      },
    },
  };

  it.each([
    'gpt-live-1.2',
    'openai/gpt-live-1.2',
    'gpt-live-1.1',
    'openai/gpt-live-1.1',
    'gpt-live-1',
    'openai/gpt-live-1',
    'gpt-live-1-2026-11-01',
  ])(
    'lists GPT-Live voices for %s from the public OpenAI schema',
    async (modelId) => {
      const fetch = vi.fn(async () => Response.json(schema));
      vi.stubGlobal('fetch', fetch);
      const result = await provider.listVoices(instance, modelId, signal());
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) throw new Error('voices unavailable');
      expect(result.value.voices.map(({ voiceId }) => voiceId)).toEqual([
        'marin',
        'quartz',
      ]);
      expect(String(fetch.mock.calls[0]?.at(0))).not.toContain('gateway');
    },
  );

  it('lists no voices for models off the openai-live protocol', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const [settings, modelId] of [
      [instance, 'openai/gpt-6-luna'],
      [instance, 'gpt-realtime'],
      [withProtocols({ 'gpt-live-1': 'responses' }), 'gpt-live-1'],
    ] as const)
      expect(
        await provider.listVoices(settings, modelId, signal()),
      ).toMatchObject({ ok: true, value: { voices: [] } });
    expect(fetch).not.toHaveBeenCalled();
  });
});
