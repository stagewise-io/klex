import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { createLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';
import { KLEX_LOCAL_DATA_STORES } from '@/local-data-registry';

import { createEntityStore } from './entities';
import { MEMORY_RELATIONSHIPS_STORE_DEFINITION } from './relationships';

const directories: string[] = [];
const logging = createLogger({ name: 'relationship-registry-test' });
const definition = {
  name: 'mentors',
  inverse: 'mentoredBy',
  description: 'Subject mentors target.',
  inverseDescription: 'Subject is mentored by target.',
  future: { keep: true },
};
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
async function fixture(payload: object, metadata: object = {}) {
  const root = await mkdtemp(join(tmpdir(), 'memory-relationships-'));
  directories.push(root);
  const file = join(root, MEMORY_RELATIONSHIPS_STORE_DEFINITION.relativePath);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      ...payload,
      _klex: {
        store: 'memory-relationships',
        schemaVersion: 1,
        compatibilityVersion: 1,
        minimumKlexVersion: '0.42.0',
        writtenByKlexVersion: '0.42.0',
        ...metadata,
      },
    }),
  );
  return { root, file };
}
async function startup(root: string) {
  const local = createLocalData({
    logging,
    dataDirectory: root,
    klexVersion: '0.42.0',
    stores: KLEX_LOCAL_DATA_STORES.filter(
      ({ id }) => id === 'memory-relationships',
    ),
  });
  try {
    await local.start();
  } finally {
    await local.close();
  }
}
it('loads registered current data, preserves unknown fields on extension, and restarts without rewriting', async () => {
  const { root, file } = await fixture({
    definitions: [definition],
    future: { keep: true },
  });
  await startup(root);
  const entities = createEntityStore(join(dirname(file), 'entities'));
  await entities.start();
  expect(entities.relationshipInverse('mentoredBy')).toBe('mentors');
  await entities.registerRelationshipType({
    name: 'knows',
    inverse: 'knows',
    description: 'Subject knows target.',
    inverseDescription: 'Subject knows target.',
  });
  const before = await readFile(file, 'utf8');
  expect(JSON.parse(before)).toMatchObject({
    future: { keep: true },
    definitions: [definition, expect.any(Object)],
  });
  await startup(root);
  await startup(root);
  await createEntityStore(join(dirname(file), 'entities')).start();
  expect(await readFile(file, 'utf8')).toBe(before);
});
it.each([{ schemaVersion: 2 }, { compatibilityVersion: 2 }])(
  'rejects newer metadata %j without mutation',
  async (metadata) => {
    const { root, file } = await fixture(
      { definitions: [definition] },
      metadata,
    );
    const before = await readFile(file, 'utf8');
    await expect(startup(root)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(before);
  },
);
it.each([
  [{ ...definition, inverse: 'mentOrs' }],
  [
    definition,
    {
      name: 'mentOrs',
      inverse: 'coachedBy',
      description: 'Coaches.',
      inverseDescription: 'Coached by.',
    },
  ],
])(
  'rejects case-insensitive registry collisions in preflight: %j',
  async (...definitions) => {
    const { root, file } = await fixture({ definitions });
    const before = await readFile(file, 'utf8');
    await expect(startup(root)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(before);
  },
);
it.each(['name', 'inverse'] as const)(
  'rejects Object.prototype names in %s before registry mutation',
  async (field) => {
    for (const name of [
      ...Object.getOwnPropertyNames(Object.prototype),
      'prototype',
    ]) {
      const { root, file } = await fixture({
        definitions: [{ ...definition, [field]: name }],
      });
      const before = await readFile(file, 'utf8');
      await expect(startup(root)).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toBe(before);
    }
  },
);
it('rejects malformed definitions in registered preflight without mutation', async () => {
  const { root, file } = await fixture({
    definitions: [{ ...definition, inverse: 'invalid name' }],
  });
  const before = await readFile(file, 'utf8');
  await expect(startup(root)).rejects.toThrow();
  expect(await readFile(file, 'utf8')).toBe(before);
});
