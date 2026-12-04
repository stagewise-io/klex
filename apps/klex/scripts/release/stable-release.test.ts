import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  calculateNextStableVersion,
  extractChangelogSection,
  findLatestStableTag,
  generateChangelogSection,
  inferVersionBump,
  parseConventionalCommit,
  prependChangelog,
  readReleaseHistory,
} from './stable-release';

const temporaryRepositories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRepositories
      .splice(0)
      .map((repo) => rm(repo, { force: true, recursive: true })),
  );
});

const commit = (
  subject: string,
  options: { breaking?: boolean; type?: string } = {},
) => ({
  body: options.breaking ? 'BREAKING CHANGE: incompatible' : '',
  breaking: options.breaking ?? false,
  ...(options.breaking ? { breakingDescription: 'incompatible' } : {}),
  hash: '1234567890abcdef',
  scope: 'klex',
  shortHash: '1234567',
  subject,
  type: options.type ?? 'fix',
});

describe('stable release versioning', () => {
  it('selects the highest stable tag and ignores nightlies', () => {
    expect(
      findLatestStableTag([
        'v0.4.0-nightly20260904c001',
        'v0.2.10',
        'v0.10.0',
        'channel-nightly',
        'v01.20.0',
      ]),
    ).toBe('v0.10.0');
    expect(
      findLatestStableTag(
        [
          'desktop-v0.1.1-nightly.20261204.1',
          'desktop-channel-stable',
          'desktop-v0.2.0',
          'v0.44.0',
        ],
        'desktop-v',
      ),
    ).toBe('desktop-v0.2.0');
    expect(
      findLatestStableTag(['desktop-v0.1.1-nightly.20261204.1'], 'desktop-v'),
    ).toBeNull();
  });

  it.each([
    [[commit('feature', { type: 'feat' })], 'minor'],
    [[commit('breaking', { breaking: true })], 'minor'],
    [[commit('bug')], 'patch'],
    [[commit('docs', { type: 'docs' })], 'patch'],
  ] as const)('infers %s as %s', (commits, expected) => {
    expect(inferVersionBump(commits)).toBe(expected);
  });

  it('rejects an empty release', () => {
    expect(() => inferVersionBump([])).toThrow('No conventional klex commits');
  });

  it.each([
    ['0.2.3', 'patch', '0.2.4'],
    ['0.2.3', 'minor', '0.3.0'],
  ] as const)('bumps %s with %s to %s', (current, bump, expected) => {
    expect(calculateNextStableVersion(current, bump)).toBe(expected);
  });

  it.each(['1.0.0', '2.3.4'])('refuses the post-1.0 version %s', (version) => {
    expect(() => calculateNextStableVersion(version, 'patch')).toThrow(
      'must remain below 1.0.0',
    );
  });

  it.each([
    'klex,mcp-extension-realtime-media',
    'mcp-extension-realtime-media,klex',
  ])('parses a feature with klex in the scope list %s', (scope) => {
    const parsed = parseConventionalCommit(
      'abcdef012345',
      `feat(${scope}): add call-local context`,
      '',
    );
    expect(parsed).toMatchObject({
      scope,
      subject: 'add call-local context',
      type: 'feat',
      breaking: false,
    });
    expect(inferVersionBump(parsed ? [parsed] : [])).toBe('minor');
  });

  it('preserves breaking changes and custom scope selection in scope lists', () => {
    expect(
      parseConventionalCommit(
        'abc',
        'fix(klex,agent-admin-api)!: replace protocol',
        'BREAKING CHANGE: old clients fail',
        'agent-admin-api',
      ),
    ).toMatchObject({
      breaking: true,
      breakingDescription: 'old clients fail',
      scope: 'klex,agent-admin-api',
      type: 'fix',
    });
  });

  it.each([
    'feat: no scope',
    'feat(klex-machine,agent-admin-api): unrelated scopes',
    'feat(not-klex,klex-extra): similar scopes',
    'feat(klex/agent-admin-api): slash-separated scopes',
  ])('ignores commits without an exact klex scope: %s', (subject) => {
    expect(parseConventionalCommit('abc', subject, '')).toBeNull();
  });

  it('parses only conventional klex commits', () => {
    expect(
      parseConventionalCommit(
        'abcdef012345',
        'feat(klex)!: replace protocol',
        'BREAKING CHANGE: old clients fail',
      ),
    ).toMatchObject({
      breaking: true,
      subject: 'replace protocol',
      type: 'feat',
    });
    expect(parseConventionalCommit('abc', 'fix(logger): nope', '')).toBeNull();
    expect(parseConventionalCommit('abc', 'not conventional', '')).toBeNull();
  });
});

describe('stable changelog', () => {
  it('groups generated notes and prepends curated text', () => {
    const section = generateChangelogSection(
      '0.2.0',
      [
        commit('break it', { breaking: true }),
        commit('add it', { type: 'feat' }),
        commit('fix it'),
        commit('speed it up', { type: 'perf' }),
      ],
      '2026-09-04',
      'Operator context.\n\n## Migration details\n\nKeep this nested heading.',
    );
    expect(section).toContain('Operator context.');
    expect(section).toContain('### Breaking Changes');
    expect(section).toContain('### Features');
    expect(section).toContain('### Bug Fixes');
    expect(section).toContain('### Other Changes');
  });

  it('rejects impossible changelog dates', () => {
    expect(() =>
      generateChangelogSection('0.2.0', [commit('fix it')], '2026-02-31'),
    ).toThrow('Invalid changelog date');
  });

  it('prepends and extracts exactly one matching section', () => {
    const oldSection = generateChangelogSection(
      '0.1.0',
      [commit('old')],
      '2026-09-01',
    );
    const newSection = generateChangelogSection(
      '0.1.1',
      [commit('new')],
      '2026-09-04',
      '## Migration details\n\nKeep this nested heading.',
    );
    const changelog = prependChangelog(
      prependChangelog('', oldSection),
      newSection,
    );
    expect(extractChangelogSection(changelog, '0.1.1')).toBe(newSection);
    expect(() => extractChangelogSection(changelog, '0.9.9')).toThrow(
      'found 0',
    );
    expect(() =>
      extractChangelogSection(`${changelog}\n${newSection}`, '0.1.1'),
    ).toThrow('found 2');
  });
});

describe('git release history', () => {
  it('uses all history for a first release and a stable tag thereafter', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'klex-release-git-'));
    temporaryRepositories.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    await mkdir(path.join(repo, 'src'));
    await writeFile(path.join(repo, 'src/file'), 'one');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'feat(klex): first'], { cwd: repo });
    expect(
      readReleaseHistory(repo).commits.map((entry) => entry.subject),
    ).toEqual(['first']);
    execFileSync('git', ['tag', 'v0.1.0'], { cwd: repo });
    execFileSync('git', ['tag', 'v0.1.1-nightly20260904c001'], { cwd: repo });
    await writeFile(path.join(repo, 'src/file'), 'two');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'fix(klex): second'], { cwd: repo });
    const history = readReleaseHistory(repo);
    expect(history.lastStableTag).toBe('v0.1.0');
    expect(history.commits.map((entry) => entry.subject)).toEqual(['second']);
    expect(await readFile(path.join(repo, 'src/file'), 'utf8')).toBe('two');
  });

  it('reads another product by tag prefix and scope', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'klex-release-git-'));
    temporaryRepositories.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    const commitEmpty = (message: string) =>
      execFileSync('git', ['commit', '--allow-empty', '-qm', message], {
        cwd: repo,
      });
    commitEmpty('feat(desktop): first');
    execFileSync('git', ['tag', 'desktop-v0.1.0'], { cwd: repo });
    execFileSync('git', ['tag', 'desktop-v0.1.1-nightly.20261204.1'], {
      cwd: repo,
    });
    commitEmpty('feat(klex): unrelated');
    execFileSync('git', ['tag', 'v0.9.0'], { cwd: repo });
    commitEmpty('fix(desktop): second');
    const history = readReleaseHistory(repo, {
      scope: 'desktop',
      tagPrefix: 'desktop-v',
    });
    expect(history.lastStableTag).toBe('desktop-v0.1.0');
    expect(history.tags.sort()).toEqual([
      'desktop-v0.1.0',
      'desktop-v0.1.1-nightly.20261204.1',
    ]);
    expect(history.commits.map((entry) => entry.subject)).toEqual(['second']);
  });
});
