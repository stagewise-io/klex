import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';
import { configV18Schema } from '@/local-data-migrations/config/v18-to-v19/v18';

import { createConfig } from './config';
import { resolveMcpSkillLimits } from './schema';
import { CONFIG_STORE_DEFINITION } from './storage-definition';

const directories: string[] = [];
const env = {
  PRIMARY_API_KEY: 'fixture-key',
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
  const directory = await mkdtemp(join(tmpdir(), 'klex-mcp-skills-'));
  directories.push(directory);
  const path = join(directory, 'config.json');
  const bytes = await readFile(
    new URL('./mcp-skills-v18.fixture.json', import.meta.url),
    'utf8',
  );
  await writeFile(path, bytes);
  const start = async (store = CONFIG_STORE_DEFINITION) => {
    const local = createLocalData({
      logging,
      dataDirectory: directory,
      klexVersion: '0.53.0',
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
const v18Store = {
  ...CONFIG_STORE_DEFINITION,
  schemaVersion: 18,
  minimumKlexVersion: '0.51.0',
  versions: CONFIG_STORE_DEFINITION.versions.filter((v) => v.version <= 18),
  migrations: CONFIG_STORE_DEFINITION.migrations.filter((m) => m.to <= 18),
};

it('migrates frozen v18 through startup, persists MCP skill settings, and blocks older readers', async () => {
  const { directory, path, bytes, start } = await setup();
  const { _klex, ...payload } = JSON.parse(bytes);
  configV18Schema.parse(payload);
  await start();
  const migrated = JSON.parse(await readFile(path, 'utf8'));
  expect(migrated).toEqual({
    ...payload,
    _klex: {
      ..._klex,
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
      writtenByKlexVersion: '0.53.0',
    },
  });
  const firstBytes = await readFile(path, 'utf8');
  const firstMtime = (await stat(path)).mtimeMs;
  await start();
  expect(await readFile(path, 'utf8')).toBe(firstBytes);
  expect((await stat(path)).mtimeMs).toBe(firstMtime);

  const config = createConfig({ logging, dataDirectory: directory, env });
  await config.start();
  expect(config.get().mcpServers).toEqual(payload.mcpServers);
  expect(config.get().mcpSkillLimits).toBeUndefined();
  await config.mutate((current) => ({
    ...current,
    mcpSkillLimits: resolveMcpSkillLimits({ externalTotal: 5 }),
    mcpServers: {
      ...current.mcpServers,
      local: { ...current.mcpServers.local!, skills: 'external' },
    },
  }));
  await config.close();
  const saved = await readFile(path, 'utf8');
  const reloaded = createConfig({ logging, dataDirectory: directory, env });
  await reloaded.start();
  expect(reloaded.get().mcpServers.local?.skills).toBe('external');
  expect(reloaded.get().mcpSkillLimits).toMatchObject({ externalTotal: 5 });
  await reloaded.close();

  await expect(start(v18Store)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(saved);
});

it('restores a failed MCP skills migration and retries', async () => {
  const { path, bytes, start } = await setup();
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
  expect(JSON.parse(await readFile(path, 'utf8'))._klex.schemaVersion).toBe(
    CONFIG_STORE_DEFINITION.schemaVersion,
  );
});

it.each(['invalid-trust', 'invalid-limit', 'invalid-v18', 'newer'])(
  'rejects %s config without mutation',
  async (kind) => {
    const { path, start } = await setup();
    if (kind !== 'invalid-v18') await start();
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (kind === 'newer')
      value._klex.schemaVersion = CONFIG_STORE_DEFINITION.schemaVersion + 1;
    else if (kind === 'invalid-v18') value.mcpServers.local.skills = 'trusted';
    else if (kind === 'invalid-trust') value.mcpServers.local.skills = 'yes';
    else value.mcpSkillLimits = { nameLength: 65 };
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    await expect(start()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  },
);
