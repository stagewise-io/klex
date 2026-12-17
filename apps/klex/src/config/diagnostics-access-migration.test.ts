import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import {
  DIAGNOSTICS_ACCESS_STORE_DEFINITION,
  writeAccessGrant,
} from '@/diagnostics/access';
import { createLocalData, type LocalDataStoreDefinition } from '@/local-data';
import { configV15Schema } from '@/local-data-migrations/config/v15-to-v16/v15';
import { KLEX_VERSION } from '@/release';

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
  const directory = await mkdtemp(join(tmpdir(), 'klex-diagnostics-config-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  const bytes = await readFile(
    new URL(
      '../local-data-migration-fixtures/config-v15-mcp-approval.json',
      import.meta.url,
    ),
    'utf8',
  );
  await writeFile(path, bytes);
  const start = async (
    store: LocalDataStoreDefinition = CONFIG_STORE_DEFINITION,
    klexVersion = '0.47.0',
  ) => {
    const local = createLocalData({
      logging,
      dataDirectory: directory,
      klexVersion,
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
  schemaVersion: 15,
  versions: CONFIG_STORE_DEFINITION.versions.filter((v) => v.version <= 15),
  migrations: CONFIG_STORE_DEFINITION.migrations.filter((m) => m.to <= 15),
};

it('migrates frozen v15 through startup, persists the override, and blocks older readers', async () => {
  const { directory, path, bytes, start } = await setup();
  const { _klex, ...payload } = JSON.parse(bytes);
  configV15Schema.parse(payload);
  await start();
  const migrated = JSON.parse(await readFile(path, 'utf8'));
  expect(migrated).toEqual({
    ...payload,
    aiDisclosure: false,
    _klex: {
      ..._klex,
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
      writtenByKlexVersion: '0.47.0',
    },
  });
  const config = createConfig({ logging, dataDirectory: directory, env });
  await config.start();
  expect(config.get().disableDiagnosticsAccess).toBe(false);
  expect(config.get().allowAutonomousMcpServers).toBe(false);
  await config.mutate((current) => ({
    ...current,
    disableDiagnosticsAccess: true,
  }));
  await config.close();
  const saved = await readFile(path, 'utf8');
  const before = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(saved);
  expect((await stat(path)).mtimeMs).toBe(before);
  const reloaded = createConfig({ logging, dataDirectory: directory, env });
  await reloaded.start();
  expect(reloaded.get().disableDiagnosticsAccess).toBe(true);
  expect(reloaded.get().mcpServers.pending).toMatchObject({
    approvalRequired: true,
    headers: { Authorization: '${env:MCP_TOKEN}' },
  });
  await reloaded.close();
  // An older writer would drop the override and silently re-enable access.
  await expect(start(olderReader)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(saved);
});

it('restores a failed override migration and retries cleanly', async () => {
  const { path, bytes, start } = await setup();
  await expect(
    start({
      ...CONFIG_STORE_DEFINITION,
      migrations: CONFIG_STORE_DEFINITION.migrations.map((step) =>
        step.from === 15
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
  'rejects %s override config without mutation',
  async (kind) => {
    const { path, start } = await setup();
    await start();
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (kind === 'newer')
      value._klex.schemaVersion = CONFIG_STORE_DEFINITION.schemaVersion + 1;
    else value.disableDiagnosticsAccess = 'true';
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    await expect(start()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  },
);

// `minimumKlexVersion` names the first release with the new schema, so
// pre-release builds still report an older version. Only schema and
// compatibility numbers may gate opening a store.
it('lets the pre-release build that wrote the new stores reopen them', async () => {
  const { directory, path, start } = await setup();
  await start(CONFIG_STORE_DEFINITION, KLEX_VERSION);
  await writeAccessGrant(directory, {
    enabled: true,
    expiresAt: null,
    updatedAt: '2026-12-07T16:00:00.000Z',
  });
  const access = join(directory, 'diagnostics', 'access.json');
  for (const [file, minimumKlexVersion] of [
    [path, CONFIG_STORE_DEFINITION.minimumKlexVersion],
    [access, DIAGNOSTICS_ACCESS_STORE_DEFINITION.minimumKlexVersion],
  ] as const)
    expect(JSON.parse(await readFile(file, 'utf8'))._klex).toMatchObject({
      minimumKlexVersion,
      writtenByKlexVersion: KLEX_VERSION,
    });
  for (const store of [
    CONFIG_STORE_DEFINITION,
    DIAGNOSTICS_ACCESS_STORE_DEFINITION,
  ])
    await expect(start(store, KLEX_VERSION)).resolves.toBeUndefined();
  const config = createConfig({ logging, dataDirectory: directory, env });
  await config.start();
  expect(config.get().disableDiagnosticsAccess).toBe(false);
  await config.close();
});
