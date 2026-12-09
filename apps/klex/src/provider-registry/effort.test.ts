import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { describe, expect, it } from 'vitest';

import {
  ollamaEffortCapability,
  openRouterEffortCapability,
  resolveEffort,
  reviewedEffortCapability,
} from './effort';

const identity = {
  providerId: 'primary',
  providerType: 'openai',
  modelId: 'o3',
};
const resolve = (intent: 'low' | 'medium' | 'high' | 'off' | 'exceptional') =>
  resolveEffort({
    identity,
    intent,
    capability: reviewedEffortCapability(identity),
  });

describe('effort resolution', () => {
  it.each(['low', 'medium', 'high'] as const)(
    'resolves verified %s without altering unrelated options',
    (intent) => {
      expect(resolve(intent)).toMatchObject({
        requested: intent,
        effective: intent,
        reasoning: intent,
        status: 'exact',
      });
    },
  );
  it('does not invent off or exceptional support', () => {
    expect(resolve('off')).toMatchObject({
      status: 'unsupported',
      reason: 'mandatory-thinking',
    });
    expect(resolve('exceptional')).toMatchObject({ status: 'unsupported' });
  });
  it('unknown deployments and new generations retain defaults', () => {
    for (const id of [
      { ...identity, modelId: 'o3-latest' },
      { ...identity, providerType: 'azure-openai' },
    ]) {
      expect(
        resolveEffort({
          identity: id,
          intent: 'low',
          capability: reviewedEffortCapability(id),
        }),
      ).toMatchObject({ status: 'unknown' });
    }
  });
  it('preserves fixed fields in any namespace without mutating the caller', () => {
    const options = { openai: { reasoningEffort: 'high', unrelated: true } };
    const result = resolveEffort({
      identity,
      intent: 'low',
      capability: reviewedEffortCapability(identity),
      providerOptions: options,
    });
    expect(result.status).toBe('fixed');
    expect(result.providerOptions).toEqual(options);
    expect(result.providerOptions).not.toBe(options);
  });
  it('validates discovered ranges and does not silently demote intent', () => {
    expect(
      openRouterEffortCapability({
        mandatory: false,
        supported_efforts: ['evil'],
      }),
    ).toBeUndefined();
    expect(
      openRouterEffortCapability({
        mandatory: true,
        supported_efforts: ['none', 'low'],
      }),
    ).toBeUndefined();
    expect(
      openRouterEffortCapability({
        mandatory: false,
        supported_efforts: ['high'],
        default_effort: 'low',
      }),
    ).toBeUndefined();
    const capability = openRouterEffortCapability({
      mandatory: true,
      supported_efforts: ['low', 'high'],
    });
    expect(capability).toBeDefined();
    if (!capability) throw new Error('fixture');
    expect(
      resolveEffort({ identity, intent: 'medium', capability }),
    ).toMatchObject({
      status: 'approximate',
      effective: 'high',
      providerOptions: { openrouter: { reasoning: { effort: 'high' } } },
    });
  });
  it('parses only bounded named Ollama controls with consistent defaults', () => {
    expect(
      ollamaEffortCapability({ values: [true, false], default: true }),
    ).toBeUndefined();
    expect(
      ollamaEffortCapability({ values: ['low', 'ultra'], default: 'low' }),
    ).toBeUndefined();
    expect(
      ollamaEffortCapability({ values: ['low'], default: 'high' }),
    ).toBeUndefined();
    const capability = ollamaEffortCapability({
      values: ['low', 'medium', 'high'],
      default: 'medium',
    });
    if (!capability) throw new Error('fixture');
    expect(
      resolveEffort({ identity, intent: 'low', capability }),
    ).toMatchObject({
      providerOptions: { ollama: { reasoningEffort: 'low' } },
      status: 'exact',
    });
  });

  it('requires budget headroom and explicit output bounds', () => {
    const capability = {
      kind: 'controlled',
      encoding: 'anthropic-budget',
      namespace: 'anthropic',
      mandatory: true,
      evidence: { source: 'operator', reference: 'test' },
      controls: [
        {
          kind: 'budget',
          minimum: 1024,
          maximum: 8192,
          outputHeadroom: 2048,
          budgets: { low: 1024, medium: 2048, high: 4096, exceptional: 8192 },
        },
      ],
    } as const;
    expect(resolveEffort({ identity, intent: 'high', capability }).status).toBe(
      'unsupported',
    );
    expect(
      resolveEffort({
        identity,
        intent: 'high',
        capability,
        maxOutputTokens: 6144,
      }),
    ).toMatchObject({
      effective: 4096,
      providerOptions: {
        anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } },
      },
    });
  });
});

const googleModels = [
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3-flash-preview',
  'gemini-2.5-flash-lite',
] as const;
const googleIntents = [
  'low',
  'medium',
  'high',
  'exceptional',
  'off',
  'provider-default',
] as const;

describe.each([
  ['google-gemini', 'google'],
  ['google-vertex', 'vertex'],
] as const)('%s reviewed effort', (providerType, namespace) => {
  const googleIdentity = (modelId: string) => ({
    ...identity,
    providerType,
    modelId,
  });
  it.each(
    googleModels.flatMap((modelId) =>
      googleIntents.map((intent) => ({ modelId, intent })),
    ),
  )('$modelId resolves $intent', ({ modelId, intent }) => {
    const id = googleIdentity(modelId);
    const capability = reviewedEffortCapability(id);
    const providerOptions = { [namespace]: { unrelated: true } };
    const result = resolveEffort({
      identity: id,
      intent,
      capability,
      providerOptions,
    });
    expect(result.reasoning).toBeUndefined();
    expect(providerOptions).toEqual({ [namespace]: { unrelated: true } });
    if (intent === 'provider-default') {
      expect(result).toMatchObject({
        status: 'provider-default',
        reason: 'configured-default',
        providerOptions,
      });
      expect(result.effective).toBeUndefined();
    } else if (
      intent === 'exceptional' ||
      (intent === 'off' && modelId !== 'gemini-2.5-flash-lite')
    ) {
      expect(result).toMatchObject({
        status: 'unsupported',
        reason:
          intent === 'off'
            ? 'mandatory-thinking'
            : 'requested-level-unavailable',
        providerOptions,
      });
      expect(result.effective).toBeUndefined();
    } else {
      const effective =
        modelId === 'gemini-2.5-flash-lite'
          ? { low: 1_024, medium: 4_096, high: 16_384, off: 0 }[intent]
          : intent;
      expect(result).toMatchObject({
        status: 'exact',
        effective,
        reason: intent === 'off' ? 'native-disable' : 'native-control',
        providerOptions: {
          [namespace]: {
            unrelated: true,
            thinkingConfig:
              typeof effective === 'number'
                ? { thinkingBudget: effective }
                : { thinkingLevel: effective },
          },
        },
      });
    }
    expect(capability).toMatchObject({
      kind: 'controlled',
      namespace,
      mandatory: modelId !== 'gemini-2.5-flash-lite',
      defaultEnabled: modelId !== 'gemini-2.5-flash-lite',
      evidence: {
        source: 'reviewed',
        reviewedAt: '2026-12-09',
        reference:
          namespace === 'google'
            ? 'https://aistudio.google.com/docs/thinking'
            : 'https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking',
      },
    });
    if (modelId !== 'gemini-2.5-flash-lite') {
      expect(capability).toMatchObject({
        defaultLevel: [
          'gemini-3.5-flash-lite',
          'gemini-3.1-flash-lite',
        ].includes(modelId)
          ? 'minimal'
          : 'high',
      });
    }
  });
  it('normalizes only the optional models/ prefix', () => {
    expect(
      reviewedEffortCapability(googleIdentity('models/gemini-4-carbon')),
    ).toEqual(reviewedEffortCapability(googleIdentity('gemini-4-carbon')));
  });
  it.each([
    'gemini-4-argon',
    'gemini-3.7-flash',
    'gemini-3.5-flash',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-4-carbon-latest',
    'gemini-4-future',
  ])('does not promote %s', (modelId) => {
    const id = googleIdentity(modelId);
    expect(
      resolveEffort({
        identity: id,
        intent: 'medium',
        capability: reviewedEffortCapability(id),
      }).status,
    ).toBe('unknown');
  });
  it.each(
    namespace === 'vertex' ? ['vertex', 'googleVertex', 'google'] : ['google'],
  )('preserves fixed thinkingConfig under %s', (fixedNamespace) => {
    for (const intent of googleIntents) {
      const id = googleIdentity('gemini-4-carbon');
      const providerOptions = {
        [fixedNamespace]: {
          thinkingConfig: { thinkingLevel: 'high' },
          unrelated: true,
        },
      };
      const result = resolveEffort({
        identity: id,
        intent,
        capability: reviewedEffortCapability(id),
        providerOptions,
      });
      expect(result.status).toBe('fixed');
      expect(result.providerOptions).toEqual(providerOptions);
      expect(result.providerOptions).not.toBe(providerOptions);
      expect(providerOptions[fixedNamespace]?.thinkingConfig).toEqual({
        thinkingLevel: 'high',
      });
    }
  });
  it.each([
    [undefined, 'exact'],
    [20_480, 'exact'],
    [20_479, 'unsupported'],
    [0, 'unsupported'],
    [Number.NaN, 'unsupported'],
    [Infinity, 'unsupported'],
    [20_480.5, 'unsupported'],
  ] as const)(
    'checks high budget headroom with output limit %s',
    (maxOutputTokens, status) => {
      const id = googleIdentity('gemini-2.5-flash-lite');
      const result = resolveEffort({
        identity: id,
        intent: 'high',
        capability: reviewedEffortCapability(id),
        maxOutputTokens,
      });
      expect(result.status).toBe(status);
      if (status === 'unsupported') {
        expect(result.reason).toBe('invalid-budget-or-output-headroom');
        expect(result.providerOptions).toBeUndefined();
      }
    },
  );
  it.each([
    ['gemini-4-carbon', 'low', { thinkingLevel: 'low' }],
    ['gemini-4-neon', 'high', { thinkingLevel: 'high' }],
    ['gemini-4-hydrogen', 'medium', { thinkingLevel: 'medium' }],
    ['gemini-3.8-flash', 'medium', { thinkingLevel: 'medium' }],
    ['gemini-2.5-flash-lite', 'medium', { thinkingBudget: 4_096 }],
    ['gemini-2.5-flash-lite', 'off', { thinkingBudget: 0 }],
  ] as const)(
    'serializes %s %s through the installed adapter without warnings',
    async (modelId, intent, thinkingConfig) => {
      let body: Record<string, unknown> = {};
      const settings = {
        apiKey: 'fixture',
        fetch: async (_url: unknown, init?: RequestInit) => {
          body = JSON.parse(String(init?.body));
          return Response.json({
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'ok' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 1,
              candidatesTokenCount: 1,
              totalTokenCount: 2,
            },
          });
        },
      };
      const model = (
        namespace === 'vertex'
          ? createVertex(settings)
          : createGoogleGenerativeAI(settings)
      ).languageModel(modelId);
      const id = googleIdentity(modelId);
      const resolved = resolveEffort({
        identity: id,
        intent,
        capability: reviewedEffortCapability(id),
      });
      expect(resolved.status).toBe('exact');
      const result = await model.doGenerate({
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'fixture' }] },
        ],
        providerOptions: resolved.providerOptions,
      });
      expect(body.generationConfig).toMatchObject({ thinkingConfig });
      expect(
        (body.generationConfig as Record<string, unknown>).thinkingConfig,
      ).toEqual(thinkingConfig);
      expect(result.warnings).toEqual([]);
    },
  );
});

it('does not infer Google effort controls for custom protocol endpoints', () => {
  expect(
    reviewedEffortCapability({
      ...identity,
      providerType: 'google-generative',
      modelId: 'gemini-4-carbon',
    }).kind,
  ).toBe('unknown');
});

describe('installed SDK wire contracts (no live inference)', () => {
  it.each(['low', 'off'] as const)(
    'encodes exact Claude %s thinking controls',
    async (intent) => {
      let body: Record<string, unknown> = {};
      const model = createAnthropic({
        apiKey: 'fixture',
        fetch: async (_url, init) => {
          body = JSON.parse(String(init?.body));
          return Response.json({
            id: 'fixture',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        },
      }).languageModel('claude-sonnet-4-6');
      const id = {
        ...identity,
        providerType: 'anthropic',
        modelId: 'claude-sonnet-4-6',
      };
      const resolved = resolveEffort({
        identity: id,
        intent,
        capability: reviewedEffortCapability(id),
      });
      await model.doGenerate({
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'fixture' }] },
        ],
        providerOptions: resolved.providerOptions,
      });
      expect(resolved.status).toBe('exact');
      expect(body.thinking).toEqual({
        type: intent === 'off' ? 'disabled' : 'adaptive',
      });
      expect(body.output_config).toEqual(
        intent === 'off' ? undefined : { effort: 'low' },
      );
      expect(body.reasoning_effort).toBeUndefined();
    },
  );

  it('encodes native OpenAI Responses effort', async () => {
    let body: Record<string, unknown> = {};
    const model = createOpenAI({
      apiKey: 'fixture',
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({
          id: 'fixture',
          created_at: 1,
          model: 'o3',
          output: [],
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        });
      },
    }).languageModel('o3');
    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
      reasoning: resolve('low').reasoning,
    });
    expect(body.reasoning).toMatchObject({ effort: 'low' });
  });
  it('encodes OpenRouter reasoning object through the compatible transport', async () => {
    let body: Record<string, unknown> = {};
    const model = createOpenAICompatible({
      name: 'openrouter',
      baseURL: 'https://fixture.invalid',
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({
          id: 'fixture',
          created: 1,
          model: 'fixture',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
        });
      },
    }).languageModel('fixture');
    const capability = openRouterEffortCapability({
      mandatory: false,
      supported_efforts: ['low', 'medium', 'high'],
    });
    if (!capability) throw new Error('fixture');
    const result = resolveEffort({
      identity,
      intent: 'low',
      capability,
      providerOptions: { openrouter: { unrelated: true } },
    });
    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
      providerOptions: result.providerOptions,
    });
    expect(body.reasoning).toEqual({ effort: 'low' });
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.unrelated).toBe(true);
  });
});
