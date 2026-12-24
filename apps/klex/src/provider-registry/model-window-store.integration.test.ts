import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import {
  CONFIG_FILE_NAME,
  CONFIG_STORE_DEFINITION,
  createConfig,
} from '@/config';
import { completeV4StoredConfig } from '@/config/config.test-fixtures';
import { createLocalData } from '@/local-data';
import { KLEX_LOCAL_DATA_STORES } from '@/local-data-registry';
import { KLEX_VERSION } from '@/release';

import {
  PROVIDER_MODEL_WINDOWS_STORE_DEFINITION,
  ProviderModelWindowStore,
} from './model-window-store';
import {
  createProviderRegistry,
  type ProviderDefinition,
  type ProviderModel,
} from './provider-registry';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

const warnings: string[] = [];
const logger = {
  error: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  warn: (_fields: unknown, message: string) => {
    warnings.push(message);
  },
} as unknown as ModuleLogger;
const logging = { child: () => logger } as unknown as RootLogger;

async function dataDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'klex-model-windows-'));
  directories.push(path);
  await writeFile(
    join(path, CONFIG_FILE_NAME),
    JSON.stringify({
      configVersion: 2,
      officialName: 'Model Window Agent',
      providers: {},
      modelSelection: completeV4StoredConfig.modelSelection,
      mcpServers: {},
    }),
  );
  return path;
}

async function startLocalData(path: string): Promise<void> {
  await createLocalData({
    logging,
    dataDirectory: path,
    klexVersion: KLEX_VERSION,
    stores: [CONFIG_STORE_DEFINITION, PROVIDER_MODEL_WINDOWS_STORE_DEFINITION],
  }).start();
}

const storePath = (path: string) =>
  join(path, PROVIDER_MODEL_WINDOWS_STORE_DEFINITION.relativePath);

function definition(
  models: () => readonly ProviderModel[],
  type: ProviderDefinition['type'],
): ProviderDefinition {
  return {
    type,
    usageGuidance:
      'Use this provider only in model window store tests; production traffic uses real provider definitions.',
    metadata: {
      displayName: 'Model Window Provider',
      description: 'Serves a scripted model list.',
    },
    createLanguageModel: () => {
      throw new Error('not used');
    },
    discoverModels: async () => ({
      ok: true,
      code: 'available',
      value: models(),
    }),
    testConnection: async () => ({
      ok: true,
      code: 'available',
      value: { latencyMs: 0 },
    }),
  };
}

/** One process lifetime: local-data startup, config, store and registry. */
async function boot(
  path: string,
  models: () => readonly ProviderModel[],
  settings: Record<string, unknown> = { apiKey: 'key-1' },
  type: ProviderDefinition['type'] = 'openrouter',
) {
  await startLocalData(path);
  const config = createConfig({ logging, dataDirectory: path, env: {} });
  await config.start();
  const store = new ProviderModelWindowStore(storePath(path), logger);
  const registry = createProviderRegistry({
    logging,
    config,
    definitions: [definition(models, type)],
    modelWindows: store,
  });
  await registry.start();
  if (!config.get().providers.router) {
    expect(
      await registry.addInstance({ id: 'router', type, settings }),
    ).toMatchObject({ ok: true });
  } else if (
    JSON.stringify(config.get().providers.router?.settings) !==
    JSON.stringify(settings)
  ) {
    expect(await registry.updateInstance('router', { settings })).toMatchObject(
      { ok: true },
    );
  }
  return {
    registry,
    store,
    async close() {
      await registry.close();
      await store.flush();
      await config.close();
    },
  };
}

const ref = { providerId: 'router', modelId: 'qwen/qwen3-14b' };
const qwen = [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }];

describe('learned windows survive a restart (step 4)', () => {
  it('is registered with the other local data stores', () => {
    expect(KLEX_LOCAL_DATA_STORES).toContain(
      PROVIDER_MODEL_WINDOWS_STORE_DEFINITION,
    );
  });

  it('knows a learned window after a restart, before any new model list (T5)', async () => {
    const path = await dataDirectory();
    const first = await boot(path, () => qwen);
    await first.registry.listModels('router');
    await first.close();

    const second = await boot(path, () => {
      throw new Error('the list must not be needed after a restart');
    });
    expect(second.registry.resolveModel(ref)).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'saved',
    });
    await second.close();
  });

  it('keeps the saved window when only the API key changes', async () => {
    const path = await dataDirectory();
    const first = await boot(path, () => qwen);
    await first.registry.listModels('router');
    await first.close();

    const second = await boot(path, () => [], { apiKey: 'key-2' });
    expect(second.registry.resolveModel(ref)).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'saved',
    });
    await second.close();
  });

  it('writes no secret into the file', async () => {
    const path = await dataDirectory();
    const first = await boot(path, () => qwen, { apiKey: 'sk-secret-value' });
    await first.registry.listModels('router');
    await first.close();

    const text = await readFile(storePath(path), 'utf8');
    expect(text).toContain('40960');
    expect(text).not.toContain('sk-secret-value');
  });

  it('shows the saved window in the model list when the list has none', async () => {
    const path = await dataDirectory();
    const first = await boot(path, () => qwen);
    await first.registry.listModels('router');
    await first.close();

    const second = await boot(path, () => [{ modelId: 'qwen/qwen3-14b' }]);
    const listed = await second.registry.listModels('router');
    expect(listed.ok && listed.value[0]).toMatchObject({
      modelId: 'qwen/qwen3-14b',
      contextSize: 40_960,
      contextSizeSource: 'saved',
    });
    await second.close();
  });

  it('lets a fresh list win over the saved window', async () => {
    const path = await dataDirectory();
    const first = await boot(path, () => qwen);
    await first.registry.listModels('router');
    await first.close();

    const second = await boot(path, () => [
      { modelId: 'qwen/qwen3-14b', contextSize: 32_768 },
    ]);
    await second.registry.listModels('router');
    expect(second.registry.resolveModel(ref)).toMatchObject({
      contextSize: 32_768,
      contextSizeSource: 'discovered',
    });
    await second.close();
  });
});

describe('the saved-windows file (O30-O36)', () => {
  it('starts with no file and no error (O30)', async () => {
    const path = await dataDirectory();
    const started = await boot(path, () => []);
    expect(started.registry.resolveModel(ref)).toMatchObject({
      contextSizeSource: 'default',
    });
    await started.close();
  });

  it('stops startup on a broken file and leaves its bytes alone, like every other store (O31)', async () => {
    const path = await dataDirectory();
    await mkdir(dirname(storePath(path)), { recursive: true });
    await writeFile(storePath(path), '{ not json');

    await expect(startLocalData(path)).rejects.toThrow(
      /provider-model-windows/,
    );
    expect(await readFile(storePath(path), 'utf8')).toBe('{ not json');
  });

  it('leaves a file from a newer schema unchanged (O32)', async () => {
    const path = await dataDirectory();
    await mkdir(dirname(storePath(path)), { recursive: true });
    const newer = JSON.stringify({
      endpoints: {},
      _klex: {
        store: 'provider-model-windows',
        schemaVersion: 2,
        compatibilityVersion: 2,
        minimumKlexVersion: '99.0.0',
        writtenByKlexVersion: '99.0.0',
      },
    });
    await writeFile(storePath(path), newer);

    await expect(startLocalData(path)).rejects.toThrow();
    expect(await readFile(storePath(path), 'utf8')).toBe(newer);
  });

  it('does not use a window saved for another endpoint (O33)', async () => {
    const path = await dataDirectory();
    const first = await boot(
      path,
      () => qwen,
      { apiKey: 'key-1', baseUrl: 'https://one.example/v1' },
      'chat-completions',
    );
    await first.registry.listModels('router');
    await first.close();

    const second = await boot(
      path,
      () => [],
      { apiKey: 'key-1', baseUrl: 'https://two.example/v1' },
      'chat-completions',
    );
    expect(second.registry.resolveModel(ref)).toMatchObject({
      contextSize: 200_000,
      contextSizeSource: 'default',
    });
    await second.close();
  });

  it('ignores a bad window found in the file (O34)', async () => {
    const path = await dataDirectory();
    const first = await boot(path, () => qwen);
    await first.registry.listModels('router');
    await first.close();
    const document = JSON.parse(await readFile(storePath(path), 'utf8'));
    for (const endpoint of Object.values(document.endpoints) as {
      models: Record<string, { contextSize: unknown }>;
    }[])
      for (const model of Object.values(endpoint.models)) model.contextSize = 0;
    await writeFile(storePath(path), JSON.stringify(document));

    const second = await boot(path, () => []);
    expect(second.registry.resolveModel(ref)).toMatchObject({
      contextSize: 200_000,
      contextSizeSource: 'default',
    });
    await second.close();
  });

  it('keeps at most 5,000 models per endpoint (O35)', async () => {
    const path = await dataDirectory();
    const many = Array.from({ length: 10_000 }, (_, index) => ({
      modelId: `vendor/model-${index}`,
      contextSize: 32_768,
    }));
    const first = await boot(path, () => many);
    await first.registry.listModels('router');
    await first.close();

    const document = JSON.parse(await readFile(storePath(path), 'utf8'));
    const [endpoint] = Object.values(document.endpoints) as {
      models: Record<string, unknown>;
    }[];
    expect(Object.keys(endpoint?.models ?? {})).toHaveLength(5_000);
  });

  it('serializes concurrent writes and keeps the window in memory when a write fails (O36)', async () => {
    const path = await dataDirectory();
    await startLocalData(path);
    const store = new ProviderModelWindowStore(storePath(path), logger);
    await store.load();
    await Promise.all([
      store.record('endpoint-a', 'openrouter', [
        { modelId: 'a', contextSize: 16_384 },
      ]),
      store.record('endpoint-b', 'openrouter', [
        { modelId: 'b', contextSize: 32_768 },
      ]),
    ]);
    const reloaded = new ProviderModelWindowStore(storePath(path), logger);
    await reloaded.load();
    expect(reloaded.get('endpoint-a', 'a')).toBe(16_384);
    expect(reloaded.get('endpoint-b', 'b')).toBe(32_768);

    const blocked = join(path, 'blocked');
    await writeFile(blocked, 'a file, not a folder');
    const failing = new ProviderModelWindowStore(
      join(blocked, 'windows.json'),
      logger,
    );
    await failing.load();
    warnings.length = 0;
    await failing.record('endpoint-c', 'openrouter', [
      { modelId: 'c', contextSize: 65_536 },
    ]);
    expect(failing.get('endpoint-c', 'c')).toBe(65_536);
    expect(warnings.some((message) => /model windows/i.test(message))).toBe(
      true,
    );
  });

  it('does not rewrite the file when a list brings nothing new', async () => {
    const path = await dataDirectory();
    const first = await boot(path, () => qwen);
    await first.registry.listModels('router');
    await first.store.flush();
    const before = await readFile(storePath(path), 'utf8');
    await first.registry.listModels('router', true);
    await first.close();

    expect(await readFile(storePath(path), 'utf8')).toBe(before);
  });
});

vi.setConfig({ testTimeout: 30_000 });
