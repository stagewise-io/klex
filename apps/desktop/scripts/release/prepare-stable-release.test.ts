import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { prepareStableRelease } from '../../../klex/scripts/release/prepare-stable-release.ts';
import {
  assertAboveReleasedVersions,
  desktopRelease,
} from './prepare-stable-release.ts';
import { extractReleaseNotes } from './release-notes.ts';

const CHANGELOG = `# Changelog

All notable Klex Desktop changes are documented here.
`;

const repositories: string[] = [];

afterEach(() => {
  for (const repo of repositories.splice(0)) {
    rmSync(repo, { force: true, recursive: true });
  }
});

function git(repo: string, ...args: string[]): void {
  execFileSync('git', args, { cwd: repo });
}

/** A desktop app at 0.1.0 with nightly tags only, like before the first stable. */
function createRepository(): string {
  const repo = mkdtempSync(join(tmpdir(), 'klex-desktop-prepare-'));
  repositories.push(repo);
  mkdirSync(join(repo, 'apps/desktop'), { recursive: true });
  mkdirSync(join(repo, '.release-notes'));
  writeFileSync(
    join(repo, 'apps/desktop/package.json'),
    '{\n  "name": "@klex/desktop",\n  "version": "0.1.0"\n}\n',
  );
  writeFileSync(join(repo, 'apps/desktop/CHANGELOG.md'), CHANGELOG);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'feat(desktop): add Klex Desktop tray app');
  git(repo, 'tag', 'desktop-v0.1.1-nightly.20261127.1');
  git(repo, 'commit', '--allow-empty', '-qm', 'fix(desktop): keep pair links');
  git(repo, 'commit', '--allow-empty', '-qm', 'feat(klex): unrelated');
  git(repo, 'tag', 'v0.44.0');
  git(repo, 'tag', 'desktop-v0.1.1-nightly.20261202.1');
  git(repo, 'tag', 'desktop-channel-nightly');
  return repo;
}

function packageVersion(repo: string): string {
  return JSON.parse(
    readFileSync(join(repo, 'apps/desktop/package.json'), 'utf8'),
  ).version;
}

describe('preparing a stable Klex Desktop release', () => {
  it('makes the first stable release from all desktop history, above the nightlies', async () => {
    const repo = createRepository();
    writeFileSync(
      join(repo, '.release-notes/klex-desktop.md'),
      'First stable release.\n',
    );
    const result = await prepareStableRelease({
      date: '2026-12-04',
      product: desktopRelease,
      repoRoot: repo,
      validateVersion: assertAboveReleasedVersions,
    });
    expect(result).toMatchObject({
      bump: 'minor',
      tag: 'desktop-v0.2.0',
      version: '0.2.0',
    });
    expect(packageVersion(repo)).toBe('0.2.0');
    expect(result.notes).toContain('First stable release.');
    expect(result.notes).toContain('add Klex Desktop tray app');
    expect(result.notes).toContain('keep pair links');
    expect(result.notes).not.toContain('unrelated');
    const changelog = readFileSync(
      join(repo, 'apps/desktop/CHANGELOG.md'),
      'utf8',
    );
    expect(changelog.startsWith(CHANGELOG)).toBe(true);
    expect(changelog).toContain('## 0.2.0 (2026-12-04)');
    // The release workflow publishes exactly this section.
    expect(
      `## 0.2.0 (2026-12-04)\n\n${extractReleaseNotes(changelog, '0.2.0')}\n`,
    ).toBe(result.notes);
    expect(() =>
      readFileSync(join(repo, '.release-notes/klex-desktop.md')),
    ).toThrow(/ENOENT/);
  });

  it('reads commits since the latest stable desktop tag', async () => {
    const repo = createRepository();
    writeFileSync(
      join(repo, 'apps/desktop/package.json'),
      '{\n  "name": "@klex/desktop",\n  "version": "0.2.0"\n}\n',
    );
    git(repo, 'commit', '-qam', 'chore(desktop): release 0.2.0');
    git(repo, 'tag', 'desktop-v0.2.0');
    git(repo, 'commit', '--allow-empty', '-qm', 'fix(desktop): later fix');
    const result = await prepareStableRelease({
      date: '2026-12-05',
      product: desktopRelease,
      repoRoot: repo,
      validateVersion: assertAboveReleasedVersions,
    });
    expect(result).toMatchObject({
      bump: 'patch',
      tag: 'desktop-v0.2.1',
      version: '0.2.1',
    });
    expect(result.notes).toContain('later fix');
    expect(result.notes).not.toContain('keep pair links');
  });

  it('refuses a version that would not reach nightly installs', async () => {
    const repo = createRepository();
    git(repo, 'tag', 'desktop-v0.2.0');
    git(repo, 'commit', '--allow-empty', '-qm', 'feat(desktop): later');
    await expect(
      prepareStableRelease({
        date: '2026-12-04',
        product: desktopRelease,
        repoRoot: repo,
        validateVersion: assertAboveReleasedVersions,
      }),
    ).rejects.toThrow('would not sort above the released desktop-v0.2.0');
    expect(packageVersion(repo)).toBe('0.1.0');
    expect(readFileSync(join(repo, 'apps/desktop/CHANGELOG.md'), 'utf8')).toBe(
      CHANGELOG,
    );
  });

  it('runs under plain node with pnpm separators and writes GitHub outputs', () => {
    const repo = createRepository();
    const output = join(repo, 'github-output');
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('./prepare-stable-release.ts', import.meta.url)),
        '--',
        '--repo-root',
        repo,
        '--date',
        '2026-12-04',
        '--github-output',
        output,
      ],
      { stdio: 'pipe' },
    );
    const outputs = readFileSync(output, 'utf8');
    expect(outputs).toContain('version=0.2.0\n');
    expect(outputs).toContain('tag=desktop-v0.2.0\n');
    expect(outputs).toContain('bump=minor\n');
    expect(outputs).toMatch(/^notes<<KLEX_RELEASE_\d+\n## 0\.2\.0 /m);
  }, 30_000);
});
