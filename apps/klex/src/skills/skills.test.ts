import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModuleLogger } from '@stagewise/logger';

import { serializeSkill } from './skill-format';
import { createSkillRegistry, SkillValidationError } from './skills';
import { MAX_METADATA_BYTES } from './skills-config';

const directories: string[] = [];
const logger = {
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
} as unknown as ModuleLogger;

afterEach(async () => {
  vi.clearAllMocks();
  vi.useRealTimers();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function dataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'klex-skill-registry-'));
  directories.push(directory);
  return directory;
}

async function started(directory?: string) {
  const dir = directory ?? (await dataDirectory());
  const registry = createSkillRegistry({ dataDirectory: dir, logger });
  await registry.start();
  return { registry, dir };
}

async function readRegistryFile(dir: string) {
  return JSON.parse(
    await readFile(join(dir, 'skills', 'registry.json'), 'utf8'),
  ) as {
    turn: number;
    skills: Record<string, Record<string, unknown>>;
  };
}

const content = { description: 'Fix the build.', body: 'Run pnpm build.' };

describe('skill references', () => {
  it('snapshots complete documents and metadata behind queued mutations', async () => {
    const { registry } = await started();
    registry.claimNamespace('memory', 'learning');
    const learning = registry.forNamespace('learning');
    const write = learning.put('deploy', content);
    const read = registry.snapshot();
    await write;
    const captured = await read;
    expect(captured[0]!.body).toBe(content.body);
    const metadata = learning.setMetadata('deploy', {
      loadOn: [{ type: 'contentPattern', pattern: 'deploy' }],
    });
    const next = registry.snapshot();
    await metadata;
    expect((await next)[0]!.metadata.loadOn).toHaveLength(1);
    expect(captured[0]!.metadata.loadOn).toBeUndefined();
  });
  it('writes, reloads, limits and deletes reference files with the skill', async () => {
    const { registry, dir } = await started();
    registry.claimNamespace('memory', 'learning');
    const learning = registry.forNamespace('learning');
    await learning.put('deploy', content);
    expect(await learning.putReference('missing', 'x', 'text')).toBeNull();
    await expect(
      learning.putReference('deploy', '../escape', 'text'),
    ).rejects.toBeInstanceOf(SkillValidationError);
    const skill = await learning.putReference('deploy', 'examples', 'Example');
    expect(skill?.references).toEqual(['examples']);
    expect(
      await readFile(
        join(dir, 'skills', 'learning', 'deploy', 'references', 'examples.md'),
        'utf8',
      ),
    ).toBe('Example\n');
    for (const name of ['a', 'b', 'c', 'd'])
      await learning.putReference('deploy', name, name);
    await expect(
      learning.putReference('deploy', 'e', 'e'),
    ).rejects.toBeInstanceOf(SkillValidationError);

    const { registry: reloaded } = await started(dir);
    expect(reloaded.readReference('learning/deploy', 'examples')).toBe(
      'Example',
    );
    expect(await reloaded.deleteReference('learning/deploy', 'a')).toBe(true);
    expect(reloaded.get('learning/deploy')?.references).toEqual([
      'b',
      'c',
      'd',
      'examples',
    ]);
    expect(await reloaded.delete('learning/deploy')).toBe(true);
    expect(reloaded.readReference('learning/deploy', 'b')).toBeNull();
  });
});

describe('skill registry namespaces', () => {
  it('guards admin and namespace deletions and preflights template replacement', async () => {
    const { registry } = await started();
    registry.claimNamespace('memory', 'learning');
    const learning = registry.forNamespace('learning');
    await learning.put('keep', content);
    await registry.replaceTemplateSkills([{ name: 'keep', ...content }]);
    const remove = registry.addDeletionGuard((id) => {
      throw new Error(`Referenced: ${id}`);
    });
    await expect(registry.delete('learning/keep')).rejects.toThrow(
      SkillValidationError,
    );
    await expect(learning.delete('keep')).rejects.toThrow(
      'Referenced: learning/keep',
    );
    await expect(
      registry.replaceTemplateSkills([{ name: 'new', ...content }]),
    ).rejects.toThrow('Referenced: templates/keep');
    expect(registry.get('templates/new')).toBeNull();
    expect(registry.get('templates/keep')).not.toBeNull();
    expect(learning.get('keep')).not.toBeNull();
    remove();
    expect(await learning.delete('keep')).toBe(true);
    expect(await registry.delete('templates/keep')).toBe(true);
  });
  it('rejects invalid, reserved and foreign-owned namespaces', async () => {
    const { registry } = await started();
    expect(() => registry.claimNamespace('a', 'Bad_Name')).toThrow(/Invalid/);
    expect(() => registry.claimNamespace('a', 'user')).toThrow(/reserved/);
    expect(() => registry.claimNamespace('a', 'templates')).toThrow(/reserved/);
    registry.claimNamespace('a', 'learning');
    registry.claimNamespace('a', 'learning');
    expect(() => registry.claimNamespace('b', 'learning')).toThrow(
      /already claimed by "a"/,
    );
    expect(() => registry.forNamespace('other')).toThrow(/not claimed/);
  });

  it('replaces template skills with files and bookkeeping', async () => {
    const { registry, dir } = await started();
    const skill = (name: string, body = 'Body.') => ({
      name,
      description: `Use for ${name}.`,
      body,
    });
    await registry.replaceTemplateSkills([skill('keep'), skill('drop')]);
    await registry.recordRead('templates/keep');

    await expect(
      registry.replaceTemplateSkills([skill('new'), skill('Bad_Name')]),
    ).rejects.toBeInstanceOf(SkillValidationError);
    expect(registry.get('templates/new')).toBeNull();

    const skills = await registry.replaceTemplateSkills([
      skill('keep'),
      skill('new', '  Trimmed.  '),
    ]);
    expect(skills.map((entry) => [entry.id, entry.body])).toEqual([
      ['templates/keep', 'Body.'],
      ['templates/new', 'Trimmed.'],
    ]);
    expect(registry.get('templates/keep')?.readCount).toBe(1);
    await expect(
      readFile(join(dir, 'skills', 'templates', 'drop', 'SKILL.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(Object.keys((await readRegistryFile(dir)).skills).sort()).toEqual([
      'templates/keep',
      'templates/new',
    ]);

    const reloaded = await started(dir);
    expect(reloaded.registry.list().map((entry) => entry.id)).toEqual([
      'templates/keep',
      'templates/new',
    ]);
  });

  it('puts whole admin skills with references after validating everything', async () => {
    const { registry, dir } = await started();
    const created = await registry.put('user/deploy', content, {
      references: { examples: 'One.', notes: 'Two.' },
      metadata: { importedFrom: 'hermes' },
    });
    expect(created.created).toBe(true);
    expect(created.skill).toMatchObject({
      id: 'user/deploy',
      references: ['examples', 'notes'],
      userEdited: true,
      metadata: { importedFrom: 'hermes' },
    });

    for (const [id, options] of [
      ['templates/deploy', {}],
      ['notes/deploy', {}],
      ['user/Bad_Name', {}],
      ['user/deploy', { references: { '../escape': 'x' } }],
      ['user/deploy', { references: { examples: ' ' } }],
      ['user/deploy', { metadata: { blob: 'x'.repeat(MAX_METADATA_BYTES) } }],
      [
        'user/deploy',
        {
          references: Object.fromEntries(
            ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => [name, 'x']),
          ),
        },
      ],
    ] as const) {
      await expect(
        registry.put(id, { description: 'New.', body: 'New.' }, options),
      ).rejects.toBeInstanceOf(SkillValidationError);
    }
    expect(registry.get('user/deploy')).toMatchObject({
      description: content.description,
      references: ['examples', 'notes'],
    });
    expect(registry.readReference('user/deploy', 'examples')).toBe('One.');

    registry.tick();
    const replaced = await registry.put('user/deploy', content, {
      references: { examples: 'Changed.' },
    });
    expect(replaced.created).toBe(false);
    expect(replaced.skill).toMatchObject({
      references: ['examples'],
      updatedTurn: 1,
      metadata: {},
    });
    await expect(
      readFile(join(dir, 'skills', 'user', 'deploy', 'references', 'notes.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const reloaded = await started(dir);
    expect(reloaded.registry.get('user/deploy')).toMatchObject({
      userEdited: true,
      references: ['examples'],
    });
  });

  it('puts admin learnings like the namespace owner and skips no-ops', async () => {
    const { registry } = await started();
    registry.claimNamespace('memory', 'learning');
    await registry.forNamespace('learning').put('deploy', content);
    await registry.update('learning/deploy', { body: 'Edited.' });
    expect(registry.get('learning/deploy')?.userEdited).toBe(true);

    registry.tick();
    const { skill } = await registry.put('learning/deploy', content);
    expect(skill).toMatchObject({ userEdited: false, updatedTurn: 1 });

    registry.tick();
    const again = await registry.put('learning/deploy', content);
    expect(again.created).toBe(false);
    expect(again.skill.updatedTurn).toBe(1);
    expect(again.skill.updatedAt).toBe(skill.updatedAt);
  });

  it('isolates handles by namespace and qualifies ids', async () => {
    const { registry, dir } = await started();
    registry.claimNamespace('a', 'alpha');
    registry.claimNamespace('b', 'beta');
    const alpha = registry.forNamespace('alpha');
    const beta = registry.forNamespace('beta');

    const skill = await alpha.put('fix-build', content);
    expect(skill).toMatchObject({ id: 'alpha/fix-build', namespace: 'alpha' });
    expect(beta.get('fix-build')).toBeNull();
    expect(beta.list()).toEqual([]);
    expect(await beta.delete('fix-build')).toBe(false);
    expect(alpha.get('fix-build')).not.toBeNull();
    expect(
      await readFile(
        join(dir, 'skills', 'alpha', 'fix-build', 'SKILL.md'),
        'utf8',
      ),
    ).toContain('name: "fix-build"');
  });

  it('resolves bare names to zero, one or many skills', async () => {
    const { registry } = await started();
    registry.claimNamespace('a', 'alpha');
    registry.claimNamespace('b', 'beta');
    await registry.forNamespace('alpha').put('shared', content);
    await registry.forNamespace('beta').put('shared', content);
    await registry.forNamespace('beta').put('unique', content);
    expect(registry.resolveName('missing')).toEqual([]);
    expect(registry.resolveName('unique').map((skill) => skill.id)).toEqual([
      'beta/unique',
    ]);
    expect(registry.resolveName('shared').map((skill) => skill.id)).toEqual([
      'alpha/shared',
      'beta/shared',
    ]);
    expect(registry.list().map((skill) => skill.id)).toEqual([
      'alpha/shared',
      'beta/shared',
      'beta/unique',
    ]);
  });
});

describe('skill registry usage', () => {
  it('moves updated* only on content changes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const { registry } = await started();
    registry.claimNamespace('a', 'alpha');
    const handle = registry.forNamespace('alpha');
    await handle.put('fix-build', content);
    registry.tick();

    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));
    await handle.put('fix-build', { ...content, body: ` ${content.body} ` });
    await handle.setMetadata('fix-build', { sourceEpisodes: ['e1'] });
    expect(handle.get('fix-build')).toMatchObject({
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedTurn: 0,
      metadata: { sourceEpisodes: ['e1'] },
    });

    await handle.put('fix-build', { ...content, body: 'New body.' });
    expect(handle.get('fix-build')).toMatchObject({
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      createdTurn: 0,
      updatedTurn: 1,
      metadata: { sourceEpisodes: ['e1'] },
    });
  });

  it('sets userEdited on admin edits and resets it on namespace edits', async () => {
    const { registry } = await started();
    registry.claimNamespace('a', 'alpha');
    const handle = registry.forNamespace('alpha');
    await handle.put('fix-build', content);
    const edited = await registry.update('alpha/fix-build', {
      body: 'Edited.',
    });
    expect(edited).toMatchObject({ body: 'Edited.', userEdited: true });
    await handle.put('fix-build', { ...content, body: 'Edited.' });
    expect(handle.get('fix-build')?.userEdited).toBe(true);
    await handle.put('fix-build', content);
    expect(handle.get('fix-build')?.userEdited).toBe(false);
    expect(await registry.update('alpha/missing', { body: 'x' })).toBeNull();
    await expect(
      registry.update('alpha/fix-build', { description: ' ' }),
    ).rejects.toThrow(SkillValidationError);
  });

  it('applies seeds only on create and keeps turns at the clock', async () => {
    const { registry } = await started();
    registry.claimNamespace('a', 'alpha');
    registry.tick();
    registry.tick();
    const handle = registry.forNamespace('alpha');
    const seed = {
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-02-01T00:00:00.000Z',
      lastReadAt: '2025-03-01T00:00:00.000Z',
      readCount: 4,
      userEdited: true,
    };
    await handle.put('fix-build', content, { seed });
    expect(handle.get('fix-build')).toMatchObject({
      ...seed,
      createdTurn: 2,
      updatedTurn: 2,
      lastReadTurn: 2,
    });
    await handle.put('fix-build', content, {
      seed: { ...seed, readCount: 99 },
    });
    expect(handle.get('fix-build')?.readCount).toBe(4);
  });

  it('seeds a document that has no persisted bookkeeping yet', async () => {
    const dir = await dataDirectory();
    const folder = join(dir, 'skills', 'alpha', 'fix-build');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'SKILL.md'),
      serializeSkill({ name: 'fix-build', ...content }),
    );
    const { registry } = await started(dir);
    registry.claimNamespace('a', 'alpha');
    const handle = registry.forNamespace('alpha');
    await handle.put('fix-build', content, {
      seed: { createdAt: '2025-01-01T00:00:00.000Z', readCount: 4 },
      durable: true,
    });
    expect(handle.get('fix-build')).toMatchObject({
      createdAt: '2025-01-01T00:00:00.000Z',
      readCount: 4,
    });
    expect(
      (await readRegistryFile(dir)).skills['alpha/fix-build'],
    ).toMatchObject({ readCount: 4 });
  });

  it('keeps seeding listed documents after a sibling persists bookkeeping', async () => {
    const dir = await dataDirectory();
    for (const name of ['first', 'second']) {
      const folder = join(dir, 'skills', 'alpha', name);
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, 'SKILL.md'),
        serializeSkill({ name, ...content }),
      );
    }
    const { registry } = await started(dir);
    registry.claimNamespace('a', 'alpha');
    const handle = registry.forNamespace('alpha');
    // Listing synthesizes stand-in usage for both documents.
    expect(registry.list()).toHaveLength(2);
    const seed = { createdAt: '2025-01-01T00:00:00.000Z', readCount: 4 };
    await handle.put('first', content, { seed, durable: true });
    expect(Object.keys((await readRegistryFile(dir)).skills)).toEqual([
      'alpha/first',
    ]);

    await handle.put('second', content, { seed, durable: true });
    expect(handle.get('second')).toMatchObject(seed);
    expect((await readRegistryFile(dir)).skills['alpha/second']).toMatchObject(
      seed,
    );
  });

  it('rejects oversized or non-object metadata', async () => {
    const { registry } = await started();
    registry.claimNamespace('a', 'alpha');
    const handle = registry.forNamespace('alpha');
    await expect(
      handle.put('fix-build', content, {
        metadata: { blob: 'x'.repeat(MAX_METADATA_BYTES) },
      }),
    ).rejects.toThrow(SkillValidationError);
    expect(handle.get('fix-build')).toBeNull();
    await handle.put('fix-build', content);
    await expect(
      handle.setMetadata('fix-build', [] as unknown as Record<string, unknown>),
    ).rejects.toThrow(SkillValidationError);
    expect(await handle.setMetadata('missing', {})).toBeNull();
  });

  it('records reads', async () => {
    const { registry } = await started();
    registry.claimNamespace('a', 'alpha');
    await registry.forNamespace('alpha').put('fix-build', content);
    registry.tick();
    await registry.recordRead('alpha/fix-build');
    await registry.recordRead('alpha/missing');
    expect(registry.get('alpha/fix-build')).toMatchObject({
      readCount: 1,
      lastReadTurn: 1,
    });
    expect(registry.read('alpha/fix-build')).toContain('Run pnpm build.');
  });
});

describe('skill registry persistence', () => {
  it('creates usage lazily for documents without bookkeeping and prunes orphans', async () => {
    const dir = await dataDirectory();
    const folder = join(dir, 'skills', 'alpha', 'restored');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'SKILL.md'),
      serializeSkill({ name: 'restored', ...content }),
    );
    const first = await started(dir);
    first.registry.claimNamespace('a', 'alpha');
    await first.registry.forNamespace('alpha').put('gone', content);
    await rm(join(dir, 'skills', 'alpha', 'gone'), { recursive: true });

    const second = await started(dir);
    expect(second.registry.get('alpha/gone')).toBeNull();
    expect(second.registry.get('alpha/restored')).toMatchObject({
      readCount: 0,
      createdTurn: 0,
    });
    await second.registry.recordRead('alpha/restored');
    expect(Object.keys((await readRegistryFile(dir)).skills)).toEqual([
      'alpha/restored',
    ]);
  });

  it('persists the clock lazily and on close', async () => {
    const { registry, dir } = await started();
    registry.claimNamespace('a', 'alpha');
    await registry.forNamespace('alpha').put('fix-build', content);
    registry.tick();
    expect((await readRegistryFile(dir)).turn).toBe(0);
    await registry.recordRead('alpha/fix-build');
    expect((await readRegistryFile(dir)).turn).toBe(1);
    registry.tick();
    await registry.close();
    expect((await readRegistryFile(dir)).turn).toBe(2);

    const reopened = await started(dir);
    expect(reopened.registry.currentTurn()).toBe(2);
    expect(reopened.registry.get('alpha/fix-build')).toMatchObject({
      readCount: 1,
      lastReadTurn: 1,
    });
  });

  it('preserves unknown fields', async () => {
    const { registry, dir } = await started();
    registry.claimNamespace('a', 'alpha');
    await registry.forNamespace('alpha').put('fix-build', content);
    const file = JSON.parse(
      await readFile(join(dir, 'skills', 'registry.json'), 'utf8'),
    );
    file.future = { kept: true };
    file.skills['alpha/fix-build'].future = 1;
    await writeFile(join(dir, 'skills', 'registry.json'), JSON.stringify(file));

    const reopened = await started(dir);
    await reopened.registry.recordRead('alpha/fix-build');
    const written = JSON.parse(
      await readFile(join(dir, 'skills', 'registry.json'), 'utf8'),
    );
    expect(written.future).toEqual({ kept: true });
    expect(written.skills['alpha/fix-build'].future).toBe(1);
  });

  it('serializes concurrent mutations in call order', async () => {
    const { registry } = await started();
    registry.claimNamespace('a', 'alpha');
    const handle = registry.forNamespace('alpha');
    await Promise.all([
      handle.put('fix-build', content),
      registry.update('alpha/fix-build', { body: 'Admin.' }),
      handle.setMetadata('fix-build', { n: 1 }),
      registry.recordRead('alpha/fix-build'),
    ]);
    expect(handle.get('fix-build')).toMatchObject({
      body: 'Admin.',
      userEdited: true,
      readCount: 1,
      metadata: { n: 1 },
    });
    expect(await registry.delete('alpha/fix-build')).toBe(true);
    expect(registry.list()).toEqual([]);
  });
});
