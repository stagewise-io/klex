import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData, type LocalDataStoreDefinition } from '@/local-data';
import { configV16Schema } from '@/local-data-migrations/config/v16-to-v17/v16';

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
  const directory = await mkdtemp(join(tmpdir(), 'klex-mcp-added-at-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  const bytes = await readFile(
    new URL(
      '../local-data-migration-fixtures/config-v16-mcp-servers.json',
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
      klexVersion: '0.48.0',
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
  minimumKlexVersion: '0.47.0',
  versions: CONFIG_STORE_DEFINITION.versions.filter((v) => v.version <= 16),
  migrations: CONFIG_STORE_DEFINITION.migrations.filter((m) => m.to <= 16),
};

it('migrates frozen v16 through startup, stamps new servers only, and blocks older readers', async () => {
  const { directory, path, bytes, start } = await setup();
  const { _klex, ...payload } = JSON.parse(bytes);
  configV16Schema.parse(payload);
  await start();
  // Existing entries are carried over unchanged, without an invented addedAt.
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    ...payload,
    _klex: {
      ..._klex,
      schemaVersion: 17,
      minimumKlexVersion: '0.48.0',
      writtenByKlexVersion: '0.48.0',
    },
  });
  const config = createConfig({ logging, dataDirectory: directory, env });
  await config.start();
  await config.addMcpServer('added', { url: 'https://added.example/mcp' });
  await config.close();
  const saved = await readFile(path, 'utf8');
  const servers = JSON.parse(saved).mcpServers;
  expect(servers.added.addedAt).toEqual(expect.any(String));
  expect(servers.pending).toEqual(payload.mcpServers.pending);
  expect(servers.local).toEqual(payload.mcpServers.local);
  expect(servers['notion-6f1c']).toEqual(payload.mcpServers['notion-6f1c']);

  const before = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(saved);
  expect((await stat(path)).mtimeMs).toBe(before);
  // A schema-16 reader would reject the unknown addedAt; it must not open it.
  await expect(start(olderReader)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(saved);
});

it('restores a failed addedAt migration and retries cleanly', async () => {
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
  expect(JSON.parse(await readFile(path, 'utf8'))._klex.schemaVersion).toBe(17);
});

it.each(['invalid', 'newer'])(
  'rejects %s addedAt config without mutation',
  async (kind) => {
    const { path, start } = await setup();
    await start();
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (kind === 'newer')
      value._klex.schemaVersion = CONFIG_STORE_DEFINITION.schemaVersion + 1;
    else value.mcpServers.local.addedAt = 'yesterday';
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    await expect(start()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  },
);
