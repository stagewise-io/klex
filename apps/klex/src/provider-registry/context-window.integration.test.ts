import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import {
  CONFIG_FILE_NAME,
  CONFIG_STORE_DEFINITION,
  type Config,
  createConfig,
} from '@/config';
import { completeV4StoredConfig } from '@/config/config.test-fixtures';
import { createLocalData } from '@/local-data';
import { KLEX_VERSION } from '@/release';

import {
  createProviderRegistry,
  type ProviderDefinition,
  type ProviderModel,
  type ProviderRegistry,
} from './provider-registry';

const directories: string[] = [];
const registries: ProviderRegistry[] = [];
afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

function captureLogging() {
  const warnings: { fields: unknown; message: string }[] = [];
  const logger = {
    error: () => undefined,
    info: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
    warn: (fields: unknown, message: string) =>
      warnings.push({ fields, message }),
  };
  const logging = { child: () => logger } as unknown as RootLogger;
  return { logging, warnings };
}

async function createDataDirectory(logging: RootLogger): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'klex-context-window-'));
  directories.push(path);
  await writeFile(
    join(path, CONFIG_FILE_NAME),
    JSON.stringify({
      configVersion: 2,
      officialName: 'Context Window Agent',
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

type Discovered = readonly ProviderModel[];

function fakeDefinition(options: {
  type?: ProviderDefinition['type'];
  catalog?: Record<string, number>;
  discovered?: () => Discovered | Promise<Discovered>;
}): ProviderDefinition {
  const discovered = options.discovered;
  const discoverModels = vi.fn(async () => ({
    ok: true as const,
    code: 'available' as const,
    value: discovered ? await discovered() : [],
  }));
  return {
    type: options.type ?? 'openrouter',
    usageGuidance:
      'Use this provider only in context window tests; production traffic uses real provider definitions.',
    metadata: {
      displayName: 'Context Window Provider',
      description: 'Serves scripted model lists.',
    },
    createLanguageModel: () => {
      throw new Error('not used');
    },
    discoverModels,
    testConnection: async () => ({
      ok: true,
      code: 'available',
      value: { latencyMs: 0 },
    }),
    resolveModelMetadata: (modelId) => {
      const contextSize = options.catalog?.[modelId];
      return contextSize === undefined
        ? undefined
        : {
            kind: 'language',
            contextSize,
            provenance: [{ source: 'provider-exact' }],
          };
    },
  };
}

async function harness(definitions: readonly ProviderDefinition[]): Promise<{
  config: Config;
  registry: ProviderRegistry;
  warnings: { fields: unknown; message: string }[];
}> {
  const { logging, warnings } = captureLogging();
  const config = createConfig({
    logging,
    dataDirectory: await createDataDirectory(logging),
    env: {},
  });
  await config.start();
  const registry = createProviderRegistry({ logging, config, definitions });
  await registry.start();
  registries.push(registry);
  return { config, registry, warnings };
}

async function addProvider(
  registry: ProviderRegistry,
  id: string,
  options: {
    type?: ProviderDefinition['type'];
    knownModels?: Record<string, { contextSize?: number }>;
    apiKey?: string;
  } = {},
): Promise<void> {
  const added = await registry.addInstance({
    id,
    type: options.type ?? 'openrouter',
    settings: { apiKey: options.apiKey ?? 'key-1' },
    ...(options.knownModels && { knownModels: options.knownModels }),
  });
  expect(added).toMatchObject({ ok: true });
}

const ref = (providerId: string, modelId: string) => ({ providerId, modelId });

describe('context window source (step 1)', () => {
  it('marks a window nothing reported as a default guess', async () => {
    const { registry } = await harness([fakeDefinition({})]);
    await addProvider(registry, 'router');

    expect(registry.resolveModel(ref('router', 'unknown/model'))).toMatchObject(
      { contextSize: 200_000, contextSizeSource: 'default' },
    );
    expect(
      registry.resolveModelInfo(ref('router', 'unknown/model')),
    ).toMatchObject({ contextSize: 200_000, contextSizeSource: 'default' });
  });

  it('names the layer each window came from', async () => {
    const { registry } = await harness([
      fakeDefinition({
        catalog: { 'catalog/model': 64_000 },
        discovered: () => [{ modelId: 'listed/model', contextSize: 40_960 }],
      }),
    ]);
    await addProvider(registry, 'router', {
      knownModels: { 'typed/model': { contextSize: 32_768 } },
    });
    await registry.listModels('router');

    expect(registry.resolveModel(ref('router', 'catalog/model'))).toMatchObject(
      { contextSize: 64_000, contextSizeSource: 'catalog' },
    );
    expect(registry.resolveModel(ref('router', 'listed/model'))).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'discovered',
    });
    expect(registry.resolveModel(ref('router', 'typed/model'))).toMatchObject({
      contextSize: 32_768,
      contextSizeSource: 'user',
    });
  });

  it('shows the window source in the provider model list', async () => {
    const { registry } = await harness([
      fakeDefinition({
        catalog: { 'catalog/model': 64_000 },
        discovered: () => [
          { modelId: 'listed/model', contextSize: 40_960 },
          { modelId: 'catalog/model' },
          { modelId: 'bare/model' },
        ],
      }),
    ]);
    await addProvider(registry, 'router');
    const listed = await registry.listModels('router');
    expect(listed.ok).toBe(true);
    const byId = new Map(
      (listed.ok ? listed.value : []).map((model) => [model.modelId, model]),
    );

    expect(byId.get('listed/model')).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'discovered',
    });
    expect(byId.get('catalog/model')).toMatchObject({
      contextSize: 64_000,
      contextSizeSource: 'catalog',
    });
    expect(byId.get('bare/model')).toMatchObject({
      contextSizeSource: 'default',
    });
    expect(byId.get('bare/model')?.contextSize).toBeUndefined();
  });

  it('warns about a guessed window only when no layer knows it, once per model', async () => {
    const { registry, warnings } = await harness([
      fakeDefinition({
        catalog: { 'catalog/model': 64_000 },
        discovered: () => [{ modelId: 'listed/model', contextSize: 40_960 }],
      }),
    ]);
    await addProvider(registry, 'router');
    await registry.listModels('router');
    await registry.updateModelSelection({
      chat: [
        ref('router', 'catalog/model'),
        ref('router', 'listed/model'),
        ref('router', 'unknown/model'),
      ],
    });

    registry.resolveModel(ref('router', 'catalog/model'));
    registry.resolveModel(ref('router', 'listed/model'));
    registry.resolveModel(ref('router', 'unknown/model'));
    registry.resolveModel(ref('router', 'unknown/model'));

    const guessed = warnings.filter(({ message }) =>
      /contextSize|context window/i.test(message),
    );
    expect(guessed).toHaveLength(1);
    expect(guessed[0]?.fields).toMatchObject({
      providerId: 'router',
      modelId: 'unknown/model',
    });
    expect(guessed[0]?.message).toMatch(/200000|200,000/);
  });
});

describe('odd window numbers (O1-O9)', () => {
  const bad: [string, unknown][] = [
    ['zero (O1)', 0],
    ['negative (O2)', -4_096],
    ['NaN (O2)', Number.NaN],
    ['Infinity (O2)', Number.POSITIVE_INFINITY],
    ['a fraction (O3)', 4_096.5],
    ['a string (O4)', '131072'],
    ['silly large (O5)', 1e12],
    ['null (O6)', null],
    ['one below the minimum (O8)', 1_023],
    ['one above the maximum (O8)', 100_000_001],
  ];

  it.each(bad)(
    'ignores a discovered window that is %s',
    async (_name, value) => {
      const { registry } = await harness([
        fakeDefinition({
          catalog: { 'odd/model': 40_960 },
          discovered: () => [
            { modelId: 'odd/model', contextSize: value as number },
          ],
        }),
      ]);
      await addProvider(registry, 'router');
      await registry.listModels('router');

      expect(registry.resolveModel(ref('router', 'odd/model'))).toMatchObject({
        contextSize: 40_960,
        contextSizeSource: 'catalog',
      });
    },
  );

  it.each(bad)('ignores a catalog window that is %s', async (_name, value) => {
    const { registry } = await harness([
      fakeDefinition({ catalog: { 'odd/model': value as number } }),
    ]);
    await addProvider(registry, 'router');

    expect(registry.resolveModel(ref('router', 'odd/model'))).toMatchObject({
      contextSize: 200_000,
      contextSizeSource: 'default',
    });
  });

  it.each([
    ['the minimum', 1_024],
    ['the maximum', 100_000_000],
  ])('accepts a window of exactly %s (O7)', async (_name, value) => {
    const { registry } = await harness([
      fakeDefinition({
        discovered: () => [{ modelId: 'edge/model', contextSize: value }],
      }),
    ]);
    await addProvider(registry, 'router');
    await registry.listModels('router');

    expect(registry.resolveModel(ref('router', 'edge/model'))).toMatchObject({
      contextSize: value,
      contextSizeSource: 'discovered',
    });
  });

  it('keeps a lower layer when a higher one has an empty contextSize key (O9)', async () => {
    const { registry } = await harness([
      fakeDefinition({
        catalog: { 'empty/model': 40_960 },
        discovered: () => [{ modelId: 'empty/model', contextSize: undefined }],
      }),
    ]);
    await addProvider(registry, 'router');
    await registry.listModels('router');

    expect(registry.resolveModel(ref('router', 'empty/model'))).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'catalog',
    });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('learned windows survive unrelated config changes (step 3)', () => {
  it('keeps a learned window after the user selects the model (T3)', async () => {
    const { registry } = await harness([
      fakeDefinition({
        discovered: () => [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }],
      }),
    ]);
    await addProvider(registry, 'router');
    await registry.listModels('router');

    const selected = await registry.updateModelSelection({
      chat: [ref('router', 'qwen/qwen3-14b')],
    });
    expect(selected).toMatchObject({ ok: true });

    expect(
      registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
    ).toMatchObject({ contextSize: 40_960, contextSizeSource: 'discovered' });
  });

  it('keeps a learned window after an unrelated provider is added (T4)', async () => {
    const { registry } = await harness([
      fakeDefinition({
        discovered: () => [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }],
      }),
    ]);
    await addProvider(registry, 'router');
    await registry.listModels('router');

    await addProvider(registry, 'other');

    expect(
      registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
    ).toMatchObject({ contextSize: 40_960, contextSizeSource: 'discovered' });
  });

  it('drops only the list of the provider whose settings changed (O25)', async () => {
    const definition = fakeDefinition({
      discovered: () => [{ modelId: 'shared/model', contextSize: 40_960 }],
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'first');
    await addProvider(registry, 'second');
    await registry.listModels('first');
    await registry.listModels('second');

    expect(
      await registry.updateInstance('second', {
        settings: { apiKey: 'key-2' },
      }),
    ).toMatchObject({ ok: true });

    expect(registry.resolveModel(ref('first', 'shared/model'))).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'discovered',
    });
    expect(registry.resolveModel(ref('second', 'shared/model'))).toMatchObject({
      contextSize: 200_000,
      contextSizeSource: 'default',
    });
  });

  it('does not store a list that arrives after its provider was removed (O26)', async () => {
    const slow = deferred<Discovered>();
    let calls = 0;
    const definition = fakeDefinition({
      discovered: () => {
        calls += 1;
        return calls === 1 ? slow.promise : [];
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    const listing = registry.listModels('router');
    await vi.waitFor(() => expect(calls).toBe(1));

    expect(await registry.removeInstance('router')).toMatchObject({
      ok: true,
    });
    slow.resolve([{ modelId: 'late/model', contextSize: 40_960 }]);
    await listing;
    await addProvider(registry, 'router', { apiKey: 'key-2' });

    expect(registry.resolveModel(ref('router', 'late/model'))).toMatchObject({
      contextSize: 200_000,
      contextSizeSource: 'default',
    });
  });

  it('does not store a list fetched with settings that changed meanwhile (O27)', async () => {
    const slow = deferred<Discovered>();
    let calls = 0;
    const definition = fakeDefinition({
      discovered: () => {
        calls += 1;
        return calls === 1
          ? slow.promise
          : [{ modelId: 'some/model', contextSize: 32_768 }];
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    const listing = registry.listModels('router');
    await vi.waitFor(() => expect(calls).toBe(1));

    await registry.updateInstance('router', { settings: { apiKey: 'key-2' } });
    slow.resolve([{ modelId: 'some/model', contextSize: 40_960 }]);
    await listing;

    expect(registry.resolveModel(ref('router', 'some/model'))).toMatchObject({
      contextSize: 200_000,
      contextSizeSource: 'default',
    });
    await registry.listModels('router');
    expect(registry.resolveModel(ref('router', 'some/model'))).toMatchObject({
      contextSize: 32_768,
      contextSizeSource: 'discovered',
    });
  });

  it('learns a removed and re-added provider again (O28)', async () => {
    let window = 40_960;
    const definition = fakeDefinition({
      discovered: () => [{ modelId: 'some/model', contextSize: window }],
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.listModels('router');
    await registry.removeInstance('router');
    window = 16_384;
    await addProvider(registry, 'router');

    expect(registry.resolveModel(ref('router', 'some/model'))).toMatchObject({
      contextSize: 200_000,
      contextSizeSource: 'default',
    });
    await registry.listModels('router');
    expect(registry.resolveModel(ref('router', 'some/model'))).toMatchObject({
      contextSize: 16_384,
      contextSizeSource: 'discovered',
    });
  });

  it('keeps the model-list cache bounded across many providers (O29)', async () => {
    const definition = fakeDefinition({
      discovered: () => [{ modelId: 'some/model', contextSize: 40_960 }],
    });
    const { registry } = await harness([definition]);
    const ids = Array.from({ length: 140 }, (_, index) => `p${index}`);
    for (const id of ids) {
      await addProvider(registry, id);
      await registry.listModels(id);
    }

    expect(registry.resolveModel(ref('p0', 'some/model'))).toMatchObject({
      contextSizeSource: 'default',
    });
    expect(registry.resolveModel(ref('p139', 'some/model'))).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'discovered',
    });
  }, 60_000);
});

/** Restarts the registry over the same config, as a bot restart would. */
async function restartRegistry(
  config: Config,
  definitions: readonly ProviderDefinition[],
) {
  const { logging, warnings } = captureLogging();
  const registry = createProviderRegistry({ logging, config, definitions });
  await registry.start();
  registries.push(registry);
  return { registry, warnings };
}

describe('selected models learn their windows by themselves (step 5)', () => {
  it('learns a selected model window at start, without anyone listing models (T6)', async () => {
    const definition = fakeDefinition({
      discovered: () => [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }],
    });
    const { config, registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      chat: [ref('router', 'qwen/qwen3-14b')],
    });
    await registry.close();

    const restarted = await restartRegistry(config, [definition]);
    await vi.waitFor(() =>
      expect(
        restarted.registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
      ).toMatchObject({ contextSize: 40_960, contextSizeSource: 'discovered' }),
    );
  });

  it('learns the window of a model chosen while the bot runs', async () => {
    const definition = fakeDefinition({
      discovered: () => [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }],
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      compaction: [ref('router', 'qwen/qwen3-14b')],
    });

    await vi.waitFor(() =>
      expect(
        registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
      ).toMatchObject({ contextSize: 40_960, contextSizeSource: 'discovered' }),
    );
  });

  it('tries a failing model list once per provider settings, without a retry loop (O37, O38)', async () => {
    let calls = 0;
    const definition: ProviderDefinition = {
      ...fakeDefinition({}),
      discoverModels: async () => {
        calls += 1;
        return {
          ok: false,
          code: 'discovery_failed',
          message: 'Provider answered 500',
        };
      },
    };
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      chat: [ref('router', 'qwen/qwen3-14b')],
    });
    for (let index = 0; index < 10; index += 1)
      await registry.updateModelSelection({
        consult: index % 2 ? [] : [ref('router', 'qwen/qwen3-14b')],
      });
    await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(calls).toBe(1);
    expect(
      registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
    ).toMatchObject({ contextSizeSource: 'default' });
  });

  it('tries again after the provider settings change', async () => {
    let calls = 0;
    const definition = fakeDefinition({
      discovered: () => {
        calls += 1;
        return calls === 1
          ? []
          : [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }];
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      chat: [ref('router', 'qwen/qwen3-14b')],
    });
    await vi.waitFor(() => expect(calls).toBe(1));
    await registry.updateInstance('router', { settings: { apiKey: 'key-2' } });

    await vi.waitFor(() =>
      expect(
        registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
      ).toMatchObject({ contextSize: 40_960, contextSizeSource: 'discovered' }),
    );
    expect(calls).toBe(2);
  });

  it('skips a provider that has no model list, quietly (O39)', async () => {
    const { discoverModels: _none, ...withoutList } = fakeDefinition({});
    const { registry } = await harness([withoutList]);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      chat: [ref('router', 'qwen/qwen3-14b')],
    });

    expect(
      registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
    ).toMatchObject({ contextSize: 200_000, contextSizeSource: 'default' });
  });

  it('does not list a provider whose selected models already know their windows', async () => {
    let calls = 0;
    const definition = fakeDefinition({
      catalog: { 'catalog/model': 64_000 },
      discovered: () => {
        calls += 1;
        return [];
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      chat: [ref('router', 'catalog/model')],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(calls).toBe(0);
  });
});

describe('the guess is shown to the bot owner (step 11, A)', () => {
  it('raises one bot issue per guessed model and resolves it once the window is learned', async () => {
    let listed: Discovered = [];
    const definition = fakeDefinition({ discovered: () => listed });
    const { logging } = captureLogging();
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(logging),
      env: {},
    });
    await config.start();
    const issues = { report: vi.fn(), resolve: vi.fn() };
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [definition],
      issues,
    } as Parameters<typeof createProviderRegistry>[0]);
    await registry.start();
    registries.push(registry);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      chat: [ref('router', 'qwen/qwen3-14b')],
    });

    registry.resolveModel(ref('router', 'qwen/qwen3-14b'));
    registry.resolveModel(ref('router', 'qwen/qwen3-14b'));
    expect(issues.report).toHaveBeenCalledTimes(1);
    expect(issues.report.mock.calls[0]?.[0]).toMatchObject({
      kind: 'model_window_unknown',
      severity: 'degraded',
      scope: 'model-window:router/qwen/qwen3-14b',
      context: { providerId: 'router', modelId: 'qwen/qwen3-14b' },
    });
    expect(issues.report.mock.calls[0]?.[0].detail).toMatch(
      /guess of 200000 tokens.*defaultContextSize/,
    );

    listed = [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }];
    await registry.listModels('router', true);
    registry.resolveModel(ref('router', 'qwen/qwen3-14b'));
    expect(issues.resolve).toHaveBeenCalledWith(
      'model-window:router/qwen/qwen3-14b',
    );
  });
});

describe('self-review: which guessed windows reach the bot owner (step 11)', () => {
  async function withIssues(definition: ProviderDefinition) {
    const { logging } = captureLogging();
    const config = createConfig({
      logging,
      dataDirectory: await createDataDirectory(logging),
      env: {},
    });
    await config.start();
    const issues = { report: vi.fn(), resolve: vi.fn() };
    const registry = createProviderRegistry({
      logging,
      config,
      definitions: [definition],
      issues,
    } as Parameters<typeof createProviderRegistry>[0]);
    await registry.start();
    registries.push(registry);
    await addProvider(registry, 'router');
    return { config, registry, issues };
  }

  it('raises no issue for a model that is only looked up, not selected', async () => {
    const { registry, issues } = await withIssues(fakeDefinition({}));

    registry.resolveModel(ref('router', 'looked/up'));

    expect(issues.report).not.toHaveBeenCalled();
  });

  it('resolves the issue of a model that is no longer selected', async () => {
    const { registry, issues } = await withIssues(fakeDefinition({}));
    await registry.updateModelSelection({ chat: [ref('router', 'old/model')] });
    registry.resolveModel(ref('router', 'old/model'));
    expect(issues.report).toHaveBeenCalledTimes(1);

    await registry.updateModelSelection({ chat: [ref('router', 'new/model')] });

    expect(issues.resolve).toHaveBeenCalledWith(
      'model-window:router/old/model',
    );
  });

  it('resolves the issue once the owner sets defaultContextSize, as the issue advises', async () => {
    const { config, registry, issues } = await withIssues(fakeDefinition({}));
    await registry.updateModelSelection({
      chat: [ref('router', 'some/model')],
    });
    registry.resolveModel(ref('router', 'some/model'));
    expect(issues.report).toHaveBeenCalledTimes(1);

    await config.mutate((current) => ({
      ...current,
      defaultContextSize: 32_768,
    }));
    const resolved = registry.resolveModel(ref('router', 'some/model'));

    expect(resolved).toMatchObject({
      contextSize: 32_768,
      contextSizeSource: 'default',
    });
    expect(issues.resolve).toHaveBeenCalledWith(
      'model-window:router/some/model',
    );
    expect(issues.report).toHaveBeenCalledTimes(1);
  });
});

describe('review: the model list shows the window generation uses', () => {
  it('shows the listed window, not the catalog one, for a typed-in model without a window', async () => {
    const { registry } = await harness([
      fakeDefinition({
        catalog: { 'both/model': 64_000 },
        discovered: () => [{ modelId: 'both/model', contextSize: 40_960 }],
      }),
    ]);
    await addProvider(registry, 'router', {
      knownModels: { 'both/model': {} },
    });
    const listed = await registry.listModels('router');
    const entry = listed.ok
      ? listed.value.find((model) => model.modelId === 'both/model')
      : undefined;
    const resolved = registry.resolveModel(ref('router', 'both/model'));

    expect(resolved).toMatchObject({
      contextSize: 40_960,
      contextSizeSource: 'discovered',
    });
    expect(entry).toMatchObject({
      contextSize: resolved.contextSize,
      contextSizeSource: resolved.contextSizeSource,
    });
  });
});

describe('review: background learning tries again when listing could now succeed', () => {
  it('learns again after the registry is stopped and started', async () => {
    let calls = 0;
    const definition = fakeDefinition({
      discovered: () => {
        calls += 1;
        return calls === 1
          ? []
          : [{ modelId: 'qwen/qwen3-14b', contextSize: 40_960 }];
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.updateModelSelection({
      chat: [ref('router', 'qwen/qwen3-14b')],
    });
    await vi.waitFor(() => expect(calls).toBe(1));

    await registry.close();
    await registry.start();

    await vi.waitFor(() =>
      expect(
        registry.resolveModel(ref('router', 'qwen/qwen3-14b')),
      ).toMatchObject({ contextSize: 40_960, contextSizeSource: 'discovered' }),
    );
    expect(calls).toBe(2);
  });

  it('lists again for a newly selected model the cached list does not have', async () => {
    let models: Discovered = [{ modelId: 'old/model', contextSize: 8_192 }];
    let calls = 0;
    const definition = fakeDefinition({
      discovered: () => {
        calls += 1;
        return models;
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.listModels('router');
    expect(calls).toBe(1);

    models = [...models, { modelId: 'new/model', contextSize: 40_960 }];
    await registry.updateModelSelection({ chat: [ref('router', 'new/model')] });

    await vi.waitFor(() =>
      expect(registry.resolveModel(ref('router', 'new/model'))).toMatchObject({
        contextSize: 40_960,
        contextSizeSource: 'discovered',
      }),
    );
    expect(calls).toBe(2);
  });

  it('lists once for a selected model the provider does not have, then stops (odd input)', async () => {
    let calls = 0;
    const definition = fakeDefinition({
      discovered: () => {
        calls += 1;
        return [{ modelId: 'old/model', contextSize: 8_192 }];
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.listModels('router');
    await registry.updateModelSelection({
      chat: [ref('router', 'missing/model')],
    });
    await vi.waitFor(() => expect(calls).toBe(2));
    for (let index = 0; index < 6; index += 1)
      await registry.updateModelSelection({
        consult: index % 2 ? [] : [ref('router', 'missing/model')],
      });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(calls).toBe(2);
    expect(registry.resolveModel(ref('router', 'missing/model'))).toMatchObject(
      { contextSizeSource: 'default' },
    );
  });

  it('does not list again for a selected model the cached list has without a window (odd input)', async () => {
    let calls = 0;
    const definition = fakeDefinition({
      discovered: () => {
        calls += 1;
        return [{ modelId: 'bare/model' }];
      },
    });
    const { registry } = await harness([definition]);
    await addProvider(registry, 'router');
    await registry.listModels('router');
    await registry.updateModelSelection({
      chat: [ref('router', 'bare/model')],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(calls).toBe(1);
  });
});
