import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData, type LocalDataStoreDefinition } from '@/local-data';
import { configV16Schema } from '@/local-data-migrations/config/v16-to-v17/v16';
import { configV17Schema } from '@/local-data-migrations/config/v16-to-v17/v17';

import { createConfig } from './config';
import { CONFIG_STORE_DEFINITION } from './storage-definition';

const directories: string[] = [];
const env = {
  PRIMARY_API_KEY: 'fixture-key',
  KLEX_CLOUD_TOKEN: 'fixture-cloud-token',
  MCP_TOKEN: 'fixture-token',
};
const logging = {
  child: () => ({ error() {}, info() {}, warn() {} }),
} as unknown as RootLogger;
const GEMINI_ENTRY = {
  type: 'klex-cloud' as const,
  displayName: 'Google Gemini (organization)',
  settings: {
    baseUrl: 'https://gateway.example/byok/key-1/v1',
    apiKey: '${env:KLEX_CLOUD_TOKEN}',
    protocols: { 'gemini-4-carbon': 'google-generative' },
    catalogType: 'google-gemini',
  },
  knownModels: { 'gemini-4-carbon': {} },
};
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'klex-cloud-gemini-config-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  const bytes = await readFile(
    new URL(
      '../local-data-migration-fixtures/config-v16-org-providers.json',
      import.meta.url,
    ),
    'utf8',
  );
  await writeFile(path, bytes);
  const start = async (
    store: LocalDataStoreDefinition = CONFIG_STORE_DEFINITION,
  ) => {
    const local = createLocalData({
      logging,
      dataDirectory: directory,
      klexVersion: '0.50.0',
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
const olderReader = {
  ...CONFIG_STORE_DEFINITION,
  schemaVersion: 16,
  versions: CONFIG_STORE_DEFINITION.versions.filter((v) => v.version <= 16),
  migrations: CONFIG_STORE_DEFINITION.migrations.filter((m) => m.to <= 16),
};

it('migrates frozen v16 through startup unchanged and blocks older readers from native Gemini entries', async () => {
  const { directory, path, bytes, start } = await setup();
  const { _klex, ...payload } = JSON.parse(bytes);
  configV16Schema.parse(payload);
  expect(() =>
    configV16Schema.parse({
      ...payload,
      providers: { ...payload.providers, 'stagewise-org-gemini': GEMINI_ENTRY },
    }),
  ).toThrow();
  await start();
  const migrated = JSON.parse(await readFile(path, 'utf8'));
  expect(migrated).toEqual({
    ...payload,
    aiDisclosure: false,
    _klex: {
      ..._klex,
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
      writtenByKlexVersion: '0.50.0',
    },
  });

  const config = createConfig({ logging, dataDirectory: directory, env });
  await config.start();
  expect(config.get().disableDiagnosticsAccess).toBe(true);
  await config.mutate((current) => ({
    ...current,
    providers: { ...current.providers, 'stagewise-org-gemini': GEMINI_ENTRY },
  }));
  await config.close();
  const saved = await readFile(path, 'utf8');
  const { _klex: _savedMetadata, ...savedPayload } = JSON.parse(saved);
  const { aiDisclosure, ...v17Payload } = savedPayload;
  expect(aiDisclosure).toBe(false);
  configV17Schema.parse(v17Payload);
  const before = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(saved);
  expect((await stat(path)).mtimeMs).toBe(before);

  const reloaded = createConfig({ logging, dataDirectory: directory, env });
  await reloaded.start();
  expect(reloaded.get().providers['stagewise-org-gemini']).toEqual(
    GEMINI_ENTRY,
  );
  expect(reloaded.get().providers['stagewise-org-openai']).toEqual(
    payload.providers['stagewise-org-openai'],
  );
  expect(reloaded.get().mcpServers.pending).toMatchObject({
    headers: { Authorization: '${env:MCP_TOKEN}' },
  });
  await reloaded.close();
  await expect(start(olderReader)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(saved);
});

it('restores a failed native Gemini migration and retries cleanly', async () => {
  const { path, bytes, start } = await setup();
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      migrations: CONFIG_STORE_DEFINITION.migrations.map((step) =>
        step.from === 16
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
    CONFIG_STORE_DEFINITION.schemaVersion,
  );
});

it.each(['invalid', 'newer'])(
  'rejects %s native Gemini config without mutation',
  async (kind) => {
    const { path, start } = await setup();
    await start();
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (kind === 'newer')
      value._klex.schemaVersion = CONFIG_STORE_DEFINITION.schemaVersion + 1;
    else
      value.providers['stagewise-org-openai'].settings.protocols['gpt-5'] =
        'google';
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    await expect(start()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  },
);
