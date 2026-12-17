import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';
import { configV17Schema } from '@/local-data-migrations/config/v17-to-v18/v17';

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
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'klex-ai-disclosure-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  const bytes = await readFile(
    new URL('./ai-disclosure-v17.fixture.json', import.meta.url),
    'utf8',
  );
  await writeFile(path, bytes);
  const start = async (store = CONFIG_STORE_DEFINITION) => {
    const local = createLocalData({
      logging,
      dataDirectory: directory,
      klexVersion: '0.51.0',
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
it('migrates frozen v17 through startup, persists AI disclosure, and blocks older readers', async () => {
  const { directory, path, bytes, start } = await setup();
  const { _klex, ...payload } = JSON.parse(bytes);
  configV17Schema.parse(payload);
  await start();
  const migrated = JSON.parse(await readFile(path, 'utf8'));
  expect(migrated).toEqual({
    ...payload,
    aiDisclosure: false,
    _klex: {
      ..._klex,
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
      writtenByKlexVersion: '0.51.0',
    },
  });
  const firstBytes = await readFile(path, 'utf8');
  const firstMtime = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(firstBytes);
  expect((await stat(path)).mtimeMs).toBe(firstMtime);
  const config = createConfig({ logging, dataDirectory: directory, env });
  await config.start();
  expect(config.get().aiDisclosure).toBe(false);
  expect(config.get().disableDiagnosticsAccess).toBe(true);
  expect(config.get().modelSelection.chat[0]?.providerOptions).toEqual(
    payload.modelSelection.chat[0].providerOptions,
  );
  await config.mutate((current) => ({
    ...current,
    aiDisclosure: true,
  }));
  await config.close();
  const saved = await readFile(path, 'utf8');
  const before = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(saved);
  expect((await stat(path)).mtimeMs).toBe(before);
  const reloaded = createConfig({ logging, dataDirectory: directory, env });
  await reloaded.start();
  expect(reloaded.get().aiDisclosure).toBe(true);
  expect(reloaded.get().mcpServers).toEqual(payload.mcpServers);
  await reloaded.close();
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      schemaVersion: 17,
      versions: CONFIG_STORE_DEFINITION.versions.filter((v) => v.version <= 17),
      migrations: CONFIG_STORE_DEFINITION.migrations.filter((m) => m.to <= 17),
    }),
  ).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(saved);
});
it('restores failed AI disclosure migration and retries without modifying historical data', async () => {
  const { path, bytes, start } = await setup();
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      migrations: CONFIG_STORE_DEFINITION.migrations.map((step) =>
        step.from === 17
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
it.each(['invalid', 'invalid-v17', 'newer'])(
  'rejects %s AI disclosure config without mutation',
  async (kind) => {
    const { path, start } = await setup();
    if (kind !== 'invalid-v17') await start();
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (kind === 'newer')
      value._klex.schemaVersion = CONFIG_STORE_DEFINITION.schemaVersion + 1;
    else if (kind === 'invalid-v17') value.officialName = 123;
    else value.aiDisclosure = 'false';
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    await expect(start()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  },
);
