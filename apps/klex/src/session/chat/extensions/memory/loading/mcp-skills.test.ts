import { SkillVerificationError } from '@modelcontextprotocol/client/ext/skills';
import { describe, expect, it, vi } from 'vitest';

import type { McpSkillEntry, McpSkillSource } from '@/mcp/skills/catalog';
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

function source(entries: McpSkillEntry[]) {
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

function fixture(entries: McpSkillEntry[]) {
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
  const mcp = source(entries);
  const loader = createMemoryLoader({
    entities: { snapshot: async () => [] },
    skills: withMcpSkills(
      { snapshot: async () => local, readReference: () => null },
      () => mcp.value,
      logger,
    ),
    logger,
  });
  const load = (skill: string, reference?: string | null) =>
    (
      loader.tools.loadSkill as unknown as {
        execute(input: {
          skill: string;
          reference?: string | null;
        }): Promise<unknown>;
      }
    ).execute({ skill, reference });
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
