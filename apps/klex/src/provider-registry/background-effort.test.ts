import type { JSONObject } from '@ai-sdk/provider';
import { describe, expect, it, vi } from 'vitest';

import type { ModelSelectionEntry } from '@/config';

import { resolveBackgroundGenerationOptions } from './background-effort';
import {
  type EffortCapability,
  type EffortIntent,
  openRouterEffortCapability,
  resolveEffort,
  reviewedEffortCapability,
} from './effort';

function resolverFor(
  providerType: string,
  capability?: EffortCapability,
): {
  resolveEffort: (
    entry: ModelSelectionEntry,
    intent: EffortIntent,
    options?: { maxOutputTokens?: number },
  ) => ReturnType<typeof resolveEffort>;
} {
  return {
    resolveEffort: vi.fn(
      (
        entry: ModelSelectionEntry,
        intent: EffortIntent,
        options?: { maxOutputTokens?: number },
      ) => {
        const identity = {
          providerId: entry.providerId,
          providerType,
          modelId: entry.modelId,
        };
        return resolveEffort({
          identity,
          intent,
          capability: capability ?? reviewedEffortCapability(identity),
          maxOutputTokens: options?.maxOutputTokens,
          providerOptions: entry.providerOptions as
            | Record<string, JSONObject>
            | undefined,
        });
      },
    ),
  };
}

const background = (
  resolver: Parameters<typeof resolveBackgroundGenerationOptions>[0],
  entry: ModelSelectionEntry,
  maxOutputTokens?: number,
) =>
  resolveBackgroundGenerationOptions(
    resolver,
    entry,
    entry.providerOptions,
    maxOutputTokens,
  );

describe('background generation options', () => {
  it('replaces a configured high Gemini thinking level with low and keeps unrelated options', () => {
    const entry = {
      providerId: 'gateway',
      modelId: 'gemini-4-carbon',
      providerOptions: {
        google: {
          thinkingConfig: { thinkingLevel: 'high', includeThoughts: true },
          safetySettings: [],
        },
        gateway: { caching: 'auto' },
      },
    };
    const resolver = resolverFor('google-gemini');
    expect(background(resolver, entry)).toEqual({
      providerOptions: {
        google: {
          safetySettings: [],
          thinkingConfig: { thinkingLevel: 'low' },
        },
        gateway: { caching: 'auto' },
      },
    });
    expect(resolver.resolveEffort).toHaveBeenCalledWith(
      {
        ...entry,
        providerOptions: {
          google: { safetySettings: [] },
          gateway: { caching: 'auto' },
        },
      },
      'low',
      undefined,
    );
  });

  it('lowers a Gemini model whose provider default is high even without configured options', () => {
    expect(
      background(resolverFor('google-vertex'), {
        providerId: 'vertex',
        modelId: 'gemini-4-carbon',
      }),
    ).toEqual({
      providerOptions: { vertex: { thinkingConfig: { thinkingLevel: 'low' } } },
    });
  });

  it('uses portable low reasoning for OpenAI', () => {
    expect(
      background(resolverFor('openai'), {
        providerId: 'openai',
        modelId: 'o3',
        providerOptions: { openai: { reasoningEffort: 'high', store: false } },
      }),
    ).toEqual({
      providerOptions: { openai: { store: false } },
      reasoning: 'low',
    });
  });

  it('uses low adaptive effort for Anthropic', () => {
    expect(
      background(resolverFor('anthropic'), {
        providerId: 'anthropic',
        modelId: 'claude-opus-4-6',
        providerOptions: {
          anthropic: { thinking: { type: 'enabled', budgetTokens: 32_000 } },
        },
      }),
    ).toEqual({
      providerOptions: {
        anthropic: { thinking: { type: 'adaptive' }, effort: 'low' },
      },
    });
  });

  it('keeps Anthropic output_config settings other than effort', () => {
    const format = { type: 'json_schema', schema: { type: 'object' } };
    expect(
      background(resolverFor('anthropic'), {
        providerId: 'anthropic',
        modelId: 'claude-opus-4-6',
        providerOptions: {
          anthropic: { output_config: { effort: 'high', format } },
        },
      }),
    ).toEqual({
      providerOptions: {
        anthropic: {
          output_config: { format },
          thinking: { type: 'adaptive' },
          effort: 'low',
        },
      },
    });
  });

  it('uses low effort for discovered OpenRouter capabilities', () => {
    const capability = openRouterEffortCapability({
      supported_efforts: ['low', 'medium', 'high'],
      mandatory: true,
    });
    expect(
      background(resolverFor('openrouter', capability), {
        providerId: 'openrouter',
        modelId: 'vendor/model',
        providerOptions: { openrouter: { reasoning: { effort: 'high' } } },
      }),
    ).toEqual({
      providerOptions: { openrouter: { reasoning: { effort: 'low' } } },
    });
  });

  it('fits a thinking budget into the call output cap or disables thinking', () => {
    const entry = {
      providerId: 'google',
      modelId: 'gemini-2.5-flash-lite',
      providerOptions: {
        google: { thinkingConfig: { thinkingBudget: 16_384 } },
      },
    };
    expect(background(resolverFor('google-gemini'), entry, 8_192)).toEqual({
      providerOptions: {
        google: { thinkingConfig: { thinkingBudget: 1_024 } },
      },
    });
    expect(background(resolverFor('google-gemini'), entry, 2_048)).toEqual({
      providerOptions: { google: { thinkingConfig: { thinkingBudget: 0 } } },
    });
  });

  it('keeps configured options rather than disabling thinking when low is unavailable', () => {
    const capability: EffortCapability = {
      kind: 'controlled',
      controls: [{ kind: 'levels', values: ['none', 'minimal'] }],
      encoding: 'compatible',
      namespace: 'ollama',
      mandatory: false,
      evidence: { source: 'discovered', reference: 'test' },
    };
    const providerOptions = { ollama: { reasoningEffort: 'minimal' } };
    expect(
      background(resolverFor('ollama', capability), {
        providerId: 'ollama',
        modelId: 'model',
        providerOptions,
      }),
    ).toEqual({ providerOptions });
  });

  it('keeps configured options when effort cannot be controlled', () => {
    const providerOptions = { custom: { reasoning_effort: 'high' } };
    const entry = { providerId: 'custom', modelId: 'model', providerOptions };
    expect(background(resolverFor('chat-completions'), entry)).toEqual({
      providerOptions,
    });
    expect(background({}, entry)).toEqual({
      providerOptions,
    });
    expect(background({}, { providerId: 'custom', modelId: 'model' })).toEqual(
      {},
    );
  });
});
