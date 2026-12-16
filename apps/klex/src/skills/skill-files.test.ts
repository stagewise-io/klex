import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModuleLogger } from '@stagewise/logger';

import {
  DESCRIPTION_CASES,
  descriptionCaseFile,
} from './skill-description.fixture';
import { createSkillDocumentStore } from './skill-files';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
});

const directories: string[] = [];
const logger = {
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
} as unknown as ModuleLogger;

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'klex-skill-files-'));
  directories.push(directory);
  return join(directory, 'skills');
}

const skill = { name: 'retry-flaky-build', description: 'd', body: 'b' };

describe('skill store', () => {
  it('writes, updates, reads, and deletes skills', async () => {
    const dir = await root();
    const store = createSkillDocumentStore(dir, logger);
    await store.start();
    await store.write(skill);
    expect(store.get(skill.name)).toEqual(skill);
    expect(
      await readFile(join(dir, skill.name, 'SKILL.md'), 'utf-8'),
    ).toContain('description: "d"');
    await store.write({ ...skill, body: 'updated' });
    expect(store.read(skill.name)).toContain('updated');
    await store.delete(skill.name);
    expect(store.list()).toEqual([]);
    await expect(stat(join(dir, skill.name))).rejects.toThrow();
  });

  it('keeps the previous file and cache when atomic replacement fails', async () => {
    const dir = await root();
    const store = createSkillDocumentStore(dir, logger);
    await store.write(skill);
    const path = join(dir, skill.name, 'SKILL.md');
    const before = await readFile(path, 'utf-8');
    vi.mocked(rename).mockRejectedValueOnce(new Error('replacement blocked'));
    await expect(store.write({ ...skill, body: 'updated' })).rejects.toThrow(
      'replacement blocked',
    );
    expect(store.get(skill.name)).toEqual(skill);
    expect(await readFile(path, 'utf-8')).toBe(before);
    expect(await readdir(join(dir, skill.name))).toEqual(['SKILL.md']);
  });

  it('preserves existing file permissions during atomic updates', async () => {
    const dir = await root();
    const store = createSkillDocumentStore(dir, logger);
    await store.write(skill);
    const path = join(dir, skill.name, 'SKILL.md');
    await chmod(path, 0o600);
    await store.write({ ...skill, body: 'updated' });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(dir, skill.name))).toEqual(['SKILL.md']);
  });

  it.skipIf(process.platform === 'win32')(
    'skips FIFOs on startup and refuses to replace them',
    async () => {
      const dir = await root();
      const path = join(dir, skill.name, 'SKILL.md');
      await mkdir(join(dir, skill.name), { recursive: true });
      execFileSync('mkfifo', [path]);
      const store = createSkillDocumentStore(dir, logger);
      await store.start();
      expect(store.list()).toEqual([]);
      await expect(store.write(skill)).rejects.toThrow(/not a regular file/);
      expect((await lstat(path)).isFIFO()).toBe(true);
      expect(await readdir(join(dir, skill.name))).toEqual(['SKILL.md']);
      expect(store.list()).toEqual([]);
    },
  );

  it('skips symlinked skill files but replaces the link without touching its target', async () => {
    const dir = await root();
    const outside = await root();
    await mkdir(outside, { recursive: true });
    const target = join(outside, 'SKILL.md');
    await writeFile(target, 'external');
    await mkdir(join(dir, skill.name), { recursive: true });
    const path = join(dir, skill.name, 'SKILL.md');
    await symlink(target, path);
    const store = createSkillDocumentStore(dir, logger);
    await store.start();
    expect(store.list()).toEqual([]);
    await store.write(skill);
    expect((await lstat(path)).isFile()).toBe(true);
    expect(await readFile(target, 'utf-8')).toBe('external');
  });

  it('rejects a file swapped for an external symlink when no-follow is unavailable', async () => {
    const dir = await root();
    await createSkillDocumentStore(dir, logger).write(skill);
    const path = join(dir, skill.name, 'SKILL.md');
    const outside = await root();
    await mkdir(outside, { recursive: true });
    const target = join(outside, 'SKILL.md');
    await writeFile(target, await readFile(path));
    const actual =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    const read = vi.fn();
    vi.mocked(open).mockImplementationOnce(async () => {
      await rm(path);
      await symlink(target, path);
      // Simulate Windows: open follows the replacement link without O_NOFOLLOW.
      const handle = await actual.open(path, 'r');
      vi.spyOn(handle, 'readFile').mockImplementation(read);
      return handle;
    });
    const store = createSkillDocumentStore(dir, logger);
    await store.start();
    expect(store.list()).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      {
        skill: skill.name,
        error: expect.objectContaining({
          message: 'File changed while opening',
        }),
      },
      'Skipping skill without readable SKILL.md',
    );
  });

  it('rejects invalid names and over-length content', async () => {
    const store = createSkillDocumentStore(await root(), logger);
    await expect(store.write({ ...skill, name: '..' })).rejects.toThrow();
    await expect(store.write({ ...skill, name: 'a/b' })).rejects.toThrow();
    await expect(
      store.write({ ...skill, body: 'x'.repeat(5_000) }),
    ).rejects.toThrow(/body too long/);
    await expect(store.delete('../outside')).rejects.toThrow();
  });

  it('skips and keeps corrupt folders, and reloads from disk', async () => {
    const dir = await root();
    const first = createSkillDocumentStore(dir, logger);
    await first.write(skill);
    await mkdir(join(dir, 'corrupt'));
    await writeFile(join(dir, 'corrupt', 'SKILL.md'), 'garbage');
    await mkdir(join(dir, 'empty'));

    const second = createSkillDocumentStore(dir, logger);
    await second.start();
    expect(second.list()).toEqual([skill]);
    expect(await readFile(join(dir, 'corrupt', 'SKILL.md'), 'utf-8')).toBe(
      'garbage',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      { skill: 'corrupt', reason: 'missing front matter' },
      'Skipping malformed skill',
    );
  });

  it('serializes concurrent writes to the same skill', async () => {
    const dir = await root();
    const store = createSkillDocumentStore(dir, logger);
    await Promise.all(
      ['one', 'two', 'three'].map((body) => store.write({ ...skill, body })),
    );
    expect(store.get(skill.name)?.body).toBe('three');
    const reloaded = createSkillDocumentStore(dir, logger);
    await reloaded.start();
    expect(reloaded.get(skill.name)?.body).toBe('three');
  });

  it('refuses to write through a symlinked skill folder', async () => {
    const dir = await root();
    const outside = await root();
    await mkdir(dir, { recursive: true });
    await symlink(outside, join(dir, skill.name));
    const store = createSkillDocumentStore(dir, logger);
    await expect(store.write(skill)).rejects.toThrow(/not a plain directory/);
    await expect(stat(join(outside, 'SKILL.md'))).rejects.toThrow();
  });

  it('refuses a symlinked store root', async () => {
    const outside = await root();
    await mkdir(outside, { recursive: true });
    const dir = await root();
    await symlink(outside, dir);
    const store = createSkillDocumentStore(dir, logger);
    await expect(store.start()).rejects.toThrow(
      /root is not a plain directory/,
    );
    await expect(store.write(skill)).rejects.toThrow(
      /root is not a plain directory/,
    );
    expect(await readdir(outside)).toEqual([]);
  });
});

async function writeSkillFolder(
  dir: string,
  name: string,
  content: string,
): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(join(dir, name, 'SKILL.md'), content);
}

const descriptionCases = DESCRIPTION_CASES.map((c) => [c.id, c] as const);

describe('skill store with YAML descriptions', () => {
  it.each(descriptionCases)(
    'loads %s with the full description',
    async (_, c) => {
      const dir = await root();
      await writeSkillFolder(dir, c.id, descriptionCaseFile(c));

      const store = createSkillDocumentStore(dir, logger);
      await store.start();

      expect(store.get(c.id)?.description).toBe(c.description);
    },
  );

  it.each(descriptionCases)(
    'keeps the description of %s when only the body is edited',
    async (_, c) => {
      const dir = await root();
      await writeSkillFolder(dir, c.id, descriptionCaseFile(c));
      const first = createSkillDocumentStore(dir, logger);
      await first.start();
      const loaded = first.get(c.id);
      if (!loaded) throw new Error(`${c.id} did not load`);

      await first.write({ ...loaded, body: '# PDF tools\n\nNew body.' });

      const second = createSkillDocumentStore(dir, logger);
      await second.start();
      expect(second.get(c.id)?.description).toBe(c.description);
    },
  );

  it('says why a skill was skipped', async () => {
    const dir = await root();
    await writeSkillFolder(
      dir,
      'too-long',
      `---\nname: too-long\ndescription: ${'x'.repeat(301)}\n---\n\nBody\n`,
    );
    await writeSkillFolder(
      dir,
      'wrong-folder',
      '---\nname: other-name\ndescription: d\n---\n\nBody\n',
    );
    await writeSkillFolder(
      dir,
      'spaced',
      '---\nname: " spaced "\ndescription: d\n---\n\nBody\n',
    );

    const store = createSkillDocumentStore(dir, logger);
    await store.start();

    expect(store.list()).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      { skill: 'too-long', reason: 'description too long' },
      'Skipping malformed skill',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      {
        skill: 'wrong-folder',
        reason: 'name "other-name" does not match folder "wrong-folder"',
      },
      'Skipping malformed skill',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      {
        skill: 'spaced',
        reason: 'name " spaced " does not match folder "spaced"',
      },
      'Skipping malformed skill',
    );
  });

  it('saves and reloads the same descriptions it accepts', async () => {
    const dir = await root();
    const first = createSkillDocumentStore(dir, logger);
    await first.start();
    const quoted = {
      name: 'quotes',
      description: '> # blockquote helper',
      body: 'Body',
    };
    await first.write(quoted);

    const second = createSkillDocumentStore(dir, logger);
    await second.start();
    expect(second.get('quotes')).toEqual(quoted);
  });

  it('loads a multi-line description over the limit, warns, and lets it be shortened', async () => {
    const dir = await root();
    const words = 'Extract text and tables. '.repeat(14).trim();
    const folded = `---\nname: long\ndescription: >\n  ${words}\n---\n\nBody\n`;
    await writeSkillFolder(dir, 'long', folded);
    await writeSkillFolder(
      dir,
      'long-empty-body',
      folded.replace('name: long', 'name: long-empty-body').replace('Body', ''),
    );
    await writeSkillFolder(
      dir,
      'long-wrong-folder',
      folded.replace('name: long', 'name: other-name'),
    );
    const first = createSkillDocumentStore(dir, logger);
    await first.start();

    expect(words.length).toBeGreaterThan(300);
    expect(first.list().map((skill) => skill.name)).toEqual(['long']);
    expect(first.get('long')?.description).toBe(words);
    expect(logger.warn).toHaveBeenCalledWith(
      { skill: 'long', length: words.length },
      'Skill description is over 300 characters; shorten it',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      { skill: 'long-empty-body', reason: 'empty body' },
      'Skipping malformed skill',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      {
        skill: 'long-wrong-folder',
        reason: 'name "other-name" does not match folder "long-wrong-folder"',
      },
      'Skipping malformed skill',
    );

    await first.write({
      name: 'long',
      description: 'Short text',
      body: 'Body',
    });
    const second = createSkillDocumentStore(dir, logger);
    await second.start();
    expect(second.get('long')?.description).toBe('Short text');
  });

  it('loads a description damaged to ">", warns, and lets it be repaired', async () => {
    const dir = await root();
    await writeSkillFolder(
      dir,
      'damaged',
      '---\nname: "damaged"\ndescription: ">"\n---\n\nBody\n',
    );
    const first = createSkillDocumentStore(dir, logger);
    await first.start();
    expect(first.get('damaged')?.description).toBe('>');
    expect(logger.warn).toHaveBeenCalledWith(
      { skill: 'damaged', description: '>' },
      'Skill description is only a YAML block symbol; rewrite it',
    );

    await first.write({
      name: 'damaged',
      description: 'Fixed text',
      body: 'Body',
    });
    const second = createSkillDocumentStore(dir, logger);
    await second.start();
    expect(second.get('damaged')?.description).toBe('Fixed text');
  });
});
