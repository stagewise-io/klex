import { describe, expect, it } from 'vitest';

import type { ModelKind, ProviderType } from '@/config';

import { resolveOpenModelMetadata } from '../open-model-catalog';
import { builtInProviderDefinitions } from './providers';

const CASES: ReadonlyArray<{
  type: ProviderType;
  modelId: string;
  kind: ModelKind | undefined;
}> = [
  { type: 'openai', modelId: 'gpt-4o', kind: 'language' },
  { type: 'langdock', modelId: 'gpt-4o', kind: 'language' },
  { type: 'neon-ai-gateway', modelId: 'gpt-4o', kind: 'language' },
  { type: 'klex-cloud', modelId: 'openai/gpt-oss-120b', kind: 'language' },
  { type: 'typesafe-ai', modelId: 'jev-latest', kind: 'evaluation' },
  { type: 'vercel-ai-gateway', modelId: 'typesafe-ai/jev', kind: 'evaluation' },
  { type: 'anthropic', modelId: 'claude-sonnet-5', kind: 'language' },
  { type: 'google-gemini', modelId: 'gemini-2.5-pro', kind: 'language' },
  { type: 'google-vertex', modelId: 'gemini-2.5-pro', kind: 'language' },
  { type: 'amazon-bedrock', modelId: 'anthropic.claude-v4', kind: 'language' },
  { type: 'azure-openai', modelId: 'production', kind: undefined },
  { type: 'openrouter', modelId: 'openai/gpt-oss-120b', kind: 'language' },
  { type: 'moonshot', modelId: 'kimi-k3', kind: 'language' },
  { type: 'alibaba-qwen', modelId: 'qwen2.5-vl-72b', kind: 'language' },
  { type: 'deepseek', modelId: 'deepseek-v4-flash', kind: 'language' },
  { type: 'zai', modelId: 'glm-4.5', kind: 'language' },
  { type: 'minimax', modelId: 'MiniMax-M3', kind: 'language' },
  { type: 'xiaomi-mimo', modelId: 'mimo-v2', kind: 'language' },
  { type: 'mistral', modelId: 'mistral-medium-3-5', kind: 'language' },
  { type: 'xai', modelId: 'grok-2-vision', kind: 'language' },
  { type: 'glm-coding-plan', modelId: 'glm-4.5', kind: 'language' },
  { type: 'minimax-coding-plan', modelId: 'MiniMax-M2', kind: 'language' },
  { type: 'opencode-go', modelId: 'routed-model', kind: undefined },
  { type: 'opencode-zen', modelId: 'routed-model', kind: undefined },
  {
    type: 'chatgpt-codex-subscription',
    modelId: 'gpt-5.6-luna',
    kind: 'language',
  },
  {
    type: 'chat-completions',
    modelId: 'google/gemma-4-e2b',
    kind: 'language',
  },
  { type: 'responses', modelId: 'opaque-deployment', kind: undefined },
  {
    type: 'anthropic-messages',
    modelId: 'claude-haiku-4-5-20251001',
    kind: 'language',
  },
  { type: 'google-generative', modelId: 'gemini-2.5-flash', kind: 'language' },
  { type: 'ollama', modelId: 'gpt-oss-20b:latest', kind: 'language' },
];

describe('built-in provider model catalogs', () => {
  it.each(['google-gemini', 'google-vertex'] as const)(
    '%s shares Gemini multimodal metadata and deprecation labels',
    (type) => {
      const definition = builtInProviderDefinitions.find(
        (item) => item.type === type,
      );
      for (const [modelId, displayName] of [
        ['gemini-4-carbon', 'Gemini 4 Carbon'],
        ['gemini-4-neon', 'Gemini 4 Neon'],
        ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
      ] as const) {
        expect(definition?.resolveModelMetadata?.(modelId)).toMatchObject({
          kind: 'language',
          displayName,
          contextSize: 1_048_576,
          capabilities: {
            input: {
              image: {
                mediaTypes: expect.arrayContaining(['image/png', 'image/jpeg']),
                maxBytes: 20_000_000,
              },
              audio: {
                mediaTypes: expect.arrayContaining(['audio/wav', 'audio/mpeg']),
                maxLengthSeconds: 34_200,
              },
            },
          },
          provenance: [expect.objectContaining({ source: 'provider-exact' })],
        });
      }
      for (const modelId of [
        'gemini-4-argon',
        'gemini-3.7-flash',
        'gemini-3.5-flash',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
      ]) {
        expect(
          definition?.resolveModelMetadata?.(modelId)?.displayName,
        ).toContain('(deprecated)');
      }
      expect(
        definition?.resolveModelMetadata?.('gemini-2.5-flash-lite')
          ?.displayName,
      ).toBe('Gemini 2.5 Flash-Lite');
    },
  );
  it.each([
    ['mistral', 'deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash 1017'],
    ['mistral', 'zai-glm-5-3-flash', 'Z.ai GLM 5.3 Flash'],
    ['mistral', 'mistral-large-4', 'Mistral Large 4'],
    ['mistral', 'mistral-large-4-0', 'Mistral Large 4'],
    ['deepseek', 'deepseek-flash', 'DeepSeek V4.1 Flash'],
    ['deepseek', 'deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash 1017'],
    ['deepseek', 'deepseek-v4-flash', 'DeepSeek-V4-Flash'],
  ] as const)(
    'declares exact vision metadata for %s / %s',
    (type, modelId, displayName) => {
      const definition = builtInProviderDefinitions.find(
        (item) => item.type === type,
      );
      expect(definition?.resolveModelMetadata?.(modelId)).toMatchObject({
        kind: 'language',
        displayName,
        contextSize: 1_000_000,
        capabilities: { input: { image: expect.any(Object) } },
        provenance: expect.arrayContaining([
          expect.objectContaining({ source: 'provider-exact' }),
        ]),
      });
    },
  );

  it.each([
    ['anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', 1_000_000],
    ['anthropic', 'claude-fable-5-2', 'Claude Fable 5.2', 1_000_000],
    ['anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 1_000_000],
    ['anthropic', 'claude-haiku-5-5', 'Claude Haiku 5.5', 1_000_000],
    ['anthropic-messages', 'claude-opus-5-5', 'Claude Opus 5.5', 1_000_000],
    ['google-gemini', 'gemini-4-carbon', 'Gemini 4 Carbon', 1_048_576],
    ['google-gemini', 'gemini-4-neon', 'Gemini 4 Neon', 1_048_576],
    ['google-gemini', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', 1_048_576],
    [
      'google-gemini',
      'gemini-4-argon',
      'Gemini 4 Argon (deprecated)',
      1_048_576,
    ],
    ['google-vertex', 'gemini-4-neon', 'Gemini 4 Neon', 1_048_576],
    [
      'google-generative',
      'models/gemini-4-hydrogen',
      'Gemini 4 Hydrogen',
      1_048_576,
    ],
  ] as const)(
    'declares exact tool and reasoning metadata for %s / %s',
    (type, modelId, displayName, contextSize) => {
      const definition = builtInProviderDefinitions.find(
        (item) => item.type === type,
      );
      expect(definition?.resolveModelMetadata?.(modelId)).toMatchObject({
        kind: 'language',
        displayName,
        contextSize,
        capabilities: {
          input: { image: expect.any(Object) },
          tools: true,
          reasoning: true,
        },
        provenance: [
          expect.objectContaining({
            source: 'provider-exact',
            reviewedAt: '2026-12-06',
          }),
        ],
      });
    },
  );

  it('keeps earlier Claude and Gemini entries unchanged beside successors', () => {
    const anthropic = builtInProviderDefinitions.find(
      ({ type }) => type === 'anthropic',
    );
    const opus5 = anthropic?.resolveModelMetadata?.('claude-opus-5');
    expect(opus5).toMatchObject({
      displayName: 'Claude Opus 5',
      contextSize: 1_000_000,
    });
    expect(opus5?.capabilities?.tools).toBeUndefined();
    expect(
      anthropic?.resolveModelMetadata?.('claude-haiku-4-5-20251001'),
    ).toMatchObject({ displayName: 'Claude Haiku 4.5', contextSize: 200_000 });

    const gemini = builtInProviderDefinitions.find(
      ({ type }) => type === 'google-gemini',
    );
    expect(gemini?.resolveModelMetadata?.('gemini-3.8-flash')).toMatchObject({
      displayName: 'Gemini 3.8 Flash',
      contextSize: 1_048_576,
    });
  });

  it.each([
    'deepseek-flash-latest',
    'deepseek-v4-1-flash-1017',
    'deepseek-v4.1-flash-1017',
  ])('resolves DeepSeek Flash family variant %s', (modelId) => {
    const definition = builtInProviderDefinitions.find(
      ({ type }) => type === 'deepseek',
    );
    expect(definition?.resolveModelMetadata?.(modelId)).toMatchObject({
      kind: 'language',
      contextSize: 1_000_000,
      capabilities: { input: { image: expect.any(Object) } },
    });
  });

  it.each([
    'deepseek-flash',
    'deepseek-v4-1-flash',
    'deepseek-v4.1-flash',
    'deepseek-v4-1-flash-1017',
    'deepseek-v4.1-flash-1017',
    'deepseek-ai/deepseek-v4.1-flash-1017:free',
    'glm-5.3-flash',
    'glm-5-3-flash',
    'zai-glm-5-3-flash',
    'zai-glm-5.3-flash',
  ])('shares vision metadata for %s, including through Mistral', (modelId) => {
    const expected = {
      kind: 'language',
      contextSize: 1_000_000,
      capabilities: { input: { image: expect.any(Object) } },
      provenance: expect.arrayContaining([
        expect.objectContaining({ source: 'shared-catalog' }),
      ]),
    };
    expect(resolveOpenModelMetadata(modelId)).toMatchObject(expected);
    const mistral = builtInProviderDefinitions.find(
      ({ type }) => type === 'mistral',
    );
    expect(mistral?.resolveModelMetadata?.(modelId)).toMatchObject(expected);
  });

  it.each(['glm-5.3', 'glm-5-3', 'zai-glm-5-3', 'zai-glm-5.3'])(
    'keeps GLM 5.3 base model %s text-only',
    (modelId) => {
      const mistral = builtInProviderDefinitions.find(
        ({ type }) => type === 'mistral',
      );
      for (const metadata of [
        resolveOpenModelMetadata(modelId),
        mistral?.resolveModelMetadata?.(modelId),
      ]) {
        expect(metadata).toMatchObject({
          kind: 'language',
          contextSize: 1_000_000,
        });
        expect(metadata?.capabilities?.input?.image).toBeUndefined();
      }
    },
  );

  it('does not extend Flash vision metadata to unreviewed shared models', () => {
    for (const modelId of [
      'deepseek-v4-pro',
      'deepseek-v4.1-pro',
      'glm-5.3-unreviewed',
    ]) {
      expect(resolveOpenModelMetadata(modelId)).toBeUndefined();
    }
  });

  it.each(['gpt-audio-1.5', 'gpt-audio-future'])(
    'declares supported Audio Listening media types for %s',
    (modelId) => {
      const openai = builtInProviderDefinitions.find(
        ({ type }) => type === 'openai',
      );
      const metadata = openai?.resolveModelMetadata?.(modelId);
      expect(metadata?.kind).toBe('language');
      expect(metadata?.capabilities?.input?.audio?.mediaTypes).toEqual([
        'audio/mpeg',
        'audio/wav',
      ]);
    },
  );

  it.each(CASES)(
    '$type resolves $modelId conservatively',
    ({ type, modelId, kind }) => {
      const definition = builtInProviderDefinitions.find(
        (item) => item.type === type,
      );
      expect(definition).toBeDefined();
      expect(definition?.resolveModelMetadata?.(modelId)?.kind).toBe(kind);
    },
  );

  it('covers every built-in provider definition exactly once', () => {
    expect(new Set(CASES.map(({ type }) => type))).toEqual(
      new Set(builtInProviderDefinitions.map(({ type }) => type)),
    );
  });

  it.each([
    ['openai', 'gpt-6.1', { image: {} }],
    ['anthropic', 'claude-sonnet-6-20270101', { image: expect.any(Object) }],
    [
      'google-gemini',
      'gemini-4.1-pro',
      { image: expect.any(Object), audio: expect.any(Object) },
    ],
    ['moonshot', 'kimi-k4', { image: expect.any(Object) }],
    ['alibaba-qwen', 'qwen4-vl-70b', { image: {} }],
    ['zai', 'glm-6v-flash', { image: {} }],
    ['minimax', 'MiniMax-M4', { image: {} }],
    ['xiaomi-mimo', 'mimo-v3-vl', { image: {} }],
    ['mistral', 'mistral-large-5', { image: expect.any(Object) }],
    ['xai', 'grok-5-fast', { image: {} }],
  ] as const)(
    '%s applies provider-owned future-family capabilities to %s',
    (type, modelId, input) => {
      const definition = builtInProviderDefinitions.find(
        (item) => item.type === type,
      );
      expect(definition?.resolveModelMetadata?.(modelId)).toMatchObject({
        kind: 'language',
        capabilities: { input },
        provenance: [expect.objectContaining({ source: 'provider-family' })],
      });
    },
  );

  it('keeps gateway matching conservative while accepting safe ID variants', () => {
    const openrouter = builtInProviderDefinitions.find(
      ({ type }) => type === 'openrouter',
    );
    expect(
      openrouter?.resolveModelMetadata?.('google/gemma-3-4b-it:free'),
    ).toMatchObject({
      kind: 'language',
      contextSize: 131_072,
      capabilities: { input: { image: {} } },
    });
    expect(
      openrouter?.resolveModelMetadata?.('openai/gpt-oss-120b:free'),
    ).toMatchObject({ kind: 'language', contextSize: 131_072 });
    expect(
      openrouter?.resolveModelMetadata?.('vendor/not-gemma-3-4b'),
    ).toBeUndefined();
    expect(
      openrouter?.resolveModelMetadata?.('google/gemma-3-4b-unreviewed'),
    ).toBeUndefined();
  });

  it('does not infer capabilities for opaque deployments and routers', () => {
    for (const type of [
      'azure-openai',
      'chat-completions',
      'responses',
      'opencode-go',
      'opencode-zen',
    ] as const) {
      const definition = builtInProviderDefinitions.find(
        (item) => item.type === type,
      );
      expect(
        definition?.resolveModelMetadata?.('production-gpt-vision'),
      ).toBeUndefined();
    }
  });

  it('shares researched OpenAI metadata with the Codex subscription', () => {
    const codex = builtInProviderDefinitions.find(
      ({ type }) => type === 'chatgpt-codex-subscription',
    );
    expect(codex?.resolveModelMetadata?.('gpt-5.6-luna')).toMatchObject({
      kind: 'language',
      displayName: 'GPT-5.6 Luna',
      contextSize: 1_050_000,
      capabilities: { input: { image: expect.any(Object) } },
      provenance: [expect.objectContaining({ source: 'provider-exact' })],
    });
  });

  it('preserves researched context and attachment limits', () => {
    const openai = builtInProviderDefinitions.find(
      ({ type }) => type === 'openai',
    );
    expect(openai?.resolveModelMetadata?.('gpt-realtime-2.1')).toMatchObject({
      kind: 'speech-to-speech',
      contextSize: 128_000,
      capabilities: { input: { image: {}, audio: {} }, voice: { sts: true } },
    });
    expect(openai?.resolveModelMetadata?.('gpt-live-1.2')).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'GPT-Live-1.2',
      contextSize: 128_000,
      capabilities: { input: { image: {}, audio: {} }, voice: { sts: true } },
    });
    expect(openai?.resolveModelMetadata?.('gpt-live-1.1')).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'GPT-Live-1.1',
      contextSize: 128_000,
      capabilities: { input: { audio: {} }, voice: { sts: true } },
    });
    expect(openai?.resolveModelMetadata?.('gpt-live-1')).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'GPT-Live-1',
      contextSize: 128_000,
      capabilities: { input: { audio: {} }, voice: { sts: true } },
    });
    const unknownLive = openai?.resolveModelMetadata?.('gpt-live-future');
    expect(unknownLive).toMatchObject({
      kind: 'language',
      capabilities: { input: { image: {} } },
    });
    expect(unknownLive?.capabilities?.voice?.sts).toBeUndefined();
    expect(openai?.resolveModelMetadata?.('gpt-transcribe')).toMatchObject({
      capabilities: {
        input: { audio: { maxBytes: 25_000_000 } },
        voice: { stt: true },
      },
    });

    const gemini = builtInProviderDefinitions.find(
      ({ type }) => type === 'google-gemini',
    );
    expect(gemini?.resolveModelMetadata?.('gemini-3.8-live')).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'Gemini 3.8 Live',
      contextSize: 131_072,
      capabilities: {
        input: { image: expect.any(Object), audio: expect.any(Object) },
        voice: { sts: true },
      },
    });

    expect(gemini?.resolveModelMetadata?.('gemini-live-1')).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'Gemini Live 1',
      contextSize: 131_072,
      capabilities: {
        input: { image: expect.any(Object), audio: expect.any(Object) },
        voice: { sts: true },
        tools: true,
      },
      provenance: [
        expect.objectContaining({
          source: 'provider-exact',
          documentationUrl:
            'https://ai.google.dev/gemini-api/docs/models/gemini-live-1',
        }),
      ],
    });
    expect(
      gemini?.resolveModelMetadata?.('models/gemini-live-1'),
    ).toMatchObject({ displayName: 'Gemini Live 1' });

    const duplex = gemini?.resolveModelMetadata?.('gemini-live-duplex-1');
    expect(duplex).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'Gemini Live Duplex 1',
      capabilities: {
        input: { image: expect.any(Object), audio: expect.any(Object) },
        voice: { sts: true },
        tools: true,
      },
      provenance: [
        expect.objectContaining({
          source: 'provider-exact',
          documentationUrl:
            'https://ai.google.dev/gemini-api/docs/models/gemini-live-duplex-1',
        }),
      ],
    });
    expect(duplex).not.toHaveProperty('contextSize');

    expect(gemini?.resolveModelMetadata?.('gemini-4-live')).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'Gemini 4 Live',
      contextSize: 131_072,
      capabilities: {
        input: { image: expect.any(Object), audio: expect.any(Object) },
        voice: { sts: true },
        tools: true,
      },
    });
    const translate = gemini?.resolveModelMetadata?.('gemini-4-live-translate');
    expect(translate).toMatchObject({
      kind: 'speech-to-speech',
      displayName: 'Gemini 4 Live Translate',
      contextSize: 16_384,
      capabilities: { input: { audio: {} }, voice: { sts: true } },
    });
    expect(translate?.capabilities?.input?.image).toBeUndefined();

    const deepseek = builtInProviderDefinitions.find(
      ({ type }) => type === 'deepseek',
    );
    expect(deepseek?.resolveModelMetadata?.('deepseek-v4-flash')).toMatchObject(
      {
        kind: 'language',
        displayName: 'DeepSeek-V4-Flash',
        contextSize: 1_000_000,
        provenance: [expect.objectContaining({ source: 'provider-exact' })],
      },
    );

    const anthropic = builtInProviderDefinitions.find(
      ({ type }) => type === 'anthropic',
    );
    expect(anthropic?.resolveModelMetadata?.('claude-sonnet-5')).toMatchObject({
      contextSize: 1_000_000,
      capabilities: {
        input: {
          image: { maxBytes: 10_000_000, maxWidth: 8_000, maxHeight: 8_000 },
        },
      },
    });
  });
});
