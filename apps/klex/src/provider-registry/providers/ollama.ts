import { interpolateEnvironment } from '@/config';

import { ollamaEffortCapability } from '../effort';
import { isValidContextSize } from '../model-metadata';
import type {
  ProviderDefinition,
  ProviderInstance,
  ProviderModel,
  ProviderOperationResult,
  ServedContextSize,
} from '../provider-registry';
import { resolveCatalogMetadata } from './model-catalog-helpers';
import {
  available,
  createOpenAiCompatibleLanguageModel,
  fetchJson,
  isRecord,
  sanitizedError,
  setting,
  testDiscoveryConnection,
  unavailable,
} from './shared';

const BASE_URL = 'http://127.0.0.1:11434/v1';
/** How long one `api/ps` or `api/show` answer may take. */
const STATUS_TIMEOUT_MS = 3_000;

export const ollamaProviderDefinition: ProviderDefinition = {
  type: 'ollama',
  usageGuidance:
    'Use for models served by a local Ollama daemon. Start Ollama before adding the provider so its availability can be verified.',
  metadata: {
    displayName: 'Ollama',
    description: 'Models served by a local Ollama daemon.',
    documentationUrl: 'https://ollama.com/',
  },
  resolveModelMetadata: (modelId) =>
    resolveCatalogMetadata(modelId, [], modelId),
  preflightCreate: (settings, signal) => preflight(settings, signal),
  createLanguageModel: (instance, modelId) =>
    createOpenAiCompatibleLanguageModel(
      {
        ...instance,
        settings: {
          ...instance.settings,
          baseUrl: openAiBaseUrl(setting(instance, 'baseUrl') ?? BASE_URL),
        },
      },
      modelId,
      undefined,
      {},
      'ollama',
    ),
  discoverModels,
  resolveServedContextSize: (instance, modelId, signal) =>
    servedContextSize(instance, modelId, signal),
  silentlyTruncatesInput: true,
  contextSizeRemediation:
    'Ollama picks the window when it loads the model: set OLLAMA_CONTEXT_LENGTH before starting Ollama, or add "PARAMETER num_ctx <tokens>" to the model\'s Modelfile and create the model again.',
  testConnection: (instance, signal) =>
    testDiscoveryConnection(instance, BASE_URL, () =>
      discoverModels(instance, signal),
    ),
};

async function preflight(
  settings: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<ProviderOperationResult> {
  const instance: ProviderInstance = {
    id: 'preflight',
    type: 'ollama',
    settings: interpolateEnvironment(settings, process.env),
  };
  const tested = await testDiscoveryConnection(
    instance,
    setting(instance, 'baseUrl') ?? BASE_URL,
    () => discoverModels(instance, signal),
  );
  return tested.ok
    ? available(undefined)
    : {
        ...tested,
        message: 'Ollama is not reachable',
        remediation: 'Start Ollama and verify the configured base URL.',
      };
}

async function discoverModels(
  instance: ProviderInstance,
  signal: AbortSignal,
): Promise<ProviderOperationResult<readonly ProviderModel[]>> {
  try {
    const root = ollamaRootUrl(setting(instance, 'baseUrl') ?? BASE_URL);
    const body = await fetchJson(new URL('api/tags', root), {}, signal);
    if (!isRecord(body) || !Array.isArray(body.models)) return available([]);
    const ids = body.models.flatMap((item) =>
      isRecord(item) && typeof item.name === 'string' ? [item.name] : [],
    );
    const models: ProviderModel[] = [];
    for (let index = 0; index < ids.length; index += 4) {
      const details = await Promise.all(
        ids.slice(index, index + 4).map(async (modelId) => {
          try {
            const metadata = await fetchJson(
              new URL('api/show', root),
              { 'Content-Type': 'application/json' },
              signal,
              { method: 'POST', body: JSON.stringify({ model: modelId }) },
            );
            if (isRecord(metadata) && Array.isArray(metadata.capabilities)) {
              const capabilities = metadata.capabilities.filter(
                (item): item is string => typeof item === 'string',
              );
              const effort = ollamaEffortCapability(metadata.thinking);
              return {
                modelId,
                ...(effort && { effort }),
                kind: capabilities.includes('completion')
                  ? ('language' as const)
                  : capabilities.includes('embedding')
                    ? ('embedding' as const)
                    : ('unknown' as const),
                ...((capabilities.includes('vision') ||
                  capabilities.includes('tools') ||
                  capabilities.includes('thinking')) && {
                  capabilities: {
                    ...(capabilities.includes('vision') && {
                      input: { image: {} },
                    }),
                    ...(capabilities.includes('tools') && { tools: true }),
                    ...(capabilities.includes('thinking') && {
                      reasoning: true,
                    }),
                  },
                }),
              };
            }
          } catch (error) {
            if (signal.aborted) throw error;
            // Older Ollama servers may not support /api/show.
          }
          return { modelId };
        }),
      );
      for (const detail of details) if (detail) models.push(detail);
    }
    return available(models);
  } catch (error) {
    return unavailable('discovery_failed', sanitizedError(error));
  }
}

/**
 * Ollama picks a model's window when it loads the model, and reports it
 * only in `api/ps`; `api/show` gives the model's maximum. A model that is
 * not loaded is loaded with a one-token request through `/v1`, the way
 * Klex's requests reach it: a model loaded another way is reloaded with
 * the `/v1` window at the next request.
 */
async function servedContextSize(
  instance: ProviderInstance,
  modelId: string,
  signal: AbortSignal,
): Promise<ServedContextSize | undefined> {
  const root = ollamaRootUrl(setting(instance, 'baseUrl') ?? BASE_URL);
  let loaded = await loadedContextLength(root, modelId, signal);
  if (loaded.state === 'absent') {
    await fetchJson(
      new URL('v1/chat/completions', root),
      { 'Content-Type': 'application/json' },
      signal,
      {
        method: 'POST',
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: '.' }],
          max_tokens: 1,
          stream: false,
        }),
      },
    ).catch(() => undefined);
    loaded = await loadedContextLength(root, modelId, signal);
  }
  if (loaded.state !== 'loaded' || loaded.contextLength === undefined)
    return undefined;
  const maximum = await modelMaximum(root, modelId, signal);
  return maximum === undefined
    ? { contextSize: loaded.contextLength }
    : {
        contextSize: Math.min(loaded.contextLength, maximum),
        maxContextSize: maximum,
      };
}

type LoadedWindow =
  | { state: 'unavailable' }
  | { state: 'absent' }
  | { state: 'loaded'; contextLength: number | undefined };

async function loadedContextLength(
  root: string,
  modelId: string,
  signal: AbortSignal,
): Promise<LoadedWindow> {
  let body: unknown;
  try {
    body = await fetchJson(new URL('api/ps', root), {}, statusSignal(signal));
  } catch {
    return { state: 'unavailable' };
  }
  if (!isRecord(body) || !Array.isArray(body.models))
    return { state: 'unavailable' };
  const wanted = ollamaModelKey(modelId);
  const matches = body.models.filter(
    (item) =>
      isRecord(item) &&
      [item.name, item.model].some(
        (name) => typeof name === 'string' && ollamaModelKey(name) === wanted,
      ),
  );
  if (matches.length === 0) return { state: 'absent' };
  const contextLength = matches
    .map((item) => (isRecord(item) ? item.context_length : undefined))
    .find(isValidContextSize);
  return { state: 'loaded', contextLength };
}

/** The `<family>.context_length` entry of `api/show`'s `model_info`. */
async function modelMaximum(
  root: string,
  modelId: string,
  signal: AbortSignal,
): Promise<number | undefined> {
  try {
    const body = await fetchJson(
      new URL('api/show', root),
      { 'Content-Type': 'application/json' },
      statusSignal(signal),
      { method: 'POST', body: JSON.stringify({ model: modelId }) },
    );
    if (!isRecord(body) || !isRecord(body.model_info)) return undefined;
    return Object.entries(body.model_info)
      .filter(([key]) => key.endsWith('.context_length'))
      .map(([, value]) => value)
      .find(isValidContextSize);
  } catch {
    return undefined;
  }
}

function statusSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)]);
}

/**
 * Ollama's name for a model: `llama3.2` is `llama3.2:latest`. A `:` before
 * the last `/` belongs to a registry host's port, not to a tag.
 */
function ollamaModelKey(name: string): string {
  const trimmed = name.trim();
  return trimmed.includes(':', trimmed.lastIndexOf('/') + 1)
    ? trimmed
    : `${trimmed}:latest`;
}

function ollamaRootUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/v1\/?$/, '/') || '/';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function openAiBaseUrl(baseUrl: string): string {
  return new URL('v1', ollamaRootUrl(baseUrl)).toString().replace(/\/$/, '');
}
