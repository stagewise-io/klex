import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';

import { createConfig, DEFAULT_CONTEXT_SIZE } from './config';
import { CONFIG_STORE_DEFINITION } from './storage-definition';

const directories: string[] = [];
const env = { PRIMARY_API_KEY: 'fixture-key', MCP_TOKEN: 'fixture-token' };
const logging = {
  child: () => ({ error() {}, info() {}, warn() {} }),
} as unknown as RootLogger;
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

/** A config file as Klex 0.53.0 wrote it: schema 19. */
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'klex-default-window-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  const bytes = await readFile(
    new URL('./default-context-size-v19.fixture.json', import.meta.url),
    'utf8',
  );
  await writeFile(path, bytes);
  const start = async (store = CONFIG_STORE_DEFINITION) => {
    const local = createLocalData({
      logging,
      dataDirectory: directory,
      klexVersion: '0.54.0',
      stores: [store],
    });
    try {
      await local.start();
    } finally {
      await local.close();
    }
  };
  return { directory, path, bytes, start };
}

const v19Store = {
  ...CONFIG_STORE_DEFINITION,
  schemaVersion: 19,
  minimumKlexVersion: '0.53.0',
  versions: CONFIG_STORE_DEFINITION.versions.filter((v) => v.version <= 19),
  migrations: CONFIG_STORE_DEFINITION.migrations.filter((m) => m.to <= 19),
};

const unknownModel = { providerId: 'primary', modelId: 'unknown-model' };

describe('defaultContextSize (step 11, C)', () => {
  it('migrates a schema-19 file through startup without changing its data, and only once (T15)', async () => {
    const { directory, path, bytes, start } = await setup();
    const { _klex, ...payload } = JSON.parse(bytes);
    await start();

    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      ...payload,
      _klex: {
        ..._klex,
        schemaVersion: 20,
        minimumKlexVersion: '0.54.0',
        writtenByKlexVersion: '0.54.0',
      },
    });
    const firstBytes = await readFile(path, 'utf8');
    const firstMtime = (await stat(path)).mtimeMs;
    await start();
    expect(await readFile(path, 'utf8')).toBe(firstBytes);
    expect((await stat(path)).mtimeMs).toBe(firstMtime);

    const config = createConfig({ logging, dataDirectory: directory, env });
    await config.start();
    expect(config.get().defaultContextSize).toBeUndefined();
    expect(config.resolveModel(unknownModel)).toMatchObject({
      contextSize: DEFAULT_CONTEXT_SIZE,
      contextSizeSource: 'default',
    });
    await config.close();
  });

  it('uses the per-bot guess only for a window nothing reported, and keeps it across a restart (T13)', async () => {
    const { directory, path, start } = await setup();
    await start();
    const config = createConfig({ logging, dataDirectory: directory, env });
    await config.start();
    await config.mutate((current) => ({
      ...current,
      defaultContextSize: 64_000,
      providers: {
        ...current.providers,
        primary: {
          ...current.providers.primary!,
          knownModels: { typed: { contextSize: 32_768 } },
        },
      },
    }));
    await config.close();

    const reloaded = createConfig({ logging, dataDirectory: directory, env });
    await reloaded.start();
    expect(reloaded.resolveModel(unknownModel)).toMatchObject({
      contextSize: 64_000,
      contextSizeSource: 'default',
    });
    expect(
      reloaded.resolveModel({ providerId: 'primary', modelId: 'typed' }),
    ).toMatchObject({ contextSize: 32_768, contextSizeSource: 'user' });
    await reloaded.close();

    const saved = await readFile(path, 'utf8');
    await expect(start(v19Store)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(saved);
  });

  it('restores a failed migration and retries', async () => {
    const { path, bytes, start } = await setup();
    await expect(
      start({
        ...CONFIG_STORE_DEFINITION,
        migrations: CONFIG_STORE_DEFINITION.migrations.map((step) =>
          step.from === 19
            ? {
                ...step,
                up: () => {
                  throw new Error('injected');
                },
              }
            : step,
        ),
      }),
    ).rejects.toThrow(/restored/);
    expect(await readFile(path, 'utf8')).toBe(bytes);
    await start();
    expect(JSON.parse(await readFile(path, 'utf8'))._klex.schemaVersion).toBe(
      20,
    );
  });

  it.each([
    ['zero', 0],
    ['below the minimum', 16_383],
    ['a fraction', 64_000.5],
    ['a string', '64000'],
    ['above the maximum', 10_000_001],
  ])(
    'rejects a guess that is %s without changing the file',
    async (_name, value) => {
      const { path, start } = await setup();
      await start();
      const document = JSON.parse(await readFile(path, 'utf8'));
      document.defaultContextSize = value;
      const bytes = JSON.stringify(document);
      await writeFile(path, bytes);

      await expect(start()).rejects.toThrow();
      expect(await readFile(path, 'utf8')).toBe(bytes);
    },
  );

  it.each([16_384, 10_000_000])('accepts a guess of %d', async (value) => {
    const { directory, path, start } = await setup();
    await start();
    const document = JSON.parse(await readFile(path, 'utf8'));
    document.defaultContextSize = value;
    await writeFile(path, JSON.stringify(document));

    await start();
    const config = createConfig({ logging, dataDirectory: directory, env });
    await config.start();
    expect(config.resolveModel(unknownModel).contextSize).toBe(value);
    await config.close();
  });
});
