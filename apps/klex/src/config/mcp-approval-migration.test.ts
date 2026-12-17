import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';
import { configV14Schema } from '@/local-data-migrations/config/v14-to-v15/v14';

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
  const directory = await mkdtemp(join(tmpdir(), 'klex-mcp-policy-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  const bytes = await readFile(
    new URL(
      '../local-data-migration-fixtures/config-v14-klex-cloud.json',
      import.meta.url,
    ),
    'utf8',
  );
  await writeFile(path, bytes);
  const start = async (store = CONFIG_STORE_DEFINITION) => {
    const local = createLocalData({
      logging,
      dataDirectory: directory,
      klexVersion: '0.39.0',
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
it('migrates frozen v14 through startup, persists approval policy, and blocks older readers', async () => {
  const { directory, path, bytes, start } = await setup();
  const { _klex, ...payload } = JSON.parse(bytes);
  configV14Schema.parse(payload);
  await start();
  const migrated = JSON.parse(await readFile(path, 'utf8'));
  expect(migrated).toEqual({
    ...payload,
    aiDisclosure: false,
    _klex: {
      ..._klex,
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
      writtenByKlexVersion: '0.39.0',
    },
  });
  const config = createConfig({ logging, dataDirectory: directory, env });
  await config.start();
  expect(config.get().allowAutonomousMcpServers).toBe(true);
  await config.mutate((current) => ({
    ...current,
    allowAutonomousMcpServers: false,
    mcpServers: {
      ...current.mcpServers,
      pending: {
        type: 'http',
        url: 'https://pending.example/mcp',
        approvalRequired: true,
        headers: { Authorization: '${env:MCP_TOKEN}' },
      },
    },
  }));
  await config.close();
  const saved = await readFile(path, 'utf8');
  const before = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(saved);
  expect((await stat(path)).mtimeMs).toBe(before);
  const reloaded = createConfig({ logging, dataDirectory: directory, env });
  await reloaded.start();
  expect(reloaded.get().allowAutonomousMcpServers).toBe(false);
  expect(reloaded.get().mcpServers.pending).toMatchObject({
    approvalRequired: true,
    headers: { Authorization: '${env:MCP_TOKEN}' },
  });
  await reloaded.close();
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      schemaVersion: 14,
      versions: CONFIG_STORE_DEFINITION.versions.filter((v) => v.version <= 14),
      migrations: CONFIG_STORE_DEFINITION.migrations.filter((m) => m.to <= 14),
    }),
  ).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(saved);
});
it('restores failed approval migration and retries without modifying historical data', async () => {
  const { path, bytes, start } = await setup();
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      migrations: CONFIG_STORE_DEFINITION.migrations.map((step) =>
        step.from === 14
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
  'rejects %s approval config without mutation',
  async (kind) => {
    const { path, start } = await setup();
    await start();
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (kind === 'newer')
      value._klex.schemaVersion = CONFIG_STORE_DEFINITION.schemaVersion + 1;
    else value.allowAutonomousMcpServers = 'false';
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    await expect(start()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  },
);
