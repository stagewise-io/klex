import type { AddressInfo } from 'node:net';

import { serve } from '@hono/node-server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import {
  type Skill,
  type SkillSource,
  SkillsExtension,
  skillEntry,
} from '@modelcontextprotocol/server/ext/skills';
import { afterEach, describe, expect, it } from 'vitest';

import type { ModuleLogger } from '@stagewise/logger';

import { resolveMcpSkillLimits } from '@/config';

import { connectMcpServer, type McpConnection } from '../connection';
import { McpSkillCatalog } from './catalog';

const BASE = 'skill://stub';
const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as ModuleLogger;

function skillFile(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
}

/** A Skills-extension server whose published files and served bytes can diverge. */
function createStub() {
  const published = new Map<string, Record<string, string>>();
  let entries: Skill[] = [];
  const served = new Map<string, string>();
  const source: SkillSource = {
    list: async () => ({ skills: entries }),
    get: async (uri) => entries.find((entry) => entry.uri === uri),
    read: async (uri) => {
      const text = served.get(uri);
      return text === undefined ? undefined : { text };
    },
  };
  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: 'stub', version: '1.0.0' },
      { capabilities: { resources: { listChanged: true } } },
    );
    new SkillsExtension({
      source,
      baseUri: BASE,
      onWarning: () => undefined,
    }).attach(server);
    return server;
  });
  const publish = async () => {
    entries = await Promise.all(
      [...published].map(([path, files]) =>
        skillEntry(path, files, { baseUri: BASE }),
      ),
    );
    served.clear();
    for (const [path, files] of published)
      for (const [file, text] of Object.entries(files))
        served.set(`${BASE}/${path}/${file}`, text);
  };
  return { handler, published, served, publish };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function start(stub: ReturnType<typeof createStub>) {
  const http = serve({
    fetch: (request) => stub.handler.fetch(request),
    port: 0,
  });
  await new Promise<void>((resolve) => http.once('listening', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
      }),
    () => stub.handler.close(),
  );
  const { port } = http.address() as AddressInfo;
  let listChanged = 0;
  const catalog = new McpSkillCatalog({
    logger,
    limits: () => resolveMcpSkillLimits(undefined),
    servers: () => [{ name: 'stub', trust: 'external' }],
  });
  const connection: McpConnection = await connectMcpServer({
    namespace: 'stub',
    config: { url: `http://127.0.0.1:${port}/mcp` },
    signal: AbortSignal.timeout(5_000),
    onToolsChanged: () => undefined,
    onDisconnect: () => undefined,
    onPushNotification: () => undefined,
    onRealtimeMediaNotification: () => undefined,
    onResourceUpdated: () => undefined,
    onResourcesListChanged: () => {
      listChanged++;
      void catalog.refresh('stub');
    },
  });
  closers.push(async () => {
    catalog.close();
    await connection.close();
  });
  return { connection, catalog, listChanged: () => listChanged };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('MCP skills against a stub Skills server', () => {
  it('lists, loads with digest verification, and refreshes on list_changed', async () => {
    const stub = createStub();
    stub.published.set('pdf', {
      'SKILL.md': skillFile('pdf', 'Fill PDF forms.', 'Use the form tool.'),
      'references/FORMS.md': 'Form field rules.',
    });
    await stub.publish();
    const { connection, catalog, listChanged } = await start(stub);
    expect(connection.skills).toBeDefined();

    catalog.attach('stub', connection.skills);
    await until(() => catalog.list().length === 1);
    expect(catalog.list()[0]).toMatchObject({
      id: 'mcp-stub/pdf',
      server: 'stub',
      trust: 'external',
      description: 'Fill PDF forms.',
      references: ['FORMS'],
    });
    expect(await catalog.load('mcp-stub/pdf')).toBe('Use the form tool.');
    expect(await catalog.loadReference('mcp-stub/pdf', 'FORMS')).toBe(
      'Form field rules.',
    );

    // Bytes that no longer match the listed digest are refused.
    stub.published.set('notes', {
      'SKILL.md': skillFile('notes', 'Take notes.', 'Original.'),
    });
    await stub.publish();
    await catalog.refresh('stub');
    stub.served.set(
      `${BASE}/notes/SKILL.md`,
      skillFile('notes', 'Take notes.', 'Tampered.'),
    );
    await expect(catalog.load('mcp-stub/notes')).rejects.toMatchObject({
      reason: 'digest',
    });
    expect(catalog.cachedBody('mcp-stub/notes')).toBeUndefined();

    // A listing change reaches the catalog through resources/list_changed.
    stub.published.set('pdf', {
      'SKILL.md': skillFile('pdf', 'Fill PDF forms, v2.', 'Use form tool v2.'),
    });
    stub.published.delete('notes');
    await stub.publish();
    stub.handler.notify.resourcesChanged();
    await until(() => catalog.list()[0]?.description === 'Fill PDF forms, v2.');
    expect(listChanged()).toBeGreaterThan(0);
    expect(catalog.list().map((entry) => entry.id)).toEqual(['mcp-stub/pdf']);
    expect(catalog.cachedBody('mcp-stub/pdf')).toBeUndefined();
    expect(await catalog.load('mcp-stub/pdf')).toBe('Use form tool v2.');
  });
});
