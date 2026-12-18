import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';
import { configV18Schema } from '@/local-data-migrations/config/v18-to-v19/v18';
import { configV19Schema } from '@/local-data-migrations/config/v18-to-v19/v19';

import { createConfig } from './config';
import { CONFIG_STORE_DEFINITION } from './storage-definition';

const directories: string[] = [];
const logging = {
  child: () => ({ error() {}, info() {}, warn() {} }),
} as unknown as RootLogger;
const fixture = (name: string) =>
  readFile(
    new URL(`../local-data-migration-fixtures/${name}.json`, import.meta.url),
    'utf8',
  );
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function setup(bytes: string) {
  const directory = await mkdtemp(join(tmpdir(), 'klex-neon-ai-gateway-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  await writeFile(path, bytes);
  const start = async (store = CONFIG_STORE_DEFINITION) => {
    const localData = createLocalData({
      logging,
      dataDirectory: directory,
      klexVersion: '0.52.0',
      stores: [store],
    });
    try {
      await localData.start();
    } finally {
      await localData.close();
    }
  };
  return { directory, path, start };
}

it('migrates the frozen v18 payload unchanged through startup, and is idempotent', async () => {
  expect(CONFIG_STORE_DEFINITION).toMatchObject({
    schemaVersion: 19,
    compatibilityVersion: 8,
    minimumKlexVersion: '0.52.0',
  });
  const original = JSON.parse(await fixture('config-v18-neon-baseline'));
  const { _klex: _metadata, ...payload } = original;
  configV18Schema.parse(payload);
  const { directory, path, start } = await setup(JSON.stringify(original));
  await start();
  const bytes = await readFile(path, 'utf8');
  const migrated = JSON.parse(bytes);
  expect(migrated).toEqual({
    ...original,
    _klex: {
      ...original._klex,
      schemaVersion: 19,
      minimumKlexVersion: '0.52.0',
      writtenByKlexVersion: '0.52.0',
    },
  });
  const before = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(bytes);
  expect((await stat(path)).mtimeMs).toBe(before);
  const config = createConfig({
    logging,
    dataDirectory: directory,
    env: { PRIMARY_API_KEY: 'synthetic' },
  });
  await config.start();
  expect(config.get().aiDisclosure).toBe(true);
  expect(config.get().modelSelection.chat[0]?.providerOptions).toEqual(
    original.modelSelection.chat[0].providerOptions,
  );
  await config.close();
  const beforeOlderReader = await readFile(path, 'utf8');
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      schemaVersion: 18,
      versions: CONFIG_STORE_DEFINITION.versions.filter(
        ({ version }) => version <= 18,
      ),
      migrations: CONFIG_STORE_DEFINITION.migrations.filter(
        ({ to }) => to <= 18,
      ),
    }),
  ).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(beforeOlderReader);
});

it('loads the frozen v19 Neon config with environment references and selections intact', async () => {
  const bytes = await fixture('config-v19-neon');
  const parsed = JSON.parse(bytes);
  const { _klex: _metadata, ...payload } = parsed;
  configV19Schema.parse(payload);
  expect(() => configV18Schema.parse(payload)).toThrow();
  const { directory, path, start } = await setup(bytes);
  await start();
  const config = createConfig({
    logging,
    dataDirectory: directory,
    env: {
      PRIMARY_API_KEY: 'synthetic',
      NEON_API_KEY: 'synthetic',
      NEON_URL: 'https://br-test.neon.tech',
      TENANT: 'tenant',
    },
  });
  await config.start();
  expect(config.get().providers.neon?.type).toBe('neon-ai-gateway');
  expect(config.get().modelSelection.chat).toEqual(parsed.modelSelection.chat);
  await config.close();
  const stored = JSON.parse(await readFile(path, 'utf8'));
  expect(stored).toEqual({
    ...parsed,
    allowAutonomousMcpServers: true,
    disableDiagnosticsAccess: false,
    _klex: {
      ...parsed._klex,
      schemaVersion: 19,
      minimumKlexVersion: '0.52.0',
      writtenByKlexVersion: stored._klex.writtenByKlexVersion,
    },
  });
});

it('restores failed v18 migration bytes and retries cleanly', async () => {
  const bytes = await fixture('config-v18-neon-baseline');
  const { path, start } = await setup(bytes);
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      migrations: CONFIG_STORE_DEFINITION.migrations.map((step) =>
        step.from === 18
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
  expect(JSON.parse(await readFile(path, 'utf8'))._klex.schemaVersion).toBe(19);
});

it.each(['invalid', 'newer'])(
  'rejects %s config without mutation',
  async (kind) => {
    const value = JSON.parse(await fixture('config-v18-neon-baseline'));
    if (kind === 'newer') value._klex.schemaVersion = 20;
    else value.providers.primary.settings.apiKey = 42;
    const bytes = JSON.stringify(value);
    const { path, start } = await setup(bytes);
    await expect(start()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  },
);
