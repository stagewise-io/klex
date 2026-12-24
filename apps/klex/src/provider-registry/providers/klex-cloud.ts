import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenResponses } from '@ai-sdk/open-responses';
import type { LanguageModelV4 } from '@ai-sdk/provider';

import {
  isKlexCloudGeminiLiveModel,
  type KlexCloudModelProtocol,
  resolveKlexCloudProtocol,
} from '@/config';

import { type EffortCapability, reviewedEffortCapability } from '../effort';
import { isValidContextSize } from '../model-metadata';
import type {
  ProviderDefinition,
  ProviderInstance,
  ProviderModelDiscoveryResult,
} from '../provider-registry';
import { withRemoteInputMapping } from '../remote-input';
import { alibabaQwenProviderDefinition } from './alibaba-qwen';
import { amazonBedrockProviderDefinition } from './amazon-bedrock';
import {
  anthropicProviderDefinition,
  resolveAnthropicModelMetadata,
} from './anthropic';
import { azureOpenAiProviderDefinition } from './azure-openai';
import { deepSeekProviderDefinition } from './deepseek';
import {
  googleGeminiProviderDefinition,
  resolveGoogleModelMetadata,
} from './google-gemini';
import { googleVertexProviderDefinition } from './google-vertex';
import { langdockProviderDefinition } from './langdock';
import { minimaxProviderDefinition } from './minimax';
import { mistralProviderDefinition } from './mistral';
import { resolveCatalogMetadata } from './model-catalog-helpers';
import { moonshotProviderDefinition } from './moonshot';
import { openAiProviderDefinition, resolveOpenAiModelMetadata } from './openai';
import { openRouterProviderDefinition } from './openrouter';
import { withPromptCaching } from './prompt-caching';
import { withNonStrictFunctionTools } from './responses-tools';
import {
  available,
  createOpenAiCompatibleLanguageModel,
  fetchJson,
  gatewayAttributionHeaders,
  isNonLanguageModel,
  isRecord,
  modelListUrl,
  parseModelCreatedAt,
  providerHeaders,
  requiredSetting,
  responsesUrl,
  sanitizedError,
  testDiscoveryConnection,
  unavailable,
} from './shared';
import { discoverOpenAiVoices, openAiVoiceProfile } from './voice-catalogs';
import { xaiProviderDefinition } from './xai';
import { xiaomiMimoProviderDefinition } from './xiaomi-mimo';
import { zaiProviderDefinition } from './zai';

// Every adapter uses this name, so `providerOptions['klex-cloud']` applies to
// all protocols. The Anthropic adapter also reads `providerOptions.anthropic`.
const NAMESPACE = 'klex-cloud';

/** Per-model protocol; see `resolveKlexCloudProtocol`. */
export function klexCloudProtocol(
  instance: ProviderInstance,
  modelId: string,
): KlexCloudModelProtocol {
  return resolveKlexCloudProtocol(instance.settings, modelId);
}

const REALTIME_ONLY_PROTOCOLS = new Set<KlexCloudModelProtocol>([
  'openai-live',
  'gemini-live',
]);

// Dated snapshots share the base model's catalog entry, as realtime config
// accepts them for `gpt-live-1`, `gpt-live-1.1` and `gpt-live-1.2`.
const DATED_GPT_LIVE = /^(gpt-live-1(?:\.[12])?)-\d{4}-\d{2}-\d{2}$/i;

// Provider types whose catalogs an entry may borrow through `catalogType`.
// Other values are ignored, so Cloud can name a type this release lacks.
const CATALOG_TYPES: Readonly<Record<string, ProviderDefinition>> = {
  openai: openAiProviderDefinition,
  anthropic: anthropicProviderDefinition,
  'google-gemini': googleGeminiProviderDefinition,
  'google-vertex': googleVertexProviderDefinition,
  'azure-openai': azureOpenAiProviderDefinition,
  'amazon-bedrock': amazonBedrockProviderDefinition,
  langdock: langdockProviderDefinition,
  openrouter: openRouterProviderDefinition,
  xai: xaiProviderDefinition,
  mistral: mistralProviderDefinition,
  deepseek: deepSeekProviderDefinition,
  moonshot: moonshotProviderDefinition,
  'alibaba-qwen': alibabaQwenProviderDefinition,
  zai: zaiProviderDefinition,
  minimax: minimaxProviderDefinition,
  'xiaomi-mimo': xiaomiMimoProviderDefinition,
};

function catalogType(settings: Readonly<Record<string, unknown>> | undefined) {
  const type = settings?.catalogType;
  return typeof type === 'string' && Object.hasOwn(CATALOG_TYPES, type)
    ? type
    : undefined;
}

function resolveModelMetadata(
  modelId: string,
  settings?: Readonly<Record<string, unknown>>,
) {
  const type = catalogType(settings);
  return (
    (type ? CATALOG_TYPES[type]?.resolveModelMetadata?.(modelId) : undefined) ??
    resolveGatewayModelMetadata(modelId)
  );
}

function resolveGatewayModelMetadata(modelId: string) {
  if (isKlexCloudGeminiLiveModel(modelId))
    return resolveGoogleModelMetadata(modelId.replace(/^google\//i, ''));
  const [, vendor, id = modelId] =
    /^(?:(openai|anthropic)\/)?(.+)$/i.exec(modelId) ?? [];
  if (
    vendor?.toLowerCase() === 'anthropic' ||
    (!vendor && /^claude-/i.test(id))
  )
    return resolveAnthropicModelMetadata(id);
  return (
    (id.includes('/')
      ? undefined
      : resolveOpenAiModelMetadata(id.replace(DATED_GPT_LIVE, '$1'))) ??
    resolveCatalogMetadata(modelId, [], modelId)
  );
}

// Family fallbacks are guesses, so only exact entries outrank knownModels.
function resolveExactModelMetadata(
  modelId: string,
  settings?: Readonly<Record<string, unknown>>,
) {
  const metadata = resolveModelMetadata(modelId, settings);
  return metadata?.provenance?.some(
    ({ source }) => source === 'provider-exact' || source === 'shared-catalog',
  )
    ? metadata
    : undefined;
}

// Only where the protocol's adapter reads the catalog's provider options.
function resolveEffortCapability(
  instance: ProviderInstance,
  modelId: string,
): EffortCapability | undefined {
  const type = catalogType(instance.settings);
  if (!type) return undefined;
  const capability = reviewedEffortCapability({
    providerId: instance.id,
    providerType: type,
    modelId,
  });
  if (capability.kind !== 'controlled') return undefined;
  switch (klexCloudProtocol(instance, modelId)) {
    case 'google-generative':
      return capability.namespace === 'google' ||
        capability.namespace === 'vertex'
        ? { ...capability, namespace: 'google' }
        : undefined;
    case 'anthropic-messages':
      return capability.namespace === 'anthropic' ? capability : undefined;
    default:
      return undefined;
  }
}

function createLanguageModel(
  instance: ProviderInstance,
  modelId: string,
): LanguageModelV4 {
  const baseUrl = requiredSetting(instance, 'baseUrl');
  const apiKey = requiredSetting(instance, 'apiKey');
  const protocol = klexCloudProtocol(instance, modelId);
  switch (protocol) {
    case 'responses':
      return withNonStrictFunctionTools(
        createOpenResponses({
          name: NAMESPACE,
          url: responsesUrl(baseUrl),
          apiKey,
          headers: gatewayAttributionHeaders(),
        }).languageModel(modelId),
      );
    case 'chat-completions':
      return createOpenAiCompatibleLanguageModel(
        instance,
        modelId,
        undefined,
        gatewayAttributionHeaders(),
      );
    case 'anthropic-messages':
      return withPromptCaching(
        createAnthropic({
          name: `${NAMESPACE}.messages`,
          baseURL: baseUrl,
          authToken: apiKey,
          headers: gatewayAttributionHeaders(),
        }).languageModel(modelId),
        'anthropic',
        [NAMESPACE],
      );
    case 'google-generative':
      // Sends `x-goog-api-key`, which the gateway accepts as the token.
      return withRemoteInputMapping(
        createGoogle({
          baseURL: baseUrl,
          apiKey,
          headers: gatewayAttributionHeaders(),
        }).languageModel(modelId),
        'google-generative',
      );
    case 'openai-live':
    case 'gemini-live':
      throw new Error(
        `Model '${modelId}' uses the '${protocol}' protocol, which serves realtime voice only`,
      );
  }
}

async function discoverModels(
  instance: ProviderInstance,
  signal: AbortSignal,
): Promise<ProviderModelDiscoveryResult> {
  try {
    const body = await fetchJson(
      modelListUrl(instance, requiredSetting(instance, 'baseUrl')),
      {
        ...providerHeaders(instance, 'openai'),
        ...gatewayAttributionHeaders(),
      },
      signal,
    );
    if (!isRecord(body) || !Array.isArray(body.data))
      return unavailable('discovery_failed', 'Invalid Klex Cloud model list');
    // The gateway currently returns only `id`, `object`, `created` and
    // `owned_by`; metadata comes from catalogs and `knownModels`. A window
    // is read from `context_length` or `context_window` once the gateway
    // sends one. Language models are listed, and realtime models only when
    // the catalog knows them as speech-to-speech; other non-language models
    // are left out.
    return available(
      body.data.flatMap((item) => {
        if (!isRecord(item) || typeof item.id !== 'string' || !item.id)
          return [];
        const kind = resolveModelMetadata(item.id, instance.settings)?.kind;
        const listed = REALTIME_ONLY_PROTOCOLS.has(
          klexCloudProtocol(instance, item.id),
        )
          ? kind === 'speech-to-speech'
          : !isNonLanguageModel(item.id) &&
            (!kind || kind === 'language' || kind === 'unknown');
        if (!listed) return [];
        const createdAt = parseModelCreatedAt(item.created);
        const contextSize = [item.context_length, item.context_window].find(
          isValidContextSize,
        );
        return [
          {
            modelId: item.id,
            ...(createdAt && { createdAt }),
            ...(contextSize !== undefined && { contextSize }),
          },
        ];
      }),
    );
  } catch (error) {
    return unavailable('discovery_failed', sanitizedError(error));
  }
}

export const klexCloudProviderDefinition = {
  type: 'klex-cloud',
  usageGuidance:
    'Use for the Klex Cloud AI gateway with a per-bot sk_sw_ gateway token. One provider serves Responses (default), Chat Completions (gpt-audio-* models), Anthropic Messages (anthropic/* and claude-* models), the native Google Generative Language API (only when protocols says so), GPT-Live realtime voice (gpt-live-* models) and Gemini Live realtime voice (gemini-*live* models); the protocols setting overrides the protocol per model. Connectivity checks list models without inference.',
  metadata: {
    displayName: 'Klex Cloud',
    description: 'Managed models routed through the Klex Cloud AI gateway.',
  },
  resolveModelMetadata,
  resolveAuthoritativeModelMetadata: resolveExactModelMetadata,
  resolveEffortCapability,
  createLanguageModel,
  listVoices: (instance, modelId, signal) => {
    // Klex Cloud model IDs may carry an `openai/` prefix.
    const catalogModelId = modelId.replace(/^openai\//i, '');
    return resolveKlexCloudProtocol(instance.settings, modelId) ===
      'openai-live' && openAiVoiceProfile(catalogModelId) === 'live'
      ? discoverOpenAiVoices(catalogModelId, signal)
      : Promise.resolve(available({ voices: [] }));
  },
  discoverModels,
  testConnection: (instance, signal) =>
    testDiscoveryConnection(
      instance,
      requiredSetting(instance, 'baseUrl'),
      () => discoverModels(instance, signal),
    ),
} satisfies ProviderDefinition;
