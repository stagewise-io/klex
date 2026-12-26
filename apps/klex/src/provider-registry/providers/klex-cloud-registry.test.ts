import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { CONFIG_STORE_DEFINITION, type Config, createConfig } from '@/config';
import { createLocalData } from '@/local-data';

import {
  createProviderRegistry,
  type ProviderRegistry,
} from '../provider-registry';
import { chatCompletionsProviderDefinition } from './chat-completions';
import { resolveGoogleModelMetadata } from './google-gemini';
import { klexCloudProviderDefinition } from './klex-cloud';
import { openAiProviderDefinition } from './openai';
import { responsesProviderDefinition } from './responses';

async function withMigratedRegistry(
  gatewayModels: readonly Record<string, unknown>[],
  test: (
    registry: ProviderRegistry,
    path: string,
    config: Config,
  ) => Promise<void>,
) {
  const logging = {
    child: () => ({ error() {}, info() {}, warn() {} }),
  } as unknown as RootLogger;
  const directory = await mkdtemp(join(tmpdir(), 'klex-cloud-registry-'));
  const path = join(directory, 'config.json');
  await writeFile(
    path,
    await readFile(
      new URL(
        '../../local-data-migration-fixtures/config-v13-managed-baseline.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const localData = createLocalData({
    logging,
    dataDirectory: directory,
    klexVersion: '0.38.2',
    stores: [CONFIG_STORE_DEFINITION],
  });
  const config = createConfig({
    logging,
    dataDirectory: directory,
    env: { PRIMARY_API_KEY: 'synthetic' },
  });
  const registry = createProviderRegistry({
    logging,
    config,
    definitions: [
      openAiProviderDefinition,
      responsesProviderDefinition,
      chatCompletionsProviderDefinition,
      klexCloudProviderDefinition,
    ],
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ object: 'list', data: gatewayModels })),
  );
  try {
    await localData.start();
    await config.start();
    await registry.start();
    await test(registry, path, config);
  } finally {
    vi.unstubAllGlobals();
    await registry.close();
    await config.close();
    await localData.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const MANAGED_SETTINGS = {
  baseUrl: 'https://gateway.example/v1',
  apiKey: 'sk_sw_token',
};

it('adds a Klex Cloud provider to a migrated managed config with deterministic routing and gpt-live voice', async () => {
  await withMigratedRegistry(
    [
      { id: 'openai/gpt-6-luna', object: 'model', owned_by: 'openai' },
      { id: 'openai/gpt-audio-mini', object: 'model', owned_by: 'openai' },
      { id: 'anthropic/claude-sonnet-5', object: 'model' },
    ],
    async (registry, path, config) => {
      expect(
        await registry.addInstance({
          id: 'stagewise-managed-env',
          type: 'klex-cloud',
          settings: { baseUrl: '${env:GATEWAY_URL}', apiKey: 'sk_sw_token' },
        }),
      ).toMatchObject({ ok: false });
      expect(
        await registry.addInstance({
          id: 'stagewise-managed-cloud',
          type: 'klex-cloud',
          displayName: 'Klex Cloud',
          settings: {
            ...MANAGED_SETTINGS,
            protocols: {
              'vendor/custom-audio': 'chat-completions',
              'openai/gpt-live-1': 'openai-live',
            },
            realtimeBaseUrl: 'https://gateway.example/v1',
          },
          knownModels: {
            'openai/gpt-live-1': {
              kind: 'speech-to-speech',
              capabilities: { voice: { sts: true } },
            },
          },
        }),
      ).toMatchObject({ ok: true });
      const provider = (modelId: string) =>
        registry.getLanguageModel({
          providerId: 'stagewise-managed-cloud',
          modelId,
        }).provider;
      const routes = () => ({
        luna: provider('openai/gpt-6-luna'),
        audio: provider('openai/gpt-audio-mini'),
        claude: provider('anthropic/claude-sonnet-5'),
        custom: provider('vendor/custom-audio'),
      });
      const cold = routes();
      expect(cold).toEqual({
        luna: 'klex-cloud.responses',
        audio: 'klex-cloud.chat',
        claude: 'klex-cloud.messages',
        custom: 'klex-cloud.chat',
      });
      expect(
        await registry.listModels('stagewise-managed-cloud'),
      ).toMatchObject({ ok: true });
      expect(routes()).toEqual(cold);
      // The selected OpenAI model has no known window, so the registry also
      // lists api.openai.com in the background; count only gateway lists.
      expect(
        vi
          .mocked(fetch)
          .mock.calls.filter(([url]) =>
            String(url).startsWith('https://gateway.example/'),
          ),
      ).toHaveLength(1);

      expect(
        await registry.updateModelSelection({
          chat: [
            {
              providerId: 'stagewise-managed-cloud',
              modelId: 'openai/gpt-6-luna',
              providerOptions: { 'klex-cloud': { reasoningEffort: 'medium' } },
            },
          ],
          audioListening: [
            {
              providerId: 'stagewise-managed-cloud',
              modelId: 'openai/gpt-audio-mini',
            },
          ],
        }),
      ).toMatchObject({ ok: true });
      expect(
        await registry.updateModelSelection({
          voice: {
            sts: [
              {
                providerId: 'stagewise-managed-cloud',
                modelId: 'vendor/custom-audio',
              },
            ],
          },
        }),
      ).toMatchObject({ ok: false });
      expect(
        await registry.updateModelSelection({
          voice: {
            sts: [
              {
                providerId: 'stagewise-managed-cloud',
                modelId: 'openai/gpt-live-1',
                providerOptions: {
                  'klex-cloud': { live: { responsesModelId: 'gpt-6-luna' } },
                },
              },
            ],
          },
        }),
      ).toMatchObject({ ok: true });
      expect(config.resolveRealtimeProvider()).toMatchObject({
        kind: 'openai-live',
        config: {
          modelId: 'openai/gpt-live-1',
          apiKey: 'sk_sw_token',
          baseUrl: 'https://gateway.example/v1',
        },
      });

      const stored = JSON.parse(await readFile(path, 'utf8'));
      expect(stored._klex.schemaVersion).toBe(
        CONFIG_STORE_DEFINITION.schemaVersion,
      );
      expect(stored.providers['stagewise-managed-cloud'].settings).toEqual({
        ...MANAGED_SETTINGS,
        protocols: {
          'vendor/custom-audio': 'chat-completions',
          'openai/gpt-live-1': 'openai-live',
        },
        realtimeBaseUrl: 'https://gateway.example/v1',
      });
      expect(stored.modelSelection.voice.sts).toEqual([
        {
          providerId: 'stagewise-managed-cloud',
          modelId: 'openai/gpt-live-1',
          providerOptions: {
            'klex-cloud': { live: { responsesModelId: 'gpt-6-luna' } },
          },
        },
      ]);
      expect(stored.providers['stagewise-managed-openai'].type).toBe(
        'responses',
      );
    },
  );
});

const LUNA = {
  kind: 'language',
  displayName: 'GPT-6 Luna',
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
};
const AUDIO_MINI = {
  kind: 'language',
  displayName: 'GPT-Audio Mini',
  contextSize: 128_000,
  capabilities: {
    input: { audio: { mediaTypes: ['audio/mpeg', 'audio/wav'] } },
    tools: true,
    reasoning: false,
  },
};

it('resolves ID-only knownModels from the catalogs and lists uncatalogued IDs with safe defaults', async () => {
  await withMigratedRegistry([], async (registry, path) => {
    expect(
      await registry.addInstance({
        id: 'stagewise-managed-cloud',
        type: 'klex-cloud',
        settings: MANAGED_SETTINGS,
        knownModels: {
          'openai/gpt-6-luna': {},
          'openai/gpt-6.1-sol': {},
          'openai/gpt-audio-mini': {},
          'vendor/uncatalogued': {},
        },
      }),
    ).toMatchObject({ ok: true });
    const listed = await registry.listModels('stagewise-managed-cloud');
    if (!listed.ok) throw new Error(listed.message);
    expect(listed.value.map(({ modelId }) => modelId)).toEqual([
      'openai/gpt-6-luna',
      'openai/gpt-6.1-sol',
      'openai/gpt-audio-mini',
      'vendor/uncatalogued',
    ]);
    expect(listed.value[0]).toMatchObject({ ...LUNA, source: 'manual' });
    expect(listed.value[1]).toMatchObject({
      displayName: 'GPT-6.1 Sol',
      contextSize: 1_050_000,
    });
    expect(listed.value[2]).toMatchObject(AUDIO_MINI);
    expect(listed.value[3]).toEqual({
      modelId: 'vendor/uncatalogued',
      provenance: [{ source: 'user' }],
      source: 'manual',
      contextSizeSource: 'default',
    });

    const info = (modelId: string) =>
      registry.resolveModelInfo({
        providerId: 'stagewise-managed-cloud',
        modelId,
      });
    expect(info('openai/gpt-6-luna')).toMatchObject({
      displayName: LUNA.displayName,
      contextSize: LUNA.contextSize,
      capabilities: LUNA.capabilities,
      inputCapabilities: LUNA.capabilities.input,
    });
    expect(info('vendor/uncatalogued')).toEqual({
      capabilities: {},
      contextSize: 200_000,
      contextSizeSource: 'default',
      inputCapabilities: {},
    });

    const selection = await registry.updateModelSelection({
      chat: [
        { providerId: 'stagewise-managed-cloud', modelId: 'openai/gpt-6-luna' },
        {
          providerId: 'stagewise-managed-cloud',
          modelId: 'vendor/uncatalogued',
        },
      ],
      audioListening: [
        {
          providerId: 'stagewise-managed-cloud',
          modelId: 'openai/gpt-audio-mini',
        },
      ],
    });
    expect(selection).toMatchObject({ ok: true, value: { warnings: [] } });
    expect(
      JSON.parse(await readFile(path, 'utf8')).providers[
        'stagewise-managed-cloud'
      ].knownModels,
    ).toEqual({
      'openai/gpt-6-luna': {},
      'openai/gpt-6.1-sol': {},
      'openai/gpt-audio-mini': {},
      'vendor/uncatalogued': {},
    });
  });
});

it('lists gateway models with catalog metadata when knownModels is empty', async () => {
  await withMigratedRegistry(
    [
      { id: 'openai/gpt-6-luna', object: 'model' },
      { id: 'openai/gpt-audio-mini', object: 'model' },
      { id: 'vendor/uncatalogued', object: 'model' },
    ],
    async (registry) => {
      expect(
        await registry.addInstance({
          id: 'stagewise-managed-cloud',
          type: 'klex-cloud',
          settings: MANAGED_SETTINGS,
        }),
      ).toMatchObject({ ok: true });
      const listed = await registry.listModels('stagewise-managed-cloud');
      if (!listed.ok) throw new Error(listed.message);
      expect(listed.value).toMatchObject([
        { modelId: 'openai/gpt-6-luna', ...LUNA, source: 'discovered' },
        {
          modelId: 'openai/gpt-audio-mini',
          ...AUDIO_MINI,
          source: 'discovered',
        },
        { modelId: 'vendor/uncatalogued', source: 'discovered' },
      ]);
      expect(listed.value[2]).not.toHaveProperty('contextSize');
      expect(listed.value[2]).not.toHaveProperty('kind');
    },
  );
});

it('lets catalog entries outrank stale stored knownModels and keeps them for uncatalogued fields and models', async () => {
  await withMigratedRegistry([], async (registry) => {
    expect(
      await registry.addInstance({
        id: 'stagewise-managed-cloud',
        type: 'klex-cloud',
        settings: MANAGED_SETTINGS,
        knownModels: {
          'openai/gpt-6-luna': {
            kind: 'language',
            displayName: 'GPT-6 Luna (Managed)',
            contextSize: 400_000,
            capabilities: {
              input: { image: { mediaTypes: ['image/png'], maxBytes: 1_000 } },
              tools: false,
              reasoning: false,
            },
          },
          'openai/gpt-audio-mini': {
            displayName: 'GPT Audio Mini (Managed)',
            capabilities: { reasoning: true },
          },
          'openai/gpt-7-preview': {
            displayName: 'GPT-7 Preview (Managed)',
            contextSize: 2_000_000,
            capabilities: { tools: true },
          },
        },
      }),
    ).toMatchObject({ ok: true });
    const info = (modelId: string) =>
      registry.resolveModelInfo({
        providerId: 'stagewise-managed-cloud',
        modelId,
      });
    expect(info('openai/gpt-6-luna')).toEqual({
      displayName: LUNA.displayName,
      contextSize: LUNA.contextSize,
      contextSizeSource: 'catalog',
      capabilities: {
        ...LUNA.capabilities,
        input: {
          image: { ...LUNA.capabilities.input.image, maxBytes: 1_000 },
        },
      },
      inputCapabilities: {
        image: { ...LUNA.capabilities.input.image, maxBytes: 1_000 },
      },
    });
    expect(info('openai/gpt-audio-mini')).toMatchObject({
      displayName: AUDIO_MINI.displayName,
      capabilities: { reasoning: false },
    });
    // Family rules are guesses, so Cloud's values still win for unknown IDs.
    expect(info('openai/gpt-7-preview')).toMatchObject({
      displayName: 'GPT-7 Preview (Managed)',
      contextSize: 2_000_000,
      capabilities: { input: { image: {} }, tools: true },
    });
  });
});

it('accepts an explicit Gemini Live voice on Klex Cloud without a Google catalog', async () => {
  await withMigratedRegistry([], async (registry, _path, config) => {
    expect(
      await registry.addInstance({
        id: 'stagewise-managed-cloud',
        type: 'klex-cloud',
        settings: MANAGED_SETTINGS,
        knownModels: {
          'gemini-3.8-live': { capabilities: { voice: { sts: true } } },
        },
      }),
    ).toMatchObject({ ok: true });
    const selectVoice = (voiceId: string) =>
      registry.updateModelSelection({
        voice: {
          sts: [
            {
              providerId: 'stagewise-managed-cloud',
              modelId: 'gemini-3.8-live',
              voiceId,
            },
          ],
        },
      });
    vi.mocked(fetch).mockClear();
    expect(await selectVoice('voice_custom')).toMatchObject({ ok: false });
    expect(await selectVoice('Kore')).toMatchObject({ ok: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(config.resolveRealtimeProvider()).toMatchObject({
      kind: 'gemini-live',
      config: { modelId: 'gemini-3.8-live', voiceId: 'Kore' },
    });
  });
});

it('describes and controls an organization Gemini entry through its catalog type', async () => {
  await withMigratedRegistry(
    [{ id: 'gemini-4-carbon', object: 'model' }],
    async (registry, path) => {
      expect(
        await registry.addInstance({
          id: 'stagewise-org-google-gemini',
          type: 'klex-cloud',
          settings: {
            baseUrl: 'https://gateway.example/byok/key-1/v1',
            apiKey: 'sk_sw_token',
            protocols: { 'gemini-4-carbon': 'google-generative' },
            catalogType: 'google-gemini',
          },
          knownModels: { 'gemini-4-carbon': {} },
        }),
      ).toMatchObject({ ok: true });
      const reference = {
        providerId: 'stagewise-org-google-gemini',
        modelId: 'gemini-4-carbon',
      };
      expect(registry.resolveModel(reference).contextSize).toBe(
        resolveGoogleModelMetadata('gemini-4-carbon')?.contextSize,
      );
      expect(registry.resolveEffort?.(reference, 'low')).toMatchObject({
        status: 'exact',
        effective: 'low',
      });
      expect(registry.getLanguageModel(reference).provider).toMatch(/^google/);
      expect(JSON.parse(await readFile(path, 'utf8'))._klex).toMatchObject({
        schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      });
    },
  );
});

it('uses a window the gateway sends for a model the catalogs do not know (T10)', async () => {
  await withMigratedRegistry(
    [
      { id: 'vendor/listed-length', object: 'model', context_length: 40_960 },
      { id: 'vendor/listed-window', object: 'model', context_window: 65_536 },
      { id: 'vendor/listed-bad', object: 'model', context_length: '131072' },
      { id: 'vendor/ids-only', object: 'model' },
    ],
    async (registry) => {
      expect(
        await registry.addInstance({
          id: 'stagewise-managed-cloud',
          type: 'klex-cloud',
          settings: MANAGED_SETTINGS,
        }),
      ).toMatchObject({ ok: true });
      await registry.listModels('stagewise-managed-cloud');
      const info = (modelId: string) => {
        const { contextSize, contextSizeSource } = registry.resolveModelInfo({
          providerId: 'stagewise-managed-cloud',
          modelId,
        });
        return { contextSize, contextSizeSource };
      };

      expect(info('vendor/listed-length')).toEqual({
        contextSize: 40_960,
        contextSizeSource: 'discovered',
      });
      expect(info('vendor/listed-window')).toEqual({
        contextSize: 65_536,
        contextSizeSource: 'discovered',
      });
      expect(info('vendor/listed-bad')).toEqual({
        contextSize: 200_000,
        contextSizeSource: 'default',
      });
      expect(info('vendor/ids-only')).toEqual({
        contextSize: 200_000,
        contextSizeSource: 'default',
      });
    },
  );
});
