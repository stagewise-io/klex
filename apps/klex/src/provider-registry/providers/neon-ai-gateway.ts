import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createTypeSafeAi } from '@ai-sdk/typesafe-ai';

import {
  mergeProviderModels,
  type ProviderModelMetadata,
} from '../model-metadata';
import type {
  ProviderContext,
  ProviderDefinition,
  ProviderInstance,
  ProviderModel,
  ProviderModelDiscoveryResult,
} from '../provider-registry';
import { withRemoteInputMapping } from '../remote-input';
import { resolveAnthropicModelMetadata } from './anthropic';
import { resolveGoogleModelMetadata } from './google-gemini';
import { resolveCatalogMetadata } from './model-catalog-helpers';
import { resolveOpenAiModelMetadata } from './openai';
import { withPromptCaching } from './prompt-caching';
import {
  available,
  customHeaders,
  fetchJson,
  gatewayAttributionHeaders,
  isNonLanguageModel,
  isRecord,
  parseModelCreatedAt,
  requiredSetting,
  sanitizedError,
  testDiscoveryConnection,
  unavailable,
} from './shared';

function rootUrl(instance: ProviderInstance): string {
  return requiredSetting(instance, 'baseUrl')
    .replace(/\/+$/, '')
    .replace(
      /\/(?:ai-gateway(?:\/.*)?|(?:openai\/)?v1(?:\/(?:chat\/completions|responses|models))?|anthropic(?:\/v1(?:\/messages)?)?|gemini(?:\/v1beta(?:\/models(?:\/.*)?)?)?|typesafe(?:\/v1(?:\/systemone)?)?)$/i,
      '',
    );
}

function headers(instance: ProviderInstance): Record<string, string> {
  const result = new Headers({
    ...customHeaders(instance),
    ...gatewayAttributionHeaders(),
  });
  result.set('Authorization', `Bearer ${requiredSetting(instance, 'apiKey')}`);
  // These gateways authenticate exclusively with the bearer token.
  result.delete('x-api-key');
  result.delete('x-goog-api-key');
  return Object.fromEntries(result);
}

const isEvaluation = (id: string) =>
  /(?:^|\/)(?:typesafeai-jev-|openjev-)/i.test(unprefixed(id));
const unprefixed = (id: string) => id.replace(/^databricks-/i, '');

function metadata(modelId: string): ProviderModelMetadata | undefined {
  const id = unprefixed(modelId).replace(/^[^/]+\//, '');
  if (isEvaluation(id)) {
    const jev = /^typesafeai-jev-(\d+)-(\d+)(?:-0)?$/i.exec(id);
    return {
      kind: 'evaluation',
      ...(jev
        ? { displayName: `Jev ${jev[1]}.${jev[2]}` }
        : id.toLowerCase() === 'openjev-qwen35-4b'
          ? { displayName: 'OpenJev (Qwen 3.5 4B)' }
          : {}),
      provenance: [{ source: 'provider-exact' }],
    };
  }
  if (/^claude(?:[-.]|$)/i.test(id)) return resolveAnthropicModelMetadata(id);
  if (/^gemini(?:[-.]|$)/i.test(id)) return resolveGoogleModelMetadata(id);
  return resolveOpenAiModelMetadata(id) ?? resolveCatalogMetadata(id, [], id);
}

export const neonAiGatewayProviderDefinition = {
  type: 'neon-ai-gateway',
  usageGuidance:
    'Use a Neon branch gateway URL and bearer token. Models use their native dialect; Jev models support evaluation only. Connectivity checks list models without paid inference.',
  metadata: {
    displayName: 'Neon AI Gateway',
    description:
      'Native model routing and evaluation through a Neon branch gateway.',
    documentationUrl: 'https://neon.com/docs/ai-gateway/overview',
  },
  resolveModelMetadata: metadata,
  createLanguageModel: (
    instance: ProviderInstance,
    modelId: string,
    context?: ProviderContext,
  ) => {
    if (
      isEvaluation(modelId) ||
      instance.knownModels?.[modelId]?.kind === 'evaluation' ||
      context?.discoveredModel?.(modelId)?.kind === 'evaluation'
    )
      throw new Error('Evaluation-only model cannot generate language');
    const root = rootUrl(instance);
    const apiKey = requiredSetting(instance, 'apiKey');
    const requestHeaders = headers(instance);
    const id = unprefixed(modelId);
    if (/(?:^|\/)claude(?:[-.]|$)/i.test(id))
      return withPromptCaching(
        createAnthropic({
          baseURL: `${root}/anthropic/v1`,
          apiKey: undefined,
          authToken: apiKey,
          headers: requestHeaders,
        }).languageModel(modelId),
        'anthropic',
        ['neon-ai-gateway'],
      );
    if (
      /(?:^|\/)(?:gpt-(?!3\.5|oss-|audio-)|chatgpt-|o[134](?:-|$)|codex-)/i.test(
        id,
      )
    )
      return createOpenAI({
        baseURL: `${root}/openai/v1`,
        apiKey,
        headers: requestHeaders,
      }).responses(modelId);
    if (
      /(?:^|\/)gemini(?:[-.]|$)/i.test(id) &&
      !/(?:^|\/)gemini-4-hydrogen$/i.test(id)
    )
      return withRemoteInputMapping(
        createGoogle({
          baseURL: `${root}/gemini/v1beta`,
          apiKey: '',
          headers: { ...requestHeaders, 'x-goog-api-key': undefined },
        }).languageModel(modelId),
        'google-generative',
      );
    return createOpenAI({
      baseURL: `${root}/v1`,
      apiKey,
      headers: requestHeaders,
    }).chat(modelId);
  },
  createEvaluationModel: (instance: ProviderInstance, modelId: string) =>
    createTypeSafeAi({
      apiKey: requiredSetting(instance, 'apiKey'),
      baseURL: `${rootUrl(instance)}/typesafe/v1`,
      headers: headers(instance),
    }).evaluationModel(modelId),
  discoverModels,
  testConnection: (instance, signal) =>
    testDiscoveryConnection(instance, rootUrl(instance), () =>
      discoverModels(instance, signal),
    ),
} satisfies ProviderDefinition;

async function discoverModels(
  instance: ProviderInstance,
  signal: AbortSignal,
): Promise<ProviderModelDiscoveryResult> {
  try {
    const body = await fetchJson(
      new URL(`${rootUrl(instance)}/v1/models`),
      headers(instance),
      signal,
    );
    if (!isRecord(body) || !Array.isArray(body.data))
      throw new Error('Invalid Neon model catalog');
    if (
      body.data.length &&
      body.data.every((item) => isRecord(item) && item.enabled === false)
    ) {
      const reasons = [
        ...new Set(
          body.data.flatMap((item) =>
            typeof item.unavailable_reason === 'string'
              ? [item.unavailable_reason]
              : [],
          ),
        ),
      ];
      return unavailable(
        'discovery_failed',
        `Neon models are unavailable: ${reasons.join(', ') || 'enable prepaid credits or check your plan'}.`,
      );
    }
    const models: ProviderModel[] = [];
    for (const item of body.data) {
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        !item.id ||
        item.enabled === false
      )
        continue;
      const evaluation =
        isEvaluation(item.id) ||
        (Array.isArray(item.dialects) && item.dialects.includes('systemone'));
      const architecture = isRecord(item.architecture)
        ? item.architecture
        : undefined;
      const output = architecture?.output_modalities;
      if (
        !evaluation &&
        (isNonLanguageModel(item.id) ||
          /rerank/i.test(item.id) ||
          (typeof item.type === 'string' &&
            !['language', 'chat', 'text'].includes(item.type)) ||
          (Array.isArray(output) &&
            output.length > 0 &&
            !output.includes('text')))
      )
        continue;
      const input = Array.isArray(architecture?.input_modalities)
        ? architecture.input_modalities
        : [];
      const topProvider = isRecord(item.top_provider)
        ? item.top_provider
        : undefined;
      const createdAt = parseModelCreatedAt(item.created);
      const discovered: ProviderModel = {
        modelId: item.id,
        kind: evaluation ? 'evaluation' : 'language',
        ...(typeof item.name === 'string' && { displayName: item.name }),
        ...(typeof item.context_length === 'number' &&
          item.context_length > 0 && { contextSize: item.context_length }),
        ...(typeof topProvider?.max_completion_tokens === 'number' &&
          topProvider.max_completion_tokens > 0 && {
            maxOutputTokens: topProvider.max_completion_tokens,
          }),
        ...(createdAt && { createdAt }),
        ...(architecture && {
          capabilities: {
            input: {
              ...(input.includes('image') && { image: {} }),
              ...(input.includes('audio') && { audio: {} }),
            },
          },
        }),
        provenance: [{ source: 'discovered' }],
      };
      models.push(
        mergeProviderModels(
          { modelId: item.id, ...metadata(item.id) },
          discovered,
        ) ?? discovered,
      );
    }
    return available(models);
  } catch (error) {
    return unavailable('discovery_failed', sanitizedError(error));
  }
}
