import type {
  Skill,
  SkillListing,
} from '@modelcontextprotocol/client/ext/skills';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModuleLogger } from '@stagewise/logger';

import {
  type McpSkillLimits,
  type McpSkillsTrust,
  resolveMcpSkillLimits,
} from '@/config';

import type { McpSkillsClient } from '../connection';
import { mcpSkillsTrust } from '../mcp';
import { McpSkillCatalog, namespacesFor, referenceName } from './catalog';

const DIGEST = `sha256:${'0'.repeat(64)}`;

function skill(
  name: string,
  options: {
    description?: string;
    size?: number;
    files?: Record<string, number>;
    dynamic?: boolean;
    root?: string;
  } = {},
): Skill {
  const root = options.root ?? `skill://s/${name}`;
  const uri = `${root}/SKILL.md`;
  return {
    uri,
    frontmatter: {
      name,
      description: options.description ?? `Use ${name}.`,
    },
    resources: options.dynamic
      ? 'dynamic'
      : [
          { uri, digest: DIGEST, size: options.size ?? 100 },
          ...Object.entries(options.files ?? {}).map(([path, size]) => ({
            uri: `${root}/${path}`,
            digest: DIGEST,
            size,
          })),
        ],
  };
}

function client(
  skills: () => Skill[],
  overrides: Partial<McpSkillsClient> = {},
): McpSkillsClient & { lists: number } {
  const value = {
    lists: 0,
    async list(): Promise<SkillListing> {
      value.lists++;
      return { skills: skills(), invalid: [] };
    },
    async read(entry: Skill, ref?: string) {
      const text = `${entry.frontmatter.name}:${ref ?? 'body'}`;
      return {
        uri: entry.uri,
        bytes: new TextEncoder().encode(text),
        text,
        verified: true,
        ...(ref === undefined ? { body: `body of ${text}` } : {}),
      };
    },
    ...overrides,
  };
  return value;
}

const warnings: unknown[] = [];
const logger = {
  debug() {},
  info() {},
  warn: (data: unknown) => warnings.push(data),
  error() {},
} as unknown as ModuleLogger;

function catalog(
  servers: { name: string; trust: McpSkillsTrust }[],
  limits: Partial<McpSkillLimits> = {},
) {
  const config = { servers, limits: resolveMcpSkillLimits(limits) };
  const value = new McpSkillCatalog({
    logger,
    limits: () => config.limits,
    servers: () => config.servers,
  });
  return { catalog: value, config };
}

const names = (count: number, prefix: string) =>
  Array.from({ length: count }, (_, index) =>
    skill(`${prefix}-${String(index).padStart(2, '0')}`),
  );

afterEach(() => {
  warnings.splice(0);
  vi.useRealTimers();
});

describe('McpSkillCatalog', () => {
  it('lists trusted servers first, then external, in config order and by name', async () => {
    const { catalog: skills } = catalog([
      { name: 'third', trust: 'external' },
      { name: 'cloud', trust: 'trusted' },
      { name: 'other', trust: 'external' },
      { name: 'ignored', trust: 'off' },
    ]);
    skills.attach(
      'third',
      client(() => [skill('zeta'), skill('alpha')]),
    );
    skills.attach(
      'other',
      client(() => [skill('beta')]),
    );
    skills.attach(
      'cloud',
      client(() => [skill('setup')]),
    );
    const off = client(() => [skill('hidden')]);
    skills.attach('ignored', off);
    await Promise.all(
      ['third', 'other', 'cloud', 'ignored'].map((server) =>
        skills.refresh(server),
      ),
    );
    expect(skills.list().map((entry) => [entry.id, entry.trust])).toEqual([
      ['mcp-cloud/setup', 'trusted'],
      ['mcp-third/alpha', 'external'],
      ['mcp-third/zeta', 'external'],
      ['mcp-other/beta', 'external'],
    ]);
    expect(off.lists).toBe(0);
  });

  it('applies per-server and total external caps and the trusted cap, reporting drops', async () => {
    const { catalog: skills } = catalog([
      { name: 'cloud', trust: 'trusted' },
      { name: 'a', trust: 'external' },
      { name: 'b', trust: 'external' },
      { name: 'c', trust: 'external' },
    ]);
    skills.attach(
      'cloud',
      client(() => names(105, 'cloud')),
    );
    skills.attach(
      'a',
      client(() => names(12, 'a')),
    );
    skills.attach(
      'b',
      client(() => names(12, 'b')),
    );
    skills.attach(
      'c',
      client(() => names(12, 'c')),
    );
    await Promise.all(['cloud', 'a', 'b', 'c'].map((s) => skills.refresh(s)));
    const listed = skills.list();
    const count = (server: string) =>
      listed.filter((entry) => entry.server === server).length;
    expect([count('cloud'), count('a'), count('b'), count('c')]).toEqual([
      100, 10, 10, 5,
    ]);
    expect(
      listed.filter((entry) => entry.server === 'c').map((e) => e.name),
    ).toEqual(['c-00', 'c-01', 'c-02', 'c-03', 'c-04']);
    expect(skills.status('cloud')?.dropped).toHaveLength(5);
    expect(skills.status('c')?.dropped.map((drop) => drop.name)).toEqual(
      names(7, 'x').map(
        (_, index) => `c-${String(index + 5).padStart(2, '0')}`,
      ),
    );
    expect(warnings).toContainEqual(
      expect.objectContaining({ dropped: expect.any(Array) }),
    );
    expect(skills.omitted().map((entry) => entry.server)).toEqual([
      ...Array(5).fill('cloud'),
      ...Array(2).fill('a'),
      ...Array(2).fill('b'),
      ...Array(7).fill('c'),
    ]);
  });

  it('loads omitted skills under the same checks, but never refused ones', async () => {
    let verified = true;
    const { catalog: skills, config } = catalog(
      [{ name: 's', trust: 'external' }],
      { externalPerServer: 1 },
    );
    skills.attach(
      's',
      client(
        () => [skill('a'), skill('b'), skill('big', { size: 64 * 1024 + 1 })],
        {
          read: async (entry) => ({
            uri: entry.uri,
            bytes: new Uint8Array(1),
            verified,
            body: `body of ${entry.frontmatter.name}`,
          }),
        },
      ),
    );
    await skills.refresh('s');
    expect(skills.list().map((entry) => entry.id)).toEqual(['mcp-s/a']);
    expect(skills.omitted()).toEqual([
      expect.objectContaining({ id: 'mcp-s/b', trust: 'external' }),
    ]);
    expect(skills.refused('mcp-s')).toMatchObject({
      server: 's',
      trust: 'external',
      drops: [{ name: 'big', reason: expect.stringContaining('larger') }],
    });
    verified = false;
    await expect(skills.load('mcp-s/b')).rejects.toThrow(/no digest/);
    verified = true;
    expect(await skills.load('mcp-s/b')).toBe('body of b');
    expect(skills.cachedBody('mcp-s/b')).toBe('body of b');
    await expect(skills.load('mcp-s/big')).rejects.toThrow(/Unknown MCP skill/);

    config.servers = [{ name: 's', trust: 'off' }];
    skills.reconfigure();
    expect(skills.omitted()).toEqual([]);
    expect(skills.refused('mcp-s')).toBeUndefined();
    await expect(skills.load('mcp-s/b')).rejects.toThrow(/Unknown MCP skill/);
  });

  it('drops invalid entries with reasons and truncates long descriptions', async () => {
    const { catalog: skills } = catalog([{ name: 's', trust: 'external' }], {
      nameLength: 10,
    });
    skills.attach(
      's',
      client(() => [
        skill('ok', { description: `  ${'word '.repeat(300)}` }),
        skill('much-too-long-name'),
        skill('dynamic', { dynamic: true }),
        skill('big', { size: 64 * 1024 + 1 }),
        skill('heavy', { files: { 'data.bin': 1024 * 1024 } }),
        skill('ok', { root: 'skill://s/zz-copy' }),
      ]),
    );
    await skills.refresh('s');
    const [entry] = skills.list();
    expect(skills.list()).toHaveLength(1);
    expect(entry!.description).toHaveLength(1024);
    expect(entry!.description.endsWith('…')).toBe(true);
    const status = skills.status('s')!;
    expect(status.truncated).toEqual(['ok']);
    expect(status.dropped.map((drop) => [drop.name, drop.reason])).toEqual([
      ['big', 'SKILL.md is larger than 65536 bytes'],
      ['dynamic', 'dynamic skills have no digest manifest to verify'],
      ['heavy', 'files total more than 1048576 bytes'],
      ['much-too-long-name', 'name longer than 10 characters'],
      ['ok', 'another skill of this server has the same name'],
    ]);
  });

  it('loads lazily, refuses unverified files, and caches per version', async () => {
    let version = 1;
    let reads = 0;
    const { catalog: skills } = catalog([{ name: 's', trust: 'trusted' }]);
    const fake = client(
      () => [
        skill('pdf', { size: version, files: { 'references/FORMS.md': 9 } }),
      ],
      {
        read: async (entry, ref) => {
          reads++;
          return {
            uri: entry.uri,
            bytes: new Uint8Array(1),
            text: `v${version}`,
            verified: ref !== 'references/FORMS.md',
            body: `body v${version}`,
          };
        },
      },
    );
    skills.attach('s', fake);
    await skills.refresh('s');
    expect(skills.list()[0]!.references).toEqual(['FORMS']);
    expect(skills.cachedBody('mcp-s/pdf')).toBeUndefined();
    expect(await skills.load('mcp-s/pdf')).toBe('body v1');
    expect(await skills.load('mcp-s/pdf')).toBe('body v1');
    expect(reads).toBe(1);
    await expect(skills.loadReference('mcp-s/pdf', 'FORMS')).rejects.toThrow(
      /no digest/,
    );
    await expect(skills.loadReference('mcp-s/pdf', 'other')).rejects.toThrow(
      /Unknown reference/,
    );
    version = 2;
    await skills.refresh('s');
    expect(skills.cachedBody('mcp-s/pdf')).toBeUndefined();
    expect(await skills.load('mcp-s/pdf')).toBe('body v2');
  });

  it('refuses a SKILL.md read over the body limit', async () => {
    const { catalog: skills } = catalog([{ name: 's', trust: 'external' }], {
      bodyBytes: 4,
    });
    skills.attach(
      's',
      client(() => [skill('pdf', { size: 4 })], {
        read: async (entry) => ({
          uri: entry.uri,
          bytes: new Uint8Array(5),
          verified: true,
          body: 'x',
        }),
      }),
    );
    await skills.refresh('s');
    await expect(skills.load('mcp-s/pdf')).rejects.toThrow(/exceeds 4 bytes/);
  });

  it('caps references by the skill file limit and refuses an empty body', async () => {
    const { catalog: skills } = catalog([{ name: 's', trust: 'external' }], {
      bodyBytes: 4,
      skillBytes: 16,
    });
    skills.attach(
      's',
      client(() => [skill('pdf', { size: 4, files: { 'FORMS.md': 8 } })], {
        read: async (entry, ref) => ({
          uri: entry.uri,
          bytes: new Uint8Array(ref ? 8 : 1),
          text: ref ? 'forms' : ' ',
          verified: true,
          ...(ref ? {} : { body: ' ' }),
        }),
      }),
    );
    await skills.refresh('s');
    expect(await skills.loadReference('mcp-s/pdf', 'FORMS')).toBe('forms');
    await expect(skills.load('mcp-s/pdf')).rejects.toThrow(/has no body/);
  });

  it('does not let one caller abort a read shared with another', async () => {
    const { catalog: skills } = catalog([{ name: 's', trust: 'trusted' }]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    skills.attach(
      's',
      client(() => [skill('pdf')], {
        read: async (entry, _ref, signal) => {
          await gate;
          signal?.throwIfAborted();
          return {
            uri: entry.uri,
            bytes: new Uint8Array(1),
            verified: true,
            body: 'body',
          };
        },
      }),
    );
    await skills.refresh('s');
    const aborted = new AbortController();
    const first = skills.load('mcp-s/pdf', aborted.signal);
    const second = skills.load('mcp-s/pdf');
    aborted.abort(new Error('turn timed out'));
    await expect(first).rejects.toThrow(/turn timed out/);
    release();
    expect(await second).toBe('body');
  });

  it('coalesces refreshes, keeps the listing on failure and across disconnects, and re-lists on TTL', async () => {
    vi.useFakeTimers();
    let fail = false;
    let current = [skill('one')];
    const fake = client(() => {
      if (fail)
        throw new Error(
          'boom: Authorization: Bearer secret-token refresh_token=other-secret',
        );
      return current;
    });
    const { catalog: skills } = catalog([{ name: 's', trust: 'external' }]);
    skills.attach('s', fake);
    await Promise.all([skills.refresh('s'), skills.refresh('s')]);
    expect(fake.lists).toBe(2);
    const lists = fake.lists;
    fail = true;
    await skills.refresh('s');
    expect(skills.list().map((entry) => entry.name)).toEqual(['one']);
    expect(skills.status('s')?.lastError).toMatch(/^boom: .*\[REDACTED\]/);
    expect(skills.status('s')?.lastError).not.toContain('secret-token');
    expect(skills.status('s')?.lastError).not.toContain('other-secret');
    fail = false;
    current = [skill('two')];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.lists).toBeGreaterThan(lists + 1);
    expect(skills.list().map((entry) => entry.name)).toEqual(['two']);
    skills.detach('s');
    expect(skills.list().map((entry) => entry.name)).toEqual(['two']);
    await expect(skills.load('mcp-s/two')).rejects.toThrow(/unavailable/);
    skills.remove('s');
    expect(skills.list()).toEqual([]);
  });

  it('drops skills when a server is switched off and lists them when enabled again', async () => {
    const { catalog: skills, config } = catalog([{ name: 's', trust: 'off' }]);
    const fake = client(() => [skill('one')]);
    skills.attach('s', fake);
    await skills.refresh('s');
    expect(skills.list()).toEqual([]);
    config.servers = [{ name: 's', trust: 'external' }];
    skills.reconfigure();
    await vi.waitFor(() => expect(skills.list()).toHaveLength(1));
    config.servers = [{ name: 's', trust: 'off' }];
    skills.reconfigure();
    expect(skills.list()).toEqual([]);
  });
});

describe('McpSkillCatalog startup', () => {
  it('waits for the first trusted listing, but not for external servers or forever', async () => {
    vi.useFakeTimers();
    const { catalog: skills } = catalog([
      { name: 'cloud', trust: 'trusted' },
      { name: 'third', trust: 'external' },
    ]);
    let settled = false;
    void skills.ready().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    skills.attach(
      'cloud',
      client(() => [skill('chat')]),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(skills.list().map((entry) => entry.id)).toEqual(['mcp-cloud/chat']);

    const { catalog: down } = catalog([{ name: 'cloud', trust: 'trusted' }]);
    let timedOut = false;
    void down.ready().then(() => {
      timedOut = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(timedOut).toBe(true);
  });
});

describe('MCP skill naming and trust', () => {
  it('derives stable namespaces that cannot collide', () => {
    const namespaces = namespacesFor(['cloud', 'Klex Cloud', 'klex-cloud']);
    expect(namespaces.get('cloud')).toBe('mcp-cloud');
    expect(namespaces.get('Klex Cloud')).toMatch(
      /^mcp-klex-cloud-[0-9a-f]{6}$/,
    );
    expect(namespaces.get('klex-cloud')).toMatch(
      /^mcp-klex-cloud-[0-9a-f]{6}$/,
    );
    expect(namespaces.get('Klex Cloud')).not.toBe(namespaces.get('klex-cloud'));
    const long = `${'a'.repeat(60)}-one`;
    const longer = `${'a'.repeat(60)}-two`;
    const truncated = namespacesFor([long, longer]);
    expect(truncated.get(long)).toHaveLength(64);
    expect(truncated.get(long)).not.toBe(truncated.get(longer));
  });

  it('maps supporting files to loadSkill references', () => {
    expect(referenceName('references/FORMS.md')).toBe('FORMS');
    expect(referenceName('scripts/fill.py')).toBe('scripts/fill.py');
  });

  it('always trusts the Klex Cloud server and leaves others off by default', () => {
    const cloud = 'https://klex.example';
    expect(
      mcpSkillsTrust(
        { url: `${cloud}/api/integrations/cloud/mcp`, skills: 'off' },
        cloud,
      ),
    ).toBe('trusted');
    expect(
      mcpSkillsTrust({ url: `${cloud}/api/integrations/composio/mcp` }, cloud),
    ).toBe('off');
    expect(
      mcpSkillsTrust(
        { url: 'https://other.example/mcp', skills: 'external' },
        cloud,
      ),
    ).toBe('external');
    expect(mcpSkillsTrust({ command: 'node', skills: 'trusted' }, cloud)).toBe(
      'trusted',
    );
    expect(
      mcpSkillsTrust({ url: 'https://other.example/mcp' }, undefined),
    ).toBe('off');
  });
});
