import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';
import { KLEX_LOCAL_DATA_STORES } from '@/local-data-registry';

import { migrateMemoryDocuments } from '../../memory';
import { createEntityStore } from '../entities';
import { createWriterState, MEMORY_WRITER_STORE_DEFINITION } from './state';

const directories: string[] = [];
const logging = createLogger({ name: 'writer-state-test' });
const store = KLEX_LOCAL_DATA_STORES.find(
  (definition) => definition.id === 'memory-writer-state',
);
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'writer-state-'));
  directories.push(root);
  const file = join(root, MEMORY_WRITER_STORE_DEFINITION.relativePath);
  await mkdir(dirname(file), { recursive: true });
  return { root, file };
}
async function startup(root: string) {
  if (!store) throw new Error('Missing registered writer store');
  const local = createLocalData({
    logging,
    dataDirectory: root,
    klexVersion: '0.42.0',
    stores: [store],
  });
  try {
    await local.start();
  } finally {
    await local.close();
  }
}
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('registered memory writer state', () => {
  it('creates state after preflight and preserves unknown fields across updates/restarts', async () => {
    const { root, file } = await fixture();
    await startup(root);
    const state = createWriterState(dirname(file));
    await state.start();
    await state.update((draft) => {
      draft.initialized = true;
      draft.cursor = 'history:cursor';
      draft.pendingThrough = 'history:pending';
      draft.future = { keep: true };
    });
    const before = await readFile(file, 'utf8');
    await startup(root);
    await startup(root);
    expect(await readFile(file, 'utf8')).toBe(before);
    const restored = createWriterState(dirname(file));
    await restored.start();
    expect(restored.get()).toMatchObject({
      initialized: true,
      cursor: 'history:cursor',
      pendingThrough: 'history:pending',
      future: { keep: true },
    });
    await restored.update((draft) => {
      draft.cursor = 'history:new';
    });
    expect(restored.get().future).toEqual({ keep: true });
    expect(JSON.parse(await readFile(file, 'utf8'))._klex).toMatchObject({
      schemaVersion: 1,
      compatibilityVersion: 7,
      minimumKlexVersion: '0.42.0',
    });
  });
  it.each([1, 2, 3, 4, 5, 6])(
    'raises compatibility %s of existing state; the startup migration then flattens notes',
    async (compatibilityVersion) => {
      const { root, file } = await fixture();
      await writeFile(
        file,
        JSON.stringify({
          initialized: true,
          cursor: 'history:cursor',
          pendingThrough: null,
          _klex: {
            store: 'memory-writer-state',
            schemaVersion: 1,
            compatibilityVersion,
            minimumKlexVersion:
              compatibilityVersion === 1 ? '0.33.0' : '0.37.1',
            writtenByKlexVersion: '0.38.0',
          },
        }),
      );
      const entitiesRoot = join(dirname(file), 'entities');
      const entityFile = join(entitiesRoot, 'person/Alex Smith.md');
      await mkdir(dirname(entityFile), { recursive: true });
      await writeFile(
        entityFile,
        '---\nFormatVersion: 5\nCreatedAt: 2026-11-17T10:00:00.000Z\nLastUpdatedAt: 2026-11-17T11:00:00.000Z\nLastReadAt: null\nLinkedIdentities: []\nLoadOn: []\nRelatedTo:\n  - "[[project/Klex|works on (80)]]"\nTrustScore: 2\nAuthorityScore: 5\n---\n\n## General\n\n- Engineer [old](history:abc)\n',
      );
      await startup(root);
      // The writer store refuses notes until the startup migration converts them.
      await expect(createEntityStore(entitiesRoot).start()).rejects.toThrow(
        'not migrated yet',
      );
      const migration = createEntityStore(entitiesRoot, { migrate: true });
      await migration.start();
      const migrated = join(entitiesRoot, 'Alex Smith.md');
      // `project/Klex` does not exist: the link is dropped and reported.
      expect(migration.get('Alex Smith')?.frontmatter).toMatchObject({
        Tags: ['person'],
        RelatedTo: [],
      });
      const note = await readFile(migrated, 'utf8');
      expect(note).toContain('FormatVersion: 9');
      await expect(readFile(entityFile, 'utf8')).rejects.toThrow('ENOENT');
      const upgraded = JSON.parse(await readFile(file, 'utf8'));
      expect(upgraded.cursor).toBe('history:cursor');
      expect(upgraded._klex).toMatchObject({
        compatibilityVersion: 7,
        minimumKlexVersion: '0.42.0',
      });
      const before = await readFile(file, 'utf8');
      await startup(root);
      expect(await readFile(file, 'utf8')).toBe(before);
      // Released older readers refuse compatibility 6 before touching any file.
      for (const [old, klexVersion, minimumKlexVersion] of [
        [2, '0.38.0', '0.37.1'],
        [3, '0.38.1', '0.38.1'],
        [4, '0.38.1', '0.38.1'],
        [5, '0.39.0', '0.38.2'],
      ] as const) {
        const oldReader = createLocalData({
          logging,
          dataDirectory: root,
          klexVersion,
          stores: [
            {
              ...MEMORY_WRITER_STORE_DEFINITION,
              compatibilityVersion: old,
              minimumKlexVersion,
            },
          ],
        });
        try {
          await expect(oldReader.start()).rejects.toThrow();
        } finally {
          await oldReader.close();
        }
      }
      expect(await readFile(file, 'utf8')).toBe(before);
      expect(await readFile(migrated, 'utf8')).toBe(note);
      const restarted = createEntityStore(entitiesRoot);
      await restarted.start();
      expect(await readFile(migrated, 'utf8')).toBe(note);
    },
  );
  it('upgrades released format-7 documents through registered startup and rejects v0.39.0 before mutation', async () => {
    const { root, file } = await fixture();
    const original = JSON.stringify({
      initialized: true,
      cursor: 'history:cursor',
      pendingThrough: 'history:pending',
      future: { keep: true },
      _klex: {
        store: 'memory-writer-state',
        schemaVersion: 1,
        compatibilityVersion: 5,
        minimumKlexVersion: '0.38.2',
        writtenByKlexVersion: '0.39.0',
      },
    });
    await writeFile(file, original);
    const entityFile = join(dirname(file), 'entities/Ada.md');
    await mkdir(dirname(entityFile), { recursive: true });
    const old =
      '---\nFormatVersion: 7\nTags: [people]\nCreatedAt: 2026-11-17T10:00:00.000Z\nLastUpdatedAt: 2026-11-17T11:00:00.000Z\nLastReadAt: null\nLinkedIdentities: []\nLoadOn: []\nTrustScore: 2\nAuthorityScore: 5\nuses:\n  - "[[learning/deploy/SKILL.md]]"\n---\n\n## General\n\n- Engineer [old](history:abc)\n';
    await writeFile(entityFile, old);
    await startup(root);
    expect(await readFile(entityFile, 'utf8')).toBe(old);
    const logger = { info: () => undefined, warn: () => undefined };
    await migrateMemoryDocuments(root, logger);
    const bytes = await readFile(entityFile, 'utf8');
    expect(bytes).toContain('FormatVersion: 9');
    expect(bytes).toContain('uses:\n  - "[[learning/deploy/SKILL.md]]"');
    const state = createWriterState(dirname(file));
    await state.start();
    expect(state.get()).toEqual({
      initialized: true,
      cursor: 'history:cursor',
      pendingThrough: 'history:pending',
      future: { keep: true },
    });
    const before = await readFile(file, 'utf8');
    const oldReader = createLocalData({
      logging,
      dataDirectory: root,
      klexVersion: '0.39.0',
      stores: [
        {
          ...MEMORY_WRITER_STORE_DEFINITION,
          compatibilityVersion: 5,
          minimumKlexVersion: '0.38.2',
        },
      ],
    });
    try {
      await expect(oldReader.start()).rejects.toThrow();
    } finally {
      await oldReader.close();
    }
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readFile(entityFile, 'utf8')).toBe(bytes);
    await startup(root);
    await migrateMemoryDocuments(root, logger);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readFile(entityFile, 'utf8')).toBe(bytes);
  });
  it.each([7, 8])(
    'replays format-%s snapshots without upgrading before the compatibility marker',
    async (format) => {
      const { root, file } = await fixture();
      const entitiesRoot = join(dirname(file), 'entities');
      await mkdir(entitiesRoot, { recursive: true });
      const entityFile = join(entitiesRoot, 'Ada.md');
      const content = `---\nFormatVersion: ${format}\nTags: [people]\nCreatedAt: 2026-11-17T10:00:00.000Z\nLastUpdatedAt: 2026-11-17T11:00:00.000Z\nLastReadAt: null\nLinkedIdentities: []\nLoadOn: []\nTrustScore: 2\nAuthorityScore: 5\n---\n\n## General\n\n- Engineer [old](history:abc)\n`;
      await writeFile(
        join(entitiesRoot, '.moves.json'),
        JSON.stringify({
          moves: [{ from: 'Old Ada', to: 'Ada', path: 'Old Ada.md' }],
          documents: [{ id: 'Ada', content }],
        }),
      );
      await startup(root);
      await expect(readFile(file, 'utf8')).rejects.toThrow('ENOENT');
      await expect(
        createEntityStore(entitiesRoot, {
          migrate: true,
          beforeConversionWrite: async () => {
            expect(await readFile(entityFile, 'utf8')).toBe(content);
            throw new Error('injected marker failure');
          },
        }).start(),
      ).rejects.toThrow('injected marker failure');
      expect(await readFile(entityFile, 'utf8')).toBe(content);
      await expect(readFile(file, 'utf8')).rejects.toThrow('ENOENT');
      const logger = { info: () => undefined, warn: () => undefined };
      await migrateMemoryDocuments(root, logger);
      const bytes = await readFile(entityFile, 'utf8');
      expect(bytes).toContain('FormatVersion: 9');
      expect(JSON.parse(await readFile(file, 'utf8'))._klex).toMatchObject({
        compatibilityVersion: 7,
        minimumKlexVersion: '0.42.0',
      });
      const oldReader = createLocalData({
        logging,
        dataDirectory: root,
        klexVersion: '0.41.0',
        stores: [
          {
            ...MEMORY_WRITER_STORE_DEFINITION,
            compatibilityVersion: 5,
            minimumKlexVersion: '0.38.2',
          },
        ],
      });
      try {
        await expect(oldReader.start()).rejects.toThrow();
      } finally {
        await oldReader.close();
      }
      await startup(root);
      await migrateMemoryDocuments(root, logger);
      expect(await readFile(entityFile, 'utf8')).toBe(bytes);
    },
  );
  it('writes the compatibility marker before moving notes when no writer state exists', async () => {
    const { root, file } = await fixture();
    const entityFile = join(dirname(file), 'entities/person/Ada.md');
    await mkdir(dirname(entityFile), { recursive: true });
    await writeFile(
      entityFile,
      '---\nFormatVersion: 5\nCreatedAt: 2026-11-17T10:00:00.000Z\nLastUpdatedAt: 2026-11-17T11:00:00.000Z\nLastReadAt: null\nLinkedIdentities: []\nLoadOn: []\nRelatedTo: []\nTrustScore: 2\nAuthorityScore: 5\n---\n\n## General\n\n- Engineer [old](history:abc)\n',
    );
    await startup(root);
    await expect(readFile(file, 'utf8')).rejects.toThrow('ENOENT');
    const logger = { info: () => undefined, warn: () => undefined };
    await migrateMemoryDocuments(root, logger, { dryRun: true });
    await expect(readFile(file, 'utf8')).rejects.toThrow('ENOENT');
    await migrateMemoryDocuments(root, logger);
    expect(JSON.parse(await readFile(file, 'utf8'))._klex).toMatchObject({
      compatibilityVersion: 7,
    });
    await expect(readFile(entityFile, 'utf8')).rejects.toThrow('ENOENT');
    const oldReader = createLocalData({
      logging,
      dataDirectory: root,
      klexVersion: '0.38.0',
      stores: [
        {
          ...MEMORY_WRITER_STORE_DEFINITION,
          compatibilityVersion: 2,
          minimumKlexVersion: '0.37.1',
        },
      ],
    });
    try {
      await expect(oldReader.start()).rejects.toThrow();
    } finally {
      await oldReader.close();
    }
  });
  it('migrates already-flat event rules at startup and marks compatibility before publishing', async () => {
    const { root, file } = await fixture();
    const entityFile = join(dirname(file), 'entities/Ada.md');
    await mkdir(dirname(entityFile), { recursive: true });
    const old =
      '---\nFormatVersion: 7\nTags: [people/coworkers]\nCreatedAt: 2026-11-17T10:00:00.000Z\nLastUpdatedAt: 2026-11-17T11:00:00.000Z\nLastReadAt: null\nLinkedIdentities: []\nLoadOn:\n  - type: pushNotificationMetadataPattern\n    server: slack\n    conditions:\n      - path: metadata.userId\n        match: exact\n        value: U1\nTrustScore: 2\nAuthorityScore: 5\n---\n\n## General\n\n- Engineer [old](history:abc)\n';
    await writeFile(entityFile, old);
    await startup(root);
    const logger = { info: () => undefined, warn: () => undefined };
    await migrateMemoryDocuments(root, logger, { dryRun: true });
    expect(await readFile(entityFile, 'utf8')).toBe(old);
    await expect(readFile(file, 'utf8')).rejects.toThrow('ENOENT');
    await expect(
      createEntityStore(dirname(entityFile)).start(),
    ).rejects.toThrow('not migrated yet');
    await migrateMemoryDocuments(root, logger);
    const bytes = await readFile(entityFile, 'utf8');
    expect(bytes).toContain('eventDataPattern');
    expect(bytes).toContain('metadata.userId');
    expect(bytes).toContain('people/coworkers');
    expect(bytes).toContain('Engineer [old](history:abc)');
    expect(
      JSON.parse(await readFile(file, 'utf8'))._klex.compatibilityVersion,
    ).toBe(7);
    await startup(root);
    await migrateMemoryDocuments(root, logger);
    expect(await readFile(entityFile, 'utf8')).toBe(bytes);
  });
  it.each(['newer', 'invalid'])(
    'rejects %s data before mutation',
    async (kind) => {
      const { root, file } = await fixture();
      const payload = {
        initialized: kind === 'invalid' ? 'not-boolean' : true,
        cursor: null,
        pendingThrough: null,
        _klex: {
          store: 'memory-writer-state',
          schemaVersion: kind === 'newer' ? 2 : 1,
          compatibilityVersion: 1,
          minimumKlexVersion: '0.33.0',
          writtenByKlexVersion: '0.33.0',
        },
      };
      const before = JSON.stringify(payload);
      await writeFile(file, before);
      await expect(startup(root)).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toBe(before);
    },
  );
});
