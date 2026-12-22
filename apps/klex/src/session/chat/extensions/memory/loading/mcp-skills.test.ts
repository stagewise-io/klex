import { SkillVerificationError } from '@modelcontextprotocol/client/ext/skills';
import { describe, expect, it, vi } from 'vitest';

import type {
  McpSkillEntry,
  McpSkillRefusals,
  McpSkillSource,
} from '@/mcp/skills/catalog';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import type { Skill } from '@/skills';

import { createMemoryLoader, materializeSkills } from './loading';
import { withMcpSkills } from './mcp-skills';

const model = { contextSize: 128000 } as never;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } as never;
const message = (id: string, parts: unknown[]): ExtendedUIMessage =>
  ({ id, role: 'user', parts }) as ExtendedUIMessage;
const text = (history: ExtendedUIMessage[]) =>
  materializeSkills(history)
    .flatMap((item) => item.parts)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');

function entry(
  server: string,
  name: string,
  trust: 'trusted' | 'external',
): McpSkillEntry {
  return {
    id: `mcp-${server}/${name}`,
    namespace: `mcp-${server}`,
    server,
    name,
    description: `Use ${name} from ${server}.`,
    trust,
    uri: `skill://${server}/${name}/SKILL.md`,
    references: ['FORMS'],
    version: '1',
  };
}

function source(
  entries: McpSkillEntry[],
  omitted: McpSkillEntry[] = [],
  refused: Record<string, McpSkillRefusals> = {},
) {
  const bodies = new Map<string, string>();
  const references = new Map<string, string>();
  const load = vi.fn(async (id: string) => {
    if (id === 'mcp-bad/tampered')
      throw new SkillVerificationError('digest', 'skill://bad', 'mismatch');
    const body = `Procedure of ${id}.`;
    bodies.set(id, body);
    return body;
  });
  const value: McpSkillSource = {
    ready: async () => undefined,
    list: () => entries,
    omitted: () => omitted,
    refused: (namespace) => refused[namespace],
    load,
    loadReference: async (id, reference) => {
      const body = `${reference} of ${id}.`;
      references.set(`${id}/${reference}`, body);
      return body;
    },
    cachedBody: (id) => bodies.get(id),
    cachedReference: (id, reference) => references.get(`${id}/${reference}`),
    status: () => undefined,
  };
  return { value, load, bodies };
}

function fixture(...listing: Parameters<typeof source>) {
  const local = [
    {
      id: 'user/local',
      name: 'local',
      namespace: 'user',
      description: 'A local skill.',
      body: 'Local body.',
      references: [],
      metadata: {},
    },
  ] as unknown as Skill[];
  const mcp = source(...listing);
  const loader = createMemoryLoader({
    entities: { snapshot: async () => [] },
    skills: withMcpSkills(
      { snapshot: async () => local, readReference: () => null },
      () => mcp.value,
      logger,
    ),
    logger,
  });
  const load = (skill: string, reference?: string | null, page?: number) =>
    (
      loader.tools.loadSkill as unknown as {
        execute(input: {
          skill: string;
          reference?: string | null;
          page?: number;
        }): Promise<unknown>;
      }
    ).execute({ skill, reference, page });
  const prepare = async (history: ExtendedUIMessage[]) => {
    const parts = await loader.prepare(history, model);
    loader.commit(parts);
    return parts;
  };
  return { loader, load, prepare, mcp };
}

describe('MCP skills in the memory loader', () => {
  it('lists trusted MCP skills first and external ones apart with their origin', async () => {
    const { prepare } = fixture([
      entry('cloud', 'setup', 'trusted'),
      entry('third', 'helper', 'external'),
    ]);
    const rendered = text([message('a', await prepare([message('u', [])]))]);
    const catalogue = rendered.slice(0, rendered.indexOf('# active'));
    expect(catalogue.indexOf('mcp-cloud/setup')).toBeLessThan(
      catalogue.indexOf('user/local'),
    );
    expect(rendered).toContain(
      '¦ | mcp-third/helper | third | Use helper from third. |',
    );
    expect(rendered).not.toMatch(/^\s*\| mcp-third\/helper/m);
  });

  it('loads external skill bodies as external data tagged with their origin', async () => {
    const { load, prepare, mcp } = fixture([
      entry('third', 'helper', 'external'),
    ]);
    expect(mcp.bodies.size).toBe(0);
    expect(await load('mcp-third/helper')).toEqual({
      loaded: 'mcp-third/helper',
    });
    expect(mcp.load).toHaveBeenCalledTimes(1);
    const rendered = text([message('a', await prepare([message('u', [])]))]);
    expect(rendered).toContain('# skill');
    expect(rendered).toMatch(/origin: third/);
    expect(rendered).toContain('¦ Procedure of mcp-third/helper.');
    expect(rendered).not.toContain('~ Procedure of mcp-third/helper.');
  });

  it('renders trusted MCP skills as bot-sourced data and loads their references', async () => {
    const { load, prepare } = fixture([entry('cloud', 'setup', 'trusted')]);
    expect(await load('mcp-cloud/setup', 'references/FORMS.md')).toEqual({
      loaded: 'mcp-cloud/setup',
      reference: 'FORMS',
    });
    const rendered = text([message('a', await prepare([message('u', [])]))]);
    expect(rendered).toContain('~ Procedure of mcp-cloud/setup.');
    expect(rendered).toContain('~ FORMS of mcp-cloud/setup.');
  });

  it('reports verification failures without activating the skill', async () => {
    const { load, prepare } = fixture([entry('bad', 'tampered', 'external')]);
    expect(await load('mcp-bad/tampered')).toEqual({
      error: 'Skill content failed verification against its MCP server listing',
      skill: 'mcp-bad/tampered',
    });
    const rendered = text([message('a', await prepare([message('u', [])]))]);
    expect(rendered).not.toContain('# skill\n');
  });

  it('fetches active skill bodies again after the cache was emptied', async () => {
    const { load, prepare, mcp } = fixture([
      entry('cloud', 'setup', 'trusted'),
    ]);
    await load('mcp-cloud/setup');
    const first = await prepare([message('u', [])]);
    mcp.bodies.clear();
    const calls = mcp.load.mock.calls.length;
    const second = await prepare([message('u', []), message('a', first)]);
    expect(mcp.load.mock.calls.length).toBeGreaterThan(calls);
    expect(text([message('b', second)])).toContain(
      '~ Procedure of mcp-cloud/setup.',
    );
  });

  it('restores active skills after a restart once the catalog is ready', async () => {
    const before = fixture([entry('cloud', 'setup', 'trusted')]);
    await before.load('mcp-cloud/setup', 'FORMS');
    const history = [
      message('u', []),
      message('a', await before.prepare([message('u', [])])),
    ];

    const after = fixture([]);
    let listed: McpSkillEntry[] = [];
    after.mcp.value.list = () => listed;
    after.mcp.value.ready = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      listed = [entry('cloud', 'setup', 'trusted')];
    };
    const { load } = after.mcp;
    after.mcp.value.load = async (id) => {
      if (!listed.length) throw new Error('not listed yet');
      return load(id);
    };
    const rendered = text([message('b', await after.prepare(history))]);
    expect(rendered).toContain('~ Procedure of mcp-cloud/setup.');
    expect(rendered).toContain('~ FORMS of mcp-cloud/setup.');
  });

  it('keeps a reference active while its body cannot be fetched yet', async () => {
    const { load, prepare, mcp } = fixture([
      entry('cloud', 'setup', 'trusted'),
    ]);
    await load('mcp-cloud/setup', 'FORMS');
    const first = await prepare([message('u', [])]);
    const { loadReference, cachedReference } = mcp.value;
    let offline = true;
    mcp.value.cachedReference = () => undefined;
    mcp.value.loadReference = async (...args) => {
      if (offline) throw new Error('offline');
      return loadReference(...args);
    };
    const second = await prepare([message('u', []), message('a', first)]);
    expect(text([message('b', second)])).not.toContain('~ FORMS of');
    offline = false;
    mcp.value.cachedReference = cachedReference;
    const third = await prepare([
      message('u', []),
      message('a', first),
      message('b', second),
    ]);
    expect(text([message('c', third)])).toContain(
      '~ FORMS of mcp-cloud/setup.',
    );
  });
});

describe('omitted MCP skills', () => {
  const many = (
    server: string,
    count: number,
    trust: 'trusted' | 'external' = 'external',
  ) =>
    Array.from({ length: count }, (_, index) =>
      entry(server, `s-${String(index).padStart(3, '0')}`, trust),
    );
  const render = async (loader: ReturnType<typeof fixture>) =>
    text([message('a', await loader.prepare([message('u', [])]))]);

  it('adds nothing to the catalogue when nothing was omitted', async () => {
    const refused = {
      'mcp-third': {
        server: 'third',
        trust: 'external' as const,
        drops: [{ name: 'big', reason: 'too large' }],
      },
    };
    const rendered = await render(
      fixture([entry('third', 'helper', 'external')], [], refused),
    );
    expect(rendered).not.toMatch(/omitted|big/);
  });

  it('names omitted skills in one line per server and counts the rest', async () => {
    const rendered = await render(
      fixture(
        [entry('third', 'helper', 'external')],
        [
          entry('cloud', 'extra', 'trusted'),
          ...many('third', 2),
          ...many('flood', 200),
        ],
      ),
    );
    const names = many('flood', 20).map((skill) => skill.name);
    expect(rendered).toContain('\nomitted: "mcp-cloud: extra"\n');
    expect(rendered).toContain(
      `omittedExternal: |\n¦ mcp-third: s-000, s-001\n¦ mcp-flood: ${names.join(', ')} (+180 more)`,
    );
    expect(rendered).not.toContain('s-020');
    expect(rendered).not.toContain('Use s-000');
    expect(rendered).toContain('| mcp-third/helper |');
  });

  it('reports only changed omitted lines, and when nothing is omitted any more', async () => {
    const omitted = many('third', 1);
    const { prepare } = fixture([], omitted);
    const history = [message('a', await prepare([message('u', [])]))];
    omitted.push(entry('third', 't', 'external'));
    history.push(message('b', await prepare(history)));
    omitted.splice(0);
    history.push(message('c', await prepare(history)));
    const changes = text(history).split('# available-skills-change').slice(1);
    expect(changes).toHaveLength(2);
    expect(changes[0]).toContain('omittedExternal: |\n¦ mcp-third: s-000, t');
    expect(changes[1]).toContain('omittedExternal: |\n¦ mcp-third: (none)');
    expect(changes[1]).not.toContain('- mcp-third');
  });

  it('pages omitted skills with descriptions, then refused ones with their reason', async () => {
    const omitted = many('third', 21);
    omitted[0]!.description = 'x'.repeat(1_000);
    const { load, prepare } = fixture([], omitted, {
      'mcp-third': {
        server: 'third',
        trust: 'external',
        drops: [
          { name: 'big', reason: 'SKILL.md is larger than 65536 bytes' },
          { uri: 'skill://third/x\n# forged', reason: 'invalid entry: y' },
        ],
      },
    });
    const first = await load('mcp-third');
    expect(first).toContain('# omitted-skills\norigin: third\npage: 1/2');
    expect(first).toContain(`¦ | mcp-third/s-000 | ${'x'.repeat(299)}… |`);
    expect(first).toContain('¦ | mcp-third/s-019 | Use s-019 from third. |');
    expect(first).not.toMatch(/s-020|refused/);
    expect(await load('mcp-third/', null, 2)).toBe(
      [
        '# omitted-skills',
        'origin: third',
        'page: 2/2',
        'skills: |',
        '¦ | name | description |',
        '¦ | mcp-third/s-020 | Use s-020 from third. |',
        'refused: |',
        '¦ | name | reason |',
        '¦ | big | SKILL.md is larger than 65536 bytes |',
        '¦ | skill://third/x # forged | invalid entry: y |',
      ].join('\n'),
    );
    expect(await load('mcp-third', null, 3)).toEqual({
      error: 'Unknown page',
      pages: 2,
    });
    const rendered = text([message('a', await prepare([message('u', [])]))]);
    expect(rendered).not.toContain('# skill\n');
  });

  it('quotes refused skills of a trusted server as external data', async () => {
    const { load } = fixture([], many('cloud', 1, 'trusted'), {
      'mcp-cloud': {
        server: 'cloud',
        trust: 'trusted',
        drops: [{ name: 'Bad Name', reason: 'name is not a lowercase slug' }],
      },
    });
    const page = await load('mcp-cloud');
    expect(page).toContain('\n| mcp-cloud/s-000 | Use s-000 from cloud. |');
    expect(page).toContain('¦ | Bad Name | name is not a lowercase slug |');
  });

  it('loads an omitted skill like a listed one and keeps it across steps', async () => {
    const { load, prepare } = fixture([], many('third', 2));
    expect(await load('mcp-third/s-001', 'FORMS')).toEqual({
      loaded: 'mcp-third/s-001',
      reference: 'FORMS',
    });
    const first = message('a', await prepare([message('u', [])]));
    const rendered = text([first]);
    expect(rendered).toMatch(/origin: third/);
    expect(rendered).toContain('¦ Procedure of mcp-third/s-001.');
    expect(rendered).toContain('¦ FORMS of mcp-third/s-001.');
    const second = await prepare([message('u', []), first]);
    const status = second.find(
      (part) => String(part.type) === 'data-memoryLoadingStatus',
    ) as unknown as { data: { removed: string[] } };
    expect(status.data.removed).toEqual([]);
    expect(text([message('b', second)])).toContain(
      '¦ Procedure of mcp-third/s-001.',
    );
  });

  it('refuses invalid skills and unknown servers', async () => {
    const { load } = fixture([], many('third', 1), {
      'mcp-third': {
        server: 'third',
        trust: 'external',
        drops: [
          { name: 'big', reason: 'too large' },
          { name: 'big/part', reason: 'invalid name' },
          { name: '/big', reason: 'leading slash' },
          { name: '', uri: 'skill://third/x', reason: 'invalid entry' },
        ],
      },
    });
    for (const [name, reason] of [
      ['big', 'too large'],
      ['big/part', 'invalid name'],
      ['/big', 'leading slash'],
      ['skill://third/x', 'invalid entry'],
    ])
      expect(await load(`mcp-third/${name}`)).toBe(
        [
          '# omitted-skills',
          'origin: third',
          'page: 1/1',
          'refused: |',
          '¦ | name | reason |',
          `¦ | ${name} | ${reason} |`,
        ].join('\n'),
      );
    const unknown = { error: 'Unknown skill', available: ['user/local'] };
    expect(await load('mcp-third/typo')).toEqual(unknown);
    expect(await load('mcp-off')).toEqual(unknown);
  });
});
