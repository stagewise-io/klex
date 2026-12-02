import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV4 } from '@ai-sdk/provider';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import {
  CONFIG_FILE_NAME,
  CONFIG_STORE_DEFINITION,
  createConfig,
} from '@/config';
import { completeV4StoredConfig } from '@/config/config.test-fixtures';
import {
  getProviderModels,
  getProviderModelsRoute,
} from '@/admin-api/routes/v1/providers';
import { setupTestApp } from '@/admin-api/routes/v1/test-utils';
import { createLocalData } from '@/local-data';
import { KLEX_VERSION } from '@/release';

import {
  createProviderRegistry,
  type ProviderDefinition,
} from './provider-registry';
import { azureOpenAiProviderDefinition } from './providers/azure-openai';
import { klexCloudProviderDefinition } from './providers/klex-cloud';
import { openAiProviderDefinition } from './providers/openai';
import { openRouterProviderDefinition } from './providers/openrouter';
import { vercelAiGatewayProviderDefinition } from './providers/vercel-ai-gateway';
import { voicePreviewInstructions } from './providers/voice-preview-context';

const directories: string[] = [];
const logging = {
  child: () => ({
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined,
  }),
} as unknown as RootLogger;
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function createDataDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'klex-provider-integration-'));
  directories.push(path);
  await writeFile(
    join(path, CONFIG_FILE_NAME),
    JSON.stringify({
      configVersion: 2,
      officialName: 'Integration Agent',
      providers: {},
      modelSelection: completeV4StoredConfig.modelSelection,
      mcpServers: {},
    }),
  );
  await createLocalData({
    logging,
    dataDirectory: path,
    klexVersion: KLEX_VERSION,
    stores: [CONFIG_STORE_DEFINITION],
  }).start();
  return path;
}

describe('provider registry module integration', () => {
  it('only exports resolved credentials on explicit opt-in without mutating stored config', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
      env: {
        COPY_KEY: 'resolved-copy-secret',
        COPY_METADATA_SECRET: 'unrelated-environment-secret',
      },
    });
    await config.start();
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [azureOpenAiProviderDefinition],
    });
    await registry.start();
    try {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Config resolves this literal environment reference.
      const environmentReference = '${env:COPY_KEY}';
      const settings = {
        apiKey: environmentReference,
        resourceName: 'example',
      };
      const knownModels = {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Model metadata must preserve literal environment references.
        custom: { displayName: '${env:COPY_METADATA_SECRET}' },
      };
      expect(
        await registry.addInstance({
          id: 'azure',
          type: 'azure-openai',
          settings,
          knownModels,
        }),
      ).toMatchObject({
        ok: true,
        value: { settings: { apiKey: { configured: true } } },
      });
      expect(
        await registry.updateInstance('azure', { settings }),
      ).toMatchObject({
        ok: true,
        value: { settings: { apiKey: { configured: true } } },
      });
      expect(registry.listInstances()[0]?.settings.apiKey).toEqual({
        configured: true,
      });
      expect(
        registry.listInstances({ includeSecrets: false })[0]?.settings.apiKey,
      ).toEqual({ configured: true });
      const exported = registry.listInstances({ includeSecrets: true });
      expect(exported[0]?.settings.apiKey).toBe('resolved-copy-secret');
      expect(exported[0]?.knownModels).toEqual(knownModels);
      expect(JSON.stringify(exported)).not.toContain(
        'unrelated-environment-secret',
      );
      if (exported[0]) exported[0].settings.apiKey = 'modified';
      const exportedModel = exported[0]?.knownModels?.custom;
      if (exportedModel) exportedModel.displayName = 'Modified';
      expect(
        registry.listInstances({ includeSecrets: true })[0]?.knownModels,
      ).toEqual(knownModels);
      expect(registry.listInstances()[0]?.knownModels).toBeUndefined();
      expect(
        registry.listInstances({ includeSecrets: true })[0]?.settings.apiKey,
      ).toBe('resolved-copy-secret');
      expect(config.get().providers.azure?.settings.apiKey).toBe(
        environmentReference,
      );
      expect(registry.listInstances()[0]?.settings.apiKey).toEqual({
        configured: true,
      });
    } finally {
      await registry.close();
      await config.close();
    }
  });
  it('persists, renames and clears instance display names without rerunning settings preflight', async () => {
    const dataDirectory = await createDataDirectory();
    const config = createConfig({ logging, dataDirectory });
    await config.start();
    const preflightCreate = vi.fn(async () => ({
      ok: true as const,
      code: 'available' as const,
      value: undefined,
    }));
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [
        {
          type: 'typesafe-ai',
          usageGuidance:
            'Display-name test provider; no network operations or model discovery.',
          metadata: { displayName: 'Native', description: 'Display test' },
          createLanguageModel: () => new MockLanguageModelV4(),
          testConnection: async () => ({
            ok: true,
            code: 'available',
            value: { latencyMs: 0 },
          }),
          preflightCreate,
        },
      ],
    });
    await registry.start();
    const stored = async () =>
      JSON.parse(await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'))
        .providers.native;
    try {
      expect(
        await registry.addInstance({
          id: 'native',
          type: 'typesafe-ai',
          displayName: 'Team Native',
          settings: { apiKey: 'secret' },
        }),
      ).toMatchObject({ ok: true, value: { displayName: 'Team Native' } });
      expect(await stored()).toMatchObject({ displayName: 'Team Native' });
      expect(registry.listInstances()[0]).toMatchObject({
        displayName: 'Team Native',
        metadata: { displayName: 'Native' },
      });
      expect(preflightCreate).toHaveBeenCalledTimes(1);

      expect(
        await registry.updateInstance('native', { displayName: 'Renamed' }),
      ).toMatchObject({ ok: true, value: { displayName: 'Renamed' } });
      expect(preflightCreate).toHaveBeenCalledTimes(1);
      expect(await stored()).toEqual({
        type: 'typesafe-ai',
        displayName: 'Renamed',
        settings: { apiKey: 'secret' },
      });

      await registry.updateInstance('native', {
        settings: { apiKey: 'rotated' },
      });
      expect(preflightCreate).toHaveBeenCalledTimes(2);
      expect(await stored()).toMatchObject({
        displayName: 'Renamed',
        settings: { apiKey: 'rotated' },
      });

      const cleared = await registry.updateInstance('native', {
        displayName: null,
      });
      expect(cleared.ok && cleared.value).not.toHaveProperty('displayName');
      expect(await stored()).not.toHaveProperty('displayName');
      expect(registry.listInstances()[0]).not.toHaveProperty('displayName');
    } finally {
      await registry.close();
      await config.close();
    }
  });
  it('keeps catalog model kinds when manual metadata only overrides the display name', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
    });
    await config.start();
    const createLanguageModel =
      vi.fn<NonNullable<ProviderDefinition['createLanguageModel']>>();
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [
        {
          type: 'azure-openai',
          metadata: { displayName: 'Test', description: 'Metadata merge test' },
          usageGuidance:
            'Test provider with embedding catalog metadata and no network requests.',
          createLanguageModel,
          resolveModelMetadata: () => ({ kind: 'embedding' }),
          testConnection: async () => ({
            ok: true,
            code: 'available',
            value: { latencyMs: 0 },
          }),
        },
      ],
    });
    await registry.start();
    try {
      await registry.addInstance({
        id: 'test-provider',
        type: 'azure-openai',
        settings: { apiKey: 'test-key', resourceName: 'example' },
        knownModels: {
          'embedding-model': { displayName: 'My embedding model' },
        },
      });
      expect(
        await registry.validateModel({
          provider: { id: 'test-provider' },
          modelId: 'embedding-model',
          purpose: 'chat',
        }),
      ).toMatchObject({ status: 'invalid', code: 'invalid_configuration' });
      expect(createLanguageModel).not.toHaveBeenCalled();
    } finally {
      await registry.close();
      await config.close();
    }
  });
  it('probes unsaved and existing Azure deployments with resolved credentials without changing config', async () => {
    const dataDirectory = await createDataDirectory();
    const config = createConfig({
      logging,
      dataDirectory,
      env: { VALIDATION_KEY: 'resolved-key', EMPTY_VALIDATION_KEY: '' },
    });
    await config.start();
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [azureOpenAiProviderDefinition],
    });
    await registry.start();
    const settings = {
      apiKey: `\${env:VALIDATION_KEY}`,
      resourceName: 'example',
      apiVersion: '2025-04-01-preview',
      useDeploymentBasedUrls: true,
    };
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              message: 'private upstream details',
              code: 'DeploymentNotFound',
            },
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetch);
    try {
      const before = await readFile(
        join(dataDirectory, CONFIG_FILE_NAME),
        'utf8',
      );
      const result = await registry.validateModel({
        provider: { type: 'azure-openai', settings },
        modelId: 'exact-deployment',
        purpose: 'chat',
        providerOptions: { azure: { store: false } },
      });
      expect(result).toMatchObject({
        status: 'invalid',
        code: 'model_not_found',
      });
      expect(JSON.stringify(result)).not.toContain('private upstream');
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, request] = fetch.mock.calls[0] ?? [];
      expect(String(url)).toContain('/deployments/exact-deployment/responses');
      expect(String(url)).toContain('api-version=2025-04-01-preview');
      expect(new Headers(request?.headers).get('api-key')).toBe('resolved-key');
      expect(JSON.parse(String(request?.body))).toMatchObject({
        model: 'exact-deployment',
        store: false,
      });
      expect(
        await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
      ).toBe(before);
      expect(
        await registry.addInstance({
          id: 'azure',
          type: 'azure-openai',
          settings,
        }),
      ).toMatchObject({ ok: true });
      const persisted = await readFile(
        join(dataDirectory, CONFIG_FILE_NAME),
        'utf8',
      );
      expect(
        await registry.validateModel({
          provider: { id: 'azure' },
          modelId: 'another-deployment',
          purpose: 'memory',
        }),
      ).toMatchObject({ code: 'model_not_found' });
      expect(
        await registry.validateModel({
          provider: { id: 'azure' },
          modelId: 'another-deployment',
          purpose: 'voice.sts',
        }),
      ).toMatchObject({ status: 'unsupported' });
      expect(
        await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
      ).toBe(persisted);
      expect(
        await registry.validateModel({
          provider: { id: 'azure' },
          modelId: 'another-deployment',
          purpose: 'chat',
          providerOptions: { azure: { store: 'not-a-boolean' } },
        }),
      ).toMatchObject({ status: 'invalid', code: 'invalid_configuration' });
      for (const apiKey of ['', `\${env:EMPTY_VALIDATION_KEY}`]) {
        const result = await registry.validateModel({
          provider: { type: 'azure-openai', settings: { ...settings, apiKey } },
          modelId: 'exact-deployment',
          purpose: 'chat',
        });
        expect(result).toMatchObject({
          status: 'invalid',
          code: 'invalid_configuration',
        });
        expect(JSON.stringify(result)).not.toContain('model-validation-draft');
      }
      expect(
        await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
      ).toBe(persisted);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      await registry.close();
      await config.close();
    }
  });
  it.each([
    {
      definition: vercelAiGatewayProviderDefinition,
      modelId: 'typesafe-ai/jev',
      provider: 'gateway',
    },
    {
      definition: openRouterProviderDefinition,
      modelId: 'perplexity/pplx-decider-v1.2',
      provider: 'openrouter',
    },
    {
      definition: openRouterProviderDefinition,
      modelId: 'morph/reflex',
      provider: 'openrouter',
    },
  ])(
    'resolves persisted $modelId for evaluation but rejects generation and chat',
    async ({ definition, modelId, provider }) => {
      const config = createConfig({
        logging,
        dataDirectory: await createDataDirectory(),
      });
      await config.start();
      const registry = createProviderRegistry({
        logging,
        config,
        definitions: [definition],
      });
      await registry.start();
      try {
        expect(
          (
            await registry.addInstance({
              id: 'gateway',
              type: definition.type,
              settings: { apiKey: 'synthetic' },
            })
          ).ok,
        ).toBe(true);
        const entry = {
          providerId: 'gateway',
          modelId,
          api: 'evaluation' as const,
        };
        expect(
          (await registry.updateModelSelection({ instincts: [entry] })).ok,
        ).toBe(true);
        expect(
          registry.resolveInstinctCandidates(
            config.get().modelSelection.instincts,
          )[0],
        ).toMatchObject({
          status: 'ready',
          api: 'evaluation',
          model: { modelId, provider },
        });
        expect(
          registry.resolveInstinctCandidates([
            { ...entry, api: 'generation' },
          ])[0]?.status,
        ).toBe('unavailable');
        expect(
          (
            await registry.updateModelSelection({
              chat: [{ providerId: 'gateway', modelId }],
            })
          ).ok,
        ).toBe(false);
        expect(() => registry.getLanguageModel(entry)).toThrow();
      } finally {
        await registry.close();
        await config.close();
      }
    },
  );

  it.each(['discovered', 'manual'] as const)(
    'rejects %s Decision models at the language-model boundary',
    async (source) => {
      const config = createConfig({
        logging,
        dataDirectory: await createDataDirectory(),
      });
      await config.start();
      const createLanguageModel = vi.fn(
        openRouterProviderDefinition.createLanguageModel,
      );
      const registry = createProviderRegistry({
        logging,
        config,
        definitions: [{ ...openRouterProviderDefinition, createLanguageModel }],
      });
      await registry.start();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL) =>
          Response.json({
            data: url.searchParams.has('output_modalities')
              ? [
                  {
                    id: 'future/decision',
                    architecture: { output_modalities: ['decisions'] },
                  },
                ]
              : [],
          }),
        ),
      );
      try {
        expect(
          (
            await registry.addInstance({
              id: 'router',
              type: 'openrouter',
              settings: { apiKey: 'synthetic' },
              ...(source === 'manual' && {
                knownModels: {
                  'future/decision': { kind: 'evaluation' as const },
                },
              }),
            })
          ).ok,
        ).toBe(true);
        if (source === 'discovered')
          expect((await registry.listModels('router', true)).ok).toBe(true);
        const entry = { providerId: 'router', modelId: 'future/decision' };
        expect(registry.resolveModel(entry).kind).toBe('evaluation');
        expect(
          registry.resolveInstinctCandidates([
            { ...entry, api: 'evaluation' },
          ])[0]?.status,
        ).toBe('ready');
        expect(
          registry.resolveInstinctCandidates([
            { ...entry, api: 'generation' },
          ])[0]?.status,
        ).toBe('unavailable');
        expect(() => registry.getLanguageModel(entry)).toThrow(
          'Evaluation-only',
        );
        expect(createLanguageModel).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        await registry.close();
        await config.close();
      }
    },
  );

  it.each(['standard', 'decisions'] as const)(
    'retains cached models during partial %s catalog failures and replaces them after recovery',
    async (failedCatalog) => {
      const config = createConfig({
        logging,
        dataDirectory: await createDataDirectory(),
      });
      await config.start();
      const registry = createProviderRegistry({
        logging,
        config,
        definitions: [openRouterProviderDefinition],
      });
      await registry.start();
      let phase: 'full' | 'partial' | 'empty' | 'malformed' | 'recovered' =
        'full';
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL) => {
          const decisions = url.searchParams.has('output_modalities');
          const failing = decisions === (failedCatalog === 'decisions');
          if (phase !== 'full' && phase !== 'recovered' && failing)
            return new Response('unavailable', { status: 503 });
          if (phase === 'malformed') return Response.json({ data: null });
          const id = decisions
            ? 'future/decision'
            : phase === 'full'
              ? 'vendor/old'
              : 'vendor/new';
          return Response.json({
            data:
              phase === 'empty'
                ? []
                : [
                    {
                      id,
                      architecture: {
                        output_modalities: [decisions ? 'decisions' : 'text'],
                      },
                    },
                  ],
          });
        }),
      );
      try {
        expect(
          (
            await registry.addInstance({
              id: 'router',
              type: 'openrouter',
              settings: { apiKey: 'synthetic' },
            })
          ).ok,
        ).toBe(true);
        const ids = async (refresh = true) => {
          const result = await registry.listModels('router', refresh);
          expect(result.ok).toBe(true);
          return result.ok ? result.value.map((model) => model.modelId) : [];
        };
        expect(await ids()).toEqual(['future/decision', 'vendor/old']);
        phase = 'partial';
        const partial = await ids();
        expect(partial).toContain('vendor/old');
        expect(partial).toContain('future/decision');
        if (failedCatalog === 'decisions')
          expect(partial).toContain('vendor/new');
        phase = 'empty';
        expect(await ids()).toEqual(partial);
        expect(await ids(false)).toEqual(partial);
        phase = 'malformed';
        expect(await ids()).toEqual(partial);
        phase = 'recovered';
        expect(await ids()).toEqual(['future/decision', 'vendor/new']);
        expect(await ids(false)).toEqual(['future/decision', 'vendor/new']);
      } finally {
        vi.unstubAllGlobals();
        await registry.close();
        await config.close();
      }
    },
  );

  it('round-trips OpenRouter decision configuration through disk and local-data restart', async () => {
    const dataDirectory = await createDataDirectory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Config must preserve the environment reference on disk.
    const apiKey = '${env:OPENROUTER_TEST_KEY}';
    const env = { OPENROUTER_TEST_KEY: 'synthetic-resolved-key' };
    const entries = [
      'perplexity/pplx-decider-v1.2',
      'morph/reflex',
      'future/decision',
    ].map((modelId) => ({
      providerId: 'router',
      modelId,
      api: 'evaluation' as const,
      attemptTimeoutMs: 1500,
      providerOptions: {
        openrouter: { provider: { order: ['Synthetic'] }, session_id: 'test' },
      },
    }));
    let config = createConfig({ logging, dataDirectory, env });
    await config.start();
    let registry = createProviderRegistry({
      logging,
      config,
      definitions: [openRouterProviderDefinition],
    });
    await registry.start();
    try {
      expect(
        (
          await registry.addInstance({
            id: 'router',
            type: 'openrouter',
            settings: { apiKey },
            knownModels: { 'future/decision': { kind: 'evaluation' } },
          })
        ).ok,
      ).toBe(true);
      expect(
        (await registry.updateModelSelection({ instincts: entries })).ok,
      ).toBe(true);
      await registry.close();
      await config.close();
      const before = await readFile(configPath, 'utf8');
      expect(before).toContain(apiKey);
      expect(before).not.toContain(env.OPENROUTER_TEST_KEY);
      for (let restart = 0; restart < 2; restart++) {
        await createLocalData({
          logging,
          dataDirectory,
          klexVersion: KLEX_VERSION,
          stores: [CONFIG_STORE_DEFINITION],
        }).start();
        config = createConfig({ logging, dataDirectory, env });
        await config.start();
        registry = createProviderRegistry({
          logging,
          config,
          definitions: [openRouterProviderDefinition],
        });
        await registry.start();
        expect(config.get().modelSelection.instincts).toEqual(entries);
        expect(config.getRuntime().providers.router?.settings.apiKey).toBe(
          env.OPENROUTER_TEST_KEY,
        );
        expect(config.get().providers.router?.knownModels).toEqual({
          'future/decision': { kind: 'evaluation' },
        });
        expect(
          registry.resolveInstinctCandidates(
            config.get().modelSelection.instincts,
          ),
        ).toMatchObject(
          entries.map((entry) => ({
            status: 'ready',
            api: 'evaluation',
            entry,
            model: { provider: 'openrouter', modelId: entry.modelId },
          })),
        );
        expect(
          registry.resolveInstinctCandidates(
            entries.map((entry) => ({ ...entry, api: 'generation' })),
          ),
        ).toMatchObject(entries.map(() => ({ status: 'unavailable' })));
        expect(await readFile(configPath, 'utf8')).toBe(before);
        await registry.close();
        await config.close();
      }
    } finally {
      await registry.close();
      await config.close();
    }
  });

  it('resolves an evaluation-only provider from one settings snapshot and rejects language use', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
    });
    await config.start();
    const factory = vi.fn((instance, modelId) => ({
      specificationVersion: 'v4' as const,
      provider: 'typesafe',
      modelId,
      supportedQuestionTypes: ['boolean' as const],
      doEvaluate: async () => ({
        answers: {},
        warnings: [],
        response: { headers: { snapshot: instance.settings.apiKey } },
      }),
    }));
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [
        {
          type: 'typesafe-ai',
          usageGuidance:
            'Native evaluation-only test provider; no language API or automatic network operations.',
          metadata: { displayName: 'Native', description: 'Evaluation test' },
          createEvaluationModel: factory,
          resolveModelMetadata: () => ({ kind: 'evaluation' }),
          testConnection: async () => ({
            ok: true,
            code: 'available',
            value: { latencyMs: 0 },
          }),
        },
      ],
    });
    await registry.start();
    await registry.addInstance({
      id: 'native',
      type: 'typesafe-ai',
      settings: { apiKey: 'before' },
    });
    const entry = {
      providerId: 'native',
      modelId: 'test',
      api: 'evaluation' as const,
    };
    expect(
      (await registry.updateModelSelection({ instincts: [entry] })).ok,
    ).toBe(true);
    expect(
      (await registry.updateModelSelection({ instincts: [entry, entry] })).ok,
    ).toBe(false);
    expect((await registry.updateModelSelection({ chat: [entry] })).ok).toBe(
      false,
    );
    const candidate = registry.resolveInstinctCandidates([entry])[0];
    await registry.updateInstance('native', { settings: { apiKey: 'after' } });
    expect(candidate?.status).toBe('ready');
    expect(factory.mock.calls.at(-1)?.[0].settings.apiKey).toBe('before');
    expect(() => registry.getLanguageModel(entry)).toThrow(
      'does not support generation',
    );
    await registry.close();
    await config.close();
  });
  it('reads current identity and soul, refreshes personalized caches, and uses configured chat for Live', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
    });
    await config.start();
    let soul: string | null = 'Help organize projects.';
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            type: 'text',
            text: "Hi, I'm Integration Agent, your Klex bot. I help organize projects.",
          },
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      }),
    });
    const getVoicePreview = vi.fn<
      NonNullable<ProviderDefinition['getVoicePreview']>
    >(async (_instance, modelId, voiceId, signal, context) => {
      expect(context).toBeDefined();
      if (modelId.startsWith('gpt-live-') && context?.generateIntroduction) {
        expect(
          await context.generateIntroduction(
            voicePreviewInstructions(context, voiceId),
            signal,
          ),
        ).toContain('Integration Agent');
      }
      return {
        ok: true,
        code: 'available',
        value: {
          audio: new Uint8Array(48),
          mimeType: 'audio/wav',
          sourceModelId: modelId,
          mode: 'live',
        },
      };
    });
    const registry = createProviderRegistry({
      logging,
      config,
      getSoul: () => soul,
      definitions: [
        {
          type: 'openai',
          usageGuidance:
            'Use this injected provider to verify personalized preview generation.',
          metadata: {
            displayName: 'Preview Test',
            description: 'Preview Test',
          },
          createLanguageModel: () => model,
          resolveModelMetadata: (modelId) => ({
            kind: modelId === 'chat' ? 'language' : 'speech-to-speech',
            capabilities: modelId === 'chat' ? {} : { voice: { sts: true } },
          }),
          testConnection: async () => ({
            ok: true,
            code: 'available',
            value: { latencyMs: 0 },
          }),
          listVoices: async () => ({
            ok: true,
            code: 'available',
            value: {
              voices: [
                {
                  voiceId: 'cedar',
                  displayName: 'Cedar',
                  isPreviewAvailable: true,
                },
              ],
            },
          }),
          getVoicePreview,
        },
      ],
    });
    await registry.start();
    try {
      await config.writeProviderInstance('voice', {
        type: 'openai',
        settings: { apiKey: 'voice-key' },
      });
      await config.writeProviderInstance('chat', {
        type: 'openai',
        settings: { apiKey: 'chat-key' },
      });
      await config.mutate((value) => ({
        ...value,
        modelSelection: {
          ...value.modelSelection,
          chat: [
            {
              providerId: 'chat',
              modelId: 'chat',
              providerOptions: { openai: { reasoningEffort: 'low' } },
            },
          ],
        },
      }));
      for (let index = 0; index < 2; index++) {
        expect(
          (await registry.getVoicePreview('voice', 'gpt-realtime', 'cedar')).ok,
        ).toBe(true);
      }
      expect(getVoicePreview).toHaveBeenCalledTimes(1);
      expect(getVoicePreview.mock.calls[0]?.[4]).toMatchObject({
        name: 'Integration Agent',
        soul: 'Help organize projects.',
      });
      expect(
        getVoicePreview.mock.calls[0]?.[4]?.generateIntroduction,
      ).toBeUndefined();
      soul = 'Help plan the week.';
      await registry.getVoicePreview('voice', 'gpt-realtime', 'cedar');
      expect(getVoicePreview).toHaveBeenCalledTimes(2);
      expect(getVoicePreview.mock.calls[1]?.[4]?.soul).toBe(soul);
      await config.mutate((value) => ({ ...value, officialName: 'Ada' }));
      await registry.getVoicePreview('voice', 'gpt-realtime', 'cedar');
      expect(getVoicePreview).toHaveBeenCalledTimes(3);
      expect(getVoicePreview.mock.calls[2]?.[4]?.name).toBe('Ada');
      soul = null;
      await registry.getVoicePreview('voice', 'gpt-realtime', 'cedar');
      expect(getVoicePreview.mock.calls[3]?.[4]?.soul).toBeNull();
      expect(
        (await registry.getVoicePreview('voice', 'gpt-live-1', 'cedar')).ok,
      ).toBe(true);
      expect(
        (await registry.getVoicePreview('voice', 'gpt-live-1', 'cedar')).ok,
      ).toBe(true);
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(model.doGenerateCalls[0]?.tools).toBeUndefined();
      expect(model.doGenerateCalls[0]?.providerOptions).toMatchObject({
        openai: { reasoningEffort: 'low' },
      });
      expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain('Ada');
      await config.writeProviderInstance('chat', {
        type: 'openai',
        settings: { apiKey: 'new-chat-key' },
      });
      await registry.getVoicePreview('voice', 'gpt-live-1', 'cedar');
      expect(model.doGenerateCalls).toHaveLength(2);

      // Chat credentials are a dependency even when speech settings are unchanged.
      await config.writeProviderInstance('chat', {
        type: 'openai',
        settings: { apiKey: 'pending-chat-key' },
      });
      const originalGenerate = model.doGenerate.bind(model);
      let started!: () => void;
      const generationStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let upstream: AbortSignal | undefined;
      const spy = vi
        .spyOn(model, 'doGenerate')
        .mockImplementationOnce(async (options) => {
          upstream = options.abortSignal;
          started();
          await gate;
          return originalGenerate(options);
        });
      const pending = registry.getVoicePreview('voice', 'gpt-live-1', 'cedar');
      await generationStarted;
      await config.mutate((value) => ({
        ...value,
        officialName: 'Ada Updated',
      }));
      expect(upstream?.aborted).toBe(false);
      await config.writeProviderInstance('chat', {
        type: 'openai',
        settings: { apiKey: 'latest-chat-key' },
      });
      expect(upstream?.aborted).toBe(true);
      expect((await pending).ok).toBe(false);
      release();
      await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(3));
      spy.mockRestore();
      expect(
        (await registry.getVoicePreview('voice', 'gpt-live-1', 'cedar')).ok,
      ).toBe(true);
      expect(model.doGenerateCalls).toHaveLength(4);
    } finally {
      await registry.close();
      await config.close();
    }
  });

  it('supplies the chat introduction to Klex Cloud gpt-live previews only', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
    });
    await config.start();
    const getVoicePreview = vi.fn<
      NonNullable<ProviderDefinition['getVoicePreview']>
    >(async (_instance, modelId) => ({
      ok: true,
      code: 'available',
      value: {
        audio: new Uint8Array(48),
        mimeType: 'audio/wav',
        sourceModelId: modelId,
        mode: 'live',
      },
    }));
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [
        {
          ...klexCloudProviderDefinition,
          listVoices: async () => ({
            ok: true,
            code: 'available',
            value: {
              voices: [
                {
                  voiceId: 'marin',
                  displayName: 'Marin',
                  isPreviewAvailable: true,
                },
              ],
            },
          }),
          getVoicePreview,
        },
      ],
    });
    await registry.start();
    try {
      await config.writeProviderInstance('stagewise-managed-cloud', {
        type: 'klex-cloud',
        settings: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'sk_sw_synthetic',
          protocols: { 'vendor/voice': 'responses' },
        },
      });
      await config.mutate((value) => ({
        ...value,
        modelSelection: {
          ...value.modelSelection,
          chat: [
            { providerId: 'stagewise-managed-cloud', modelId: 'gpt-6-luna' },
          ],
        },
      }));
      for (const modelId of ['gpt-live-1', 'vendor/voice'])
        expect(
          (
            await registry.getVoicePreview(
              'stagewise-managed-cloud',
              modelId,
              'marin',
            )
          ).ok,
        ).toBe(true);
      expect(
        getVoicePreview.mock.calls[0]?.[4]?.generateIntroduction,
      ).toBeTypeOf('function');
      expect(
        getVoicePreview.mock.calls[1]?.[4]?.generateIntroduction,
      ).toBeUndefined();
    } finally {
      await registry.close();
      await config.close();
    }
  });

  it.each(['gpt-live-1', 'gpt-live-1.1'])(
    'resolves a saved %s realtime selection unchanged',
    async (modelId) => {
      const config = createConfig({
        logging,
        dataDirectory: await createDataDirectory(),
      });
      await config.start();
      const registry = createProviderRegistry({
        logging,
        config,
        definitions: [openAiProviderDefinition],
      });
      await registry.start();
      try {
        await config.writeProviderInstance('openai-voice', {
          type: 'openai',
          settings: { apiKey: 'sk-synthetic' },
        });
        await config.mutate((value) => ({
          ...value,
          modelSelection: {
            ...value.modelSelection,
            voice: {
              ...value.modelSelection.voice,
              sts: [{ providerId: 'openai-voice', modelId }],
            },
          },
        }));
        expect(registry.resolveRealtimeProvider()).toMatchObject({
          kind: 'openai-live',
          model: {
            modelId,
            displayName:
              modelId === 'gpt-live-1.1' ? 'GPT-Live-1.1' : 'GPT-Live-1',
          },
          config: { modelId },
        });
      } finally {
        await registry.close();
        await config.close();
      }
    },
  );

  it('lists bare gpt-live-1.1 and gpt-live-1 for the managed Klex Cloud provider over the admin API', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
    });
    await config.start();
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [klexCloudProviderDefinition],
    });
    await registry.start();
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        object: 'list',
        data: [
          'gpt-6-luna',
          'gpt-live-1',
          'gpt-live-1.1',
          'openai/gpt-live-1.1',
        ].map((id) => ({ id, object: 'model', owned_by: 'stagewise' })),
      }),
    );
    vi.stubGlobal('fetch', fetch);
    try {
      await config.writeProviderInstance('stagewise-managed-cloud', {
        type: 'klex-cloud',
        settings: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'sk_sw_synthetic',
        },
      });
      const app = setupTestApp((app) =>
        app.openapi(
          getProviderModelsRoute,
          getProviderModels({
            logger: logging.child(),
            providerRegistry: registry,
          }),
        ),
      );
      const response = await app.request(
        '/v1/providers/stagewise-managed-cloud/models?refresh=true',
      );
      expect(response.status).toBe(200);
      const { models } = (await response.json()) as {
        models: { modelId: string; kind?: string; displayName?: string }[];
      };
      expect(models.map(({ modelId }) => modelId).sort()).toEqual([
        'gpt-6-luna',
        'gpt-live-1',
        'gpt-live-1.1',
        'openai/gpt-live-1.1',
      ]);
      expect(
        models.find(({ modelId }) => modelId === 'gpt-live-1.1'),
      ).toMatchObject({
        kind: 'speech-to-speech',
        displayName: 'GPT-Live-1.1',
      });
      expect(
        models.find(({ modelId }) => modelId === 'gpt-live-1'),
      ).toMatchObject({ kind: 'speech-to-speech', displayName: 'GPT-Live-1' });
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        'https://gateway.example/v1/models',
      );
    } finally {
      vi.unstubAllGlobals();
      await registry.close();
      await config.close();
    }
  });

  it('validates new choices atomically and retains unchanged choices offline without previewing', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
    });
    await config.start();
    const listVoices = vi.fn<NonNullable<ProviderDefinition['listVoices']>>(
      async () => ({
        ok: true,
        code: 'available',
        value: {
          voices: [
            {
              voiceId: 'cedar',
              displayName: 'Cedar',
              isPreviewAvailable: true,
            },
          ],
        },
      }),
    );
    const getVoicePreview = vi.fn();
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [
        {
          type: 'openai',
          usageGuidance:
            'Use this test provider for speech-to-speech models with a supported voice catalog.',
          metadata: { displayName: 'Test', description: 'Test' },
          createLanguageModel: () => ({}) as LanguageModelV4,
          testConnection: async () => ({
            ok: true,
            code: 'available',
            value: { latencyMs: 0 },
          }),
          resolveModelMetadata: () => ({
            kind: 'speech-to-speech',
            capabilities: { voice: { sts: true } },
          }),
          listVoices,
          getVoicePreview,
        },
      ],
    });
    await registry.start();
    await config.writeProviderInstance('voice', {
      type: 'openai',
      settings: { apiKey: 'key' },
    });
    const reference = { providerId: 'voice', modelId: 'gpt-realtime' };
    const voice = {
      sts: [{ ...reference, voiceId: 'cedar' }],
    };
    expect(await registry.updateModelSelection({ voice })).toMatchObject({
      ok: true,
    });
    expect(registry.resolveRealtimeProvider()?.config).toMatchObject({
      voiceId: 'cedar',
    });
    expect(listVoices).toHaveBeenCalledTimes(1);
    listVoices.mockResolvedValueOnce({
      ok: true,
      code: 'available',
      value: {
        voices: [
          { voiceId: 'cedar', displayName: 'Cedar', isPreviewAvailable: false },
        ],
      },
    });
    await registry.listVoices('voice', reference.modelId, true);
    expect(
      await registry.getVoicePreview('voice', reference.modelId, 'cedar'),
    ).toMatchObject({
      ok: false,
      code: 'unsupported_operation',
    });
    listVoices.mockResolvedValueOnce({
      ok: true,
      code: 'available',
      value: { voices: [] },
    });
    await registry.listVoices('voice', reference.modelId, true);
    expect(
      await registry.getVoicePreview('voice', reference.modelId, 'cedar'),
    ).toMatchObject({
      ok: false,
      code: 'invalid_configuration',
    });
    listVoices.mockResolvedValue({
      ok: false,
      code: 'discovery_failed',
      message: 'Offline',
    });
    expect(await registry.updateModelSelection({ voice })).toMatchObject({
      ok: true,
    });
    expect(listVoices).toHaveBeenCalledTimes(3);
    const before = config.get();
    expect(
      await registry.updateModelSelection({
        chat: [],
        voice: { ...voice, sts: [{ ...reference, voiceId: 'unknown' }] },
      }),
    ).toMatchObject({ ok: false, code: 'invalid_configuration' });
    expect(config.get()).toEqual(before);
    expect(getVoicePreview).not.toHaveBeenCalled();
    expect(
      await registry.updateModelSelection({
        voice: { ...voice, sts: [reference] },
      }),
    ).toMatchObject({ ok: true });
    expect(registry.resolveRealtimeProvider()?.config).not.toHaveProperty(
      'voiceId',
    );
    await registry.close();
    await config.close();
  });
  it('runs the provider lifecycle across config, discovery, and runtime resolution', async () => {
    const discoverModels = vi.fn(async () => ({
      ok: true as const,
      code: 'available' as const,
      value: [
        { modelId: 'autodetected-only' },
        { modelId: 'vendor:model:v2', displayName: 'Discovered model' },
      ],
    }));
    const createLanguageModel = vi.fn<
      NonNullable<ProviderDefinition['createLanguageModel']>
    >(
      (instance, modelId) =>
        ({ providerId: instance.id, modelId }) as unknown as LanguageModelV4,
    );
    const definition: ProviderDefinition = {
      type: 'openrouter',
      usageGuidance:
        'Use this provider only for integrated registry lifecycle tests; use production provider definitions for real model traffic.',
      metadata: {
        displayName: 'Integration Provider',
        description: 'Exercises the complete provider lifecycle.',
      },
      preflightCreate: async (settings) =>
        settings.apiKey === 'blocked'
          ? {
              ok: false,
              code: 'authentication_required',
              message: 'Authentication failed',
              remediation: 'Provide a valid API key.',
            }
          : { ok: true, code: 'available', value: undefined },
      createLanguageModel,
      discoverModels,
      resolveModelMetadata: (modelId) =>
        modelId === 'vendor:model:v2'
          ? {
              kind: 'language',
              contextSize: 128_000,
              capabilities: { input: { image: { maxBytes: 10_000_000 } } },
              provenance: [{ source: 'provider-exact' }],
            }
          : modelId === 'catalog-only'
            ? {
                kind: 'language',
                contextSize: 64_000,
                provenance: [{ source: 'provider-exact' }],
              }
            : modelId === 'future-family'
              ? {
                  kind: 'language',
                  capabilities: { input: { image: {} } },
                  provenance: [{ source: 'provider-family' }],
                }
              : undefined,
      testConnection: async (instance) => ({
        ok: true,
        code: 'available',
        value: { latencyMs: 17, target: String(instance.settings.appName) },
      }),
    };
    const headersDefinition: ProviderDefinition = {
      type: 'chat-completions',
      usageGuidance:
        'Use this provider only to verify embedded environment references in secret header maps.',
      metadata: {
        displayName: 'Header Integration Provider',
        description: 'Exercises secret header persistence.',
      },
      createLanguageModel,
      testConnection: async () => ({
        ok: true,
        code: 'available',
        value: { latencyMs: 0 },
      }),
    };

    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
      env: { PRIMARY_KEY: 'primary', SECONDARY_KEY: 'secondary' },
    });
    await config.start();
    const registry = createProviderRegistry({
      logging,
      definitions: [definition, headersDefinition],
      config,
    });
    await registry.start();

    await expect(
      registry.preflightCreate('openrouter', { apiKey: 'blocked' }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'authentication_required',
      remediation: 'Provide a valid API key.',
    });
    await expect(
      registry.preflightCreate('openrouter', { apiKey: 'secret' }),
    ).resolves.toMatchObject({ ok: true });

    await expect(
      registry.addInstance({
        id: 'literal-secret',
        type: 'openrouter',
        settings: { apiKey: 'direct-api-key' },
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: { settings: { apiKey: { configured: true } } },
    });
    expect(config.get().providers['literal-secret']?.settings.apiKey).toBe(
      'direct-api-key',
    );
    await expect(
      registry.updateInstance('literal-secret', {
        settings: { apiKey: 'updated-direct-api-key' },
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: { settings: { apiKey: { configured: true } } },
    });
    expect(config.get().providers['literal-secret']?.settings.apiKey).toBe(
      'updated-direct-api-key',
    );
    await expect(
      registry.removeInstance('literal-secret'),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      registry.addInstance({
        id: 'embedded-header-secret',
        type: 'chat-completions',
        settings: {
          baseUrl: 'https://example.test/v1',
          headers: {
            Authorization: `Bearer \${env:PRIMARY_KEY}`,
            'X-Region': `\${env:SECONDARY_KEY}`,
          },
        },
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      registry.updateInstance('embedded-header-secret', {
        settings: { headers: { Authorization: null } },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(
      config.get().providers['embedded-header-secret']?.settings.headers,
    ).toEqual({ 'X-Region': `\${env:SECONDARY_KEY}` });
    await expect(
      registry.removeInstance('embedded-header-secret'),
    ).resolves.toMatchObject({ ok: true });

    const concurrentAdds = await Promise.all(
      ['provider-primary', 'provider-secondary'].map((id, index) =>
        registry.addInstance({
          id,
          type: 'openrouter',
          settings: {
            apiKey: `\${env:${index === 0 ? 'PRIMARY_KEY' : 'SECONDARY_KEY'}}`,
            appName: id,
          },
        }),
      ),
    );
    expect(concurrentAdds).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ]);
    expect(registry.listInstances()).toHaveLength(2);
    expect(registry.listInstances()[0]?.settings.apiKey).toEqual({
      configured: true,
    });

    await expect(
      registry.updateInstance('provider-primary', {
        settings: { appName: 'updated-region' },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(config.get().providers['provider-primary']?.settings).toEqual({
      apiKey: `\${env:PRIMARY_KEY}`,
      appName: 'updated-region',
    });
    await expect(
      registry.updateInstance('provider-primary', {
        settings: { appName: null },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(config.get().providers['provider-primary']?.settings).toEqual({
      apiKey: `\${env:PRIMARY_KEY}`,
    });
    await registry.updateInstance('provider-primary', {
      settings: { appName: 'updated-region' },
    });

    await registry.listModels('provider-primary');
    await registry.listModels('provider-primary');
    expect(discoverModels).toHaveBeenCalledTimes(1);
    await expect(
      registry.updateModelSelection({
        chat: [
          { providerId: 'provider-primary', modelId: 'autodetected-only' },
        ],
      }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });
    await expect(
      registry.updateModelSelection({
        chat: [
          { providerId: 'provider-primary', modelId: 'autodetected-only' },
          { providerId: 'provider-primary', modelId: 'unknown-model' },
        ],
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: { warnings: [{ modelId: 'unknown-model' }] },
    });
    await expect(
      registry.updateModelSelection({
        chat: [
          { providerId: 'provider-primary', modelId: 'unknown-model' },
          { providerId: 'provider-primary', modelId: 'autodetected-only' },
        ],
      }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });
    await expect(
      registry.addKnownModel('provider-primary', 'vendor:model:v2', {
        displayName: 'Manual override',
        contextSize: 32_000,
        capabilities: { input: { audio: {} } },
      }),
    ).resolves.toMatchObject({ ok: true });
    const models = await registry.listModels('provider-primary');
    expect(models).toMatchObject({
      ok: true,
      value: [
        {
          modelId: 'autodetected-only',
          source: 'discovered',
          provenance: [{ source: 'discovered' }],
        },
        {
          modelId: 'vendor:model:v2',
          displayName: 'Manual override',
          contextSize: 32_000,
          kind: 'language',
          capabilities: {
            input: { audio: {}, image: { maxBytes: 10_000_000 } },
          },
          source: 'merged',
          provenance: [
            { source: 'provider-exact' },
            { source: 'discovered' },
            { source: 'user' },
          ],
        },
      ],
    });
    expect(discoverModels).toHaveBeenCalledTimes(2);

    await expect(
      registry.updateModelSelection({
        chat: [{ providerId: 'provider-primary', modelId: 'catalog-only' }],
      }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });
    await expect(
      registry.updateModelSelection({
        chat: [{ providerId: 'provider-primary', modelId: 'future-family' }],
      }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });
    await expect(
      registry.updateModelSelection({
        chat: [{ providerId: 'provider-primary', modelId: 'missing-metadata' }],
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        warnings: [
          {
            modelId: 'missing-metadata',
            message: expect.stringContaining(
              "Capabilities for model 'missing-metadata' could not be determined",
            ),
          },
        ],
      },
    });
    expect(config.get().modelSelection.chat).toEqual([
      { providerId: 'provider-primary', modelId: 'missing-metadata' },
    ]);
    const missingMetadata = {
      providerId: 'provider-primary',
      modelId: 'missing-metadata',
    };
    expect(() => registry.resolveModelInfo(missingMetadata)).not.toThrow();
    expect(() => registry.getLanguageModel(missingMetadata)).not.toThrow();

    const selection = {
      providerId: 'provider-primary',
      modelId: 'vendor:model:v2',
    };
    await expect(
      registry.updateModelSelection({ chat: [selection] }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });
    await expect(
      registry.updateModelSelection({ consult: [selection] }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });
    expect(config.get().modelSelection.consult).toEqual([selection]);
    await expect(
      registry.updateModelSelection({
        instincts: [{ ...selection, api: 'generation' }],
      }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });
    expect(config.getModelSelection('instincts')).toEqual([
      { ...selection, api: 'generation' },
    ]);
    await expect(
      registry.updateModelSelection({
        voice: { sts: [selection] },
      }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'invalid_configuration',
    });
    expect(config.get().modelSelection.voice.sts).toEqual([]);
    expect(registry.resolveModelInfo(selection)).toMatchObject({
      contextSize: 32_000,
      inputCapabilities: {
        audio: {},
        image: { maxBytes: 10_000_000 },
      },
    });
    const runtimeModel = registry.getLanguageModel(selection);
    expect(runtimeModel).toMatchObject({
      providerId: 'provider-primary',
      modelId: 'vendor:model:v2',
    });
    expect(createLanguageModel).toHaveBeenCalledTimes(2);
    expect(createLanguageModel).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'provider-primary' }),
      'vendor:model:v2',
      {
        credential: expect.any(Function),
        discoveredModel: expect.any(Function),
        invalidate: expect.any(Function),
      },
    );
    const context = createLanguageModel.mock.calls[1]?.[2];
    if (!context) throw new Error('Expected provider runtime context');
    await expect(context.credential()).resolves.toBeUndefined();
    await expect(context.invalidate()).resolves.toBeUndefined();
    // Model-selection writes invalidated the earlier discovery snapshot.
    expect(context.discoveredModel?.('vendor:model:v2')).toBeUndefined();
    expect(context.discoveredModel?.('missing-metadata')).toBeUndefined();

    await expect(registry.testConnection('provider-primary')).resolves.toEqual({
      ok: true,
      code: 'available',
      value: { latencyMs: 17, target: 'updated-region' },
    });
    await expect(
      registry.removeInstance('provider-primary'),
    ).resolves.toMatchObject({ ok: false, code: 'referential_integrity' });
    await registry.updateModelSelection({ chat: [] });
    await expect(
      registry.removeInstance('provider-primary'),
    ).resolves.toMatchObject({ ok: false, code: 'referential_integrity' });
    await registry.updateModelSelection({ consult: [] });
    await expect(
      registry.removeInstance('provider-primary'),
    ).resolves.toMatchObject({ ok: false, code: 'referential_integrity' });
    await registry.updateModelSelection({ instincts: [] });
    await expect(
      registry.removeInstance('provider-primary'),
    ).resolves.toMatchObject({ ok: true });
    expect(config.get().providers['provider-primary']).toBeUndefined();
    expect(config.get().providers['provider-secondary']).toBeDefined();

    await registry.close();
    await config.close();
  });

  it('carries merged non-secret realtime model metadata without exposing credentials', async () => {
    const definition: ProviderDefinition = {
      type: 'openai',
      usageGuidance:
        'Use this provider only to verify realtime model metadata resolution; use the production OpenAI definition for real traffic.',
      metadata: {
        displayName: 'Realtime Integration Provider',
        description: 'Exercises realtime provider metadata resolution.',
      },
      createLanguageModel: (instance, modelId) =>
        ({ providerId: instance.id, modelId }) as unknown as LanguageModelV4,
      // Maintained metadata is richer than the persisted configuration and must win.
      resolveModelMetadata: (modelId) =>
        modelId === 'gpt-realtime'
          ? {
              kind: 'language',
              displayName: 'Maintained Realtime',
              contextSize: 32_000,
              capabilities: {
                voice: { sts: true },
                input: { audio: { mediaTypes: ['audio/pcm'] } },
              },
              provenance: [{ source: 'provider-exact' }],
            }
          : undefined,
      testConnection: async () => ({
        ok: true,
        code: 'available',
        value: { latencyMs: 1 },
      }),
    };

    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(),
      env: { REALTIME_KEY: 'sk-realtime' },
    });
    await config.start();
    const registry = createProviderRegistry({
      logging,
      definitions: [definition],
      config,
    });
    await registry.start();

    expect(registry.resolveRealtimeProvider()).toBeUndefined();

    await expect(
      registry.addInstance({
        id: 'openai-voice',
        type: 'openai',
        settings: { apiKey: `\${env:REALTIME_KEY}` },
      }),
    ).resolves.toMatchObject({ ok: true });
    const selection = { providerId: 'openai-voice', modelId: 'gpt-realtime' };
    await expect(
      registry.updateModelSelection({
        voice: { sts: [selection] },
      }),
    ).resolves.toMatchObject({ ok: true, value: { warnings: [] } });

    const resolved = registry.resolveRealtimeProvider();

    expect(resolved).toMatchObject({
      kind: 'openai-realtime',
      model: {
        modelId: 'gpt-realtime',
        displayName: 'Maintained Realtime',
        contextSize: 32_000,
        inputCapabilities: { audio: { mediaTypes: ['audio/pcm'] } },
      },
      config: {
        modelId: 'gpt-realtime',
        apiKey: 'sk-realtime',
        websocketUrl: expect.stringContaining('gpt-realtime'),
      },
    });
    expect(Object.keys(resolved?.model ?? {}).sort()).toEqual(
      ['modelId', 'displayName', 'contextSize', 'inputCapabilities'].sort(),
    );

    await registry.close();
    await config.close();
  });
});
