import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { OpenAPIHono } from '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { Config, KlexConfig } from '@/config';
import { ConfigValidationError, createConfig } from '@/config';
import { CONFIG_STORE_DEFINITION } from '@/config/storage-definition';
import { createLocalData } from '@/local-data';
import type { Mcp, McpServerInfo, McpToolCallRecord } from '@/mcp';
import { createMcp } from '@/mcp';

import {
  approveMcpServer,
  approveMcpServerRoute,
  createMcpServer,
  createMcpServerRoute,
  deleteMcpServer,
  deleteMcpServerRoute,
  getMcpServer,
  getMcpServerRoute,
  getMcpServers,
  getMcpServersRoute,
  getMcpToolCallHistory,
  getMcpToolCallHistoryRoute,
  type McpRouteDependencies,
  updateMcpServer,
  updateMcpServerRoute,
} from './mcp';
import { mcpServerResponseSchema, mcpServersResponseSchema } from './schemas';
import { setupTestApp } from './test-utils';

const logger = {
  error: () => undefined,
} as unknown as ModuleLogger;

const klexConfigStub = {} as Readonly<KlexConfig>;

function makeServerInfo(overrides: Partial<McpServerInfo> = {}): McpServerInfo {
  return {
    name: 'test-server',
    status: 'connected',
    toolCount: 3,
    resourceCount: 5,
    supportsPushNotifications: false,
    supportsRealtimeMedia: false,
    supportsResourceSubscription: false,
    transport: 'http',
    headerNames: [],
    usesInteractiveOAuth: false,
    authorization: null,
    lastError: null,
    nextRetryAt: null,
    connectedAt: null,
    addedAt: null,
    ...overrides,
  };
}

function makeToolCallRecord(
  overrides: Partial<McpToolCallRecord> = {},
): McpToolCallRecord {
  return {
    id: 'call-001',
    namespace: 'test-server',
    toolName: 'search',
    input: { query: 'hello' },
    result: { ok: true },
    isError: false,
    sessionId: 'session-001',
    startedAt: '2026-07-28T08:00:00.000Z',
    finishedAt: '2026-07-28T08:00:01.000Z',
    ...overrides,
  };
}

function makeDeps(
  config: Partial<Config> = {},
  mcp: Partial<Mcp> = {},
): McpRouteDependencies {
  const get =
    config.get ??
    (() =>
      ({
        mcpServers: { existing: { url: 'https://existing.example.com/mcp' } },
      }) as unknown as Readonly<KlexConfig>);
  return {
    config: {
      mutate: vi.fn(async (fn: (value: KlexConfig) => KlexConfig) => {
        const next = fn(get());
        const entries = Object.entries(next.mcpServers);
        const entry =
          entries.find(([name]) => name === 'existing') ?? entries[0];
        if (entry) await config.updateMcpServer?.(entry[0], entry[1]);
        return next;
      }),
      get: () =>
        ({
          mcpServers: {
            existing: { url: 'https://existing.example.com/mcp' },
          },
        }) as unknown as Readonly<KlexConfig>,
      addMcpServer: vi.fn(async () => klexConfigStub),
      updateMcpServer: vi.fn(async () => klexConfigStub),
      removeMcpServer: vi.fn(async () => klexConfigStub),
      ...config,
    } as unknown as Config,
    mcp: {
      removeServer: vi.fn(async () => undefined),
      getServerStatuses: () => [],
      getToolCallHistory: () => [],
      ...mcp,
    } as unknown as Mcp,
    logger,
  };
}

function createApp(deps: McpRouteDependencies): OpenAPIHono {
  return setupTestApp((app) => {
    app.openapi(approveMcpServerRoute, approveMcpServer(deps));
    app.openapi(getMcpServersRoute, getMcpServers(deps));
    app.openapi(getMcpServerRoute, getMcpServer(deps));
    app.openapi(createMcpServerRoute, createMcpServer(deps));
    app.openapi(updateMcpServerRoute, updateMcpServer(deps));
    app.openapi(deleteMcpServerRoute, deleteMcpServer(deps));
    app.openapi(getMcpToolCallHistoryRoute, getMcpToolCallHistory(deps));
  });
}

// ---------------------------------------------------------------------------
// GET /v1/mcp-servers
// ---------------------------------------------------------------------------

describe('Events configuration API', () => {
  it('accepts Events on create and replacement/clearing on update', async () => {
    const add = vi.fn(async () => klexConfigStub);
    const update = vi.fn(async () => klexConfigStub);
    const app = createApp(
      makeDeps({ addMcpServer: add, updateMcpServer: update }),
    );
    const events = [{ name: 'webhook.received', arguments: { id: 'a' } }];
    const request = (path: string, method: string, body: unknown) =>
      app.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect(
      (
        await request('/v1/mcp-servers', 'POST', {
          name: 'test',
          url: 'https://test.example/mcp',
          events,
        })
      ).status,
    ).toBe(201);
    expect(add).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({ events }),
    );
    expect(
      (await request('/v1/mcp-servers/existing', 'PATCH', { events })).status,
    ).toBe(200);
    expect(update).toHaveBeenLastCalledWith(
      'existing',
      expect.objectContaining({ events }),
    );
    expect(
      (await request('/v1/mcp-servers/existing', 'PATCH', { events: [] }))
        .status,
    ).toBe(200);
    expect(update).toHaveBeenLastCalledWith(
      'existing',
      expect.objectContaining({ events: [] }),
    );
  });
});

describe('GET /v1/mcp-servers — list MCP servers', () => {
  it('returns an empty array when no servers are configured', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ servers: [] });
  });

  it('returns all server statuses with full detail', async () => {
    const servers = [
      makeServerInfo({ url: 'https://example.com/mcp' }),
      makeServerInfo({
        name: 'stdio-server',
        status: 'connecting',
        toolCount: 0,
        transport: 'stdio',
      }),
      makeServerInfo({
        name: 'errored-server',
        status: 'error',
        toolCount: 0,
        supportsPushNotifications: false,
      }),
    ];
    const app = createApp(makeDeps({}, { getServerStatuses: () => servers }));
    const response = await app.request('/v1/mcp-servers');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { servers: McpServerInfo[] };
    expect(body.servers).toHaveLength(3);
    expect(body.servers).toEqual(servers);
    expect(body.servers[0]?.url).toBe('https://example.com/mcp');
    expect(body.servers[1]).not.toHaveProperty('url');
  });

  it('preserves SDK-shaped metadata in list and single-server responses and schemas', async () => {
    const server = makeServerInfo({
      serverInfo: {
        name: 'advertised-name',
        title: 'Example',
        version: '1.2.3',
        description: 'Server description',
        websiteUrl: 'https://example.com',
        icons: [
          {
            src: 'https://example.com/icon.svg',
            mimeType: 'image/svg+xml',
            sizes: ['any'],
            theme: 'light',
          },
          { src: 'data:image/png;base64,aGVsbG8=', theme: 'dark' },
        ],
      },
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: false },
        prompts: { listChanged: true },
        logging: {},
        completions: {},
        tasks: {
          list: {},
          cancel: {},
          requests: { tools: { call: {} }, custom: { enabled: true } },
          custom: { mode: 'preview' },
        },
        experimental: { 'example.com/preview': { enabled: true } },
        extensions: {
          'example.com/custom': { nested: ['a', { limit: 3, fallback: null }] },
        },
      },
      instructions: '',
      protocolVersion: '2026-07-28',
      protocolEra: 'modern',
      supportedVersions: ['2026-07-28', '2025-11-25'],
    });
    const getServerStatuses = vi.fn(() => [server]);
    const app = createApp(makeDeps({}, { getServerStatuses }));
    const list = await app.request('/v1/mcp-servers');
    const single = await app.request('/v1/mcp-servers/test-server');
    expect(list.status).toBe(200);
    expect(single.status).toBe(200);
    const listBody: unknown = await list.json();
    const singleBody: unknown = await single.json();
    expect(listBody).toEqual({ servers: [server] });
    expect(singleBody).toEqual({ server });
    expect(mcpServersResponseSchema.parse(listBody)).toEqual(listBody);
    expect(mcpServerResponseSchema.parse(singleBody)).toEqual(singleBody);
    expect(getServerStatuses).toHaveBeenCalledTimes(2);
  });

  it('documents metadata in OpenAPI without requiring it for disconnected servers', () => {
    const app = createApp(makeDeps());
    const document = app.getOpenAPI31Document({
      openapi: '3.1.0',
      info: { title: 'Test', version: '1' },
    });
    expect(document.components?.schemas?.McpImplementation).toMatchObject({
      required: ['name', 'version'],
      properties: {
        description: { type: 'string' },
        websiteUrl: { type: 'string' },
        icons: { type: 'array' },
      },
    });
    expect(document.components?.schemas?.McpServerCapabilities).toMatchObject({
      properties: {
        tools: { type: 'object' },
        extensions: { type: 'object' },
        tasks: { type: 'object' },
      },
    });
    const server = makeServerInfo({ status: 'disconnected' });
    expect(mcpServerResponseSchema.parse({ server })).toEqual({ server });
  });

  it('embeds a live authorization plus failure detail in the server row', async () => {
    const servers = [
      makeServerInfo({
        name: 'protected',
        status: 'authorizing',
        usesInteractiveOAuth: true,
        authorization: {
          id: 'auth-1',
          createdAt: '2026-07-28T08:00:00.000Z',
          expiresAt: '2026-07-28T08:15:00.000Z',
        },
      }),
      makeServerInfo({
        name: 'flaky',
        status: 'error',
        lastError: {
          name: 'Error',
          message: 'connect ECONNREFUSED',
          at: '2026-07-28T08:00:00.000Z',
        },
        nextRetryAt: '2026-07-28T08:00:30.000Z',
      }),
    ];
    const app = createApp(makeDeps({}, { getServerStatuses: () => servers }));
    const response = await app.request('/v1/mcp-servers');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { servers: McpServerInfo[] };
    expect(body.servers[0]?.authorization).toEqual({
      id: 'auth-1',
      createdAt: '2026-07-28T08:00:00.000Z',
      expiresAt: '2026-07-28T08:15:00.000Z',
    });
    expect(body.servers[1]?.lastError?.message).toBe('connect ECONNREFUSED');
    expect(body.servers[1]?.nextRetryAt).toBe('2026-07-28T08:00:30.000Z');
  });
});

// ---------------------------------------------------------------------------
// GET /v1/mcp-servers/{name}
// ---------------------------------------------------------------------------

describe('GET /v1/mcp-servers/{name} — read one MCP server', () => {
  it('returns the matching server row', async () => {
    const servers = [
      makeServerInfo({ name: 'other' }),
      makeServerInfo({
        name: 'wanted',
        toolCount: 7,
        url: 'https://wanted.example.com/mcp',
      }),
    ];
    const app = createApp(makeDeps({}, { getServerStatuses: () => servers }));
    const response = await app.request('/v1/mcp-servers/wanted');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ server: servers[1] });
  });

  it('returns 404 with a machine-readable code for an unknown name', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers/nope');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'server_not_found' });
  });
});

// ---------------------------------------------------------------------------
// POST /v1/mcp-servers
// ---------------------------------------------------------------------------

describe('POST /v1/mcp-servers — create MCP server', () => {
  it('rejects invalid JSON body with 400', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Malformed JSON in request body',
      code: 'malformed_json',
    });
  });

  it('rejects body without a name field with 400', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/mcp' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBeTruthy();
  });

  it('rejects body with an empty name field with 400', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '', url: 'https://example.com/mcp' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBeTruthy();
  });

  it('rejects invalid MCP server config with 400', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'new-server', invalid: true }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBeTruthy();
  });

  it('accepts a valid HTTP server config and returns 201 with updated statuses', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const statuses = [makeServerInfo({ name: 'new-server' })];
    const app = createApp(
      makeDeps(
        { addMcpServer: addMcpServerFn },
        { getServerStatuses: () => statuses },
      ),
    );
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'new-server',
        url: 'https://example.com/mcp',
      }),
    });
    expect(response.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('new-server', {
      url: 'https://example.com/mcp',
    });
    const body = (await response.json()) as { servers: McpServerInfo[] };
    expect(body.servers).toEqual(statuses);
  });

  it('accepts a valid stdio server config', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(makeDeps({ addMcpServer: addMcpServerFn }));
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'new-server',
        command: 'node',
        args: ['server.js'],
        env: { NODE_ENV: 'production' },
      }),
    });
    expect(response.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('new-server', {
      command: 'node',
      args: ['server.js'],
      env: { NODE_ENV: 'production' },
    });
  });

  it('accepts the explicit HTTP transport type used by other clients', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(makeDeps({ addMcpServer: addMcpServerFn }));
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'oauth-server',
        type: 'http',
        url: 'https://example.com/mcp',
      }),
    });

    expect(response.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('oauth-server', {
      type: 'http',
      url: 'https://example.com/mcp',
    });
  });

  it('accepts streamable HTTP with pinned version negotiation', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(makeDeps({ addMcpServer: addMcpServerFn }));
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'modern-server',
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        versionNegotiation: { pin: '2026-07-28' },
      }),
    });

    expect(response.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('modern-server', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      versionNegotiation: { pin: '2026-07-28' },
    });
  });

  it('accepts an Authorization header as an explicit OAuth override', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(makeDeps({ addMcpServer: addMcpServerFn }));
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'header-server',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer static-secret' },
      }),
    });

    expect(response.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('header-server', {
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer static-secret' },
    });
  });

  it('accepts the explicit stdio transport type', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(makeDeps({ addMcpServer: addMcpServerFn }));
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'typed-stdio',
        type: 'stdio',
        command: 'node',
      }),
    });

    expect(response.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('typed-stdio', {
      type: 'stdio',
      command: 'node',
    });
  });

  it('accepts versionNegotiation on an HTTP server config', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(makeDeps({ addMcpServer: addMcpServerFn }));
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'modern-server',
        url: 'https://example.com/mcp',
        versionNegotiation: { pin: '2025-06-18' },
      }),
    });
    expect(response.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('modern-server', {
      url: 'https://example.com/mcp',
      versionNegotiation: { pin: '2025-06-18' },
    });
  });

  it('rejects unknown fields with 400', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'bad-server',
        url: 'https://example.com/mcp',
        bogus: true,
      }),
    });
    expect(response.status).toBe(400);
  });

  it('holds a draft HTTP server in memory instead of the config', async () => {
    const addMcpServerFn = vi.fn(async () => klexConfigStub);
    const addDraftServer = vi.fn(async () => undefined);
    const app = createApp(
      makeDeps({ addMcpServer: addMcpServerFn }, { addDraftServer }),
    );
    const post = (body: unknown) =>
      app.request('/v1/mcp-servers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const draft = await post({
      name: 'notion-1',
      url: 'https://example.com/mcp',
      draft: true,
    });
    expect(draft.status).toBe(201);
    expect(await draft.json()).toEqual({ servers: [] });
    expect(addDraftServer).toHaveBeenCalledWith('notion-1', {
      url: 'https://example.com/mcp',
    });
    expect(addMcpServerFn).not.toHaveBeenCalled();

    const saved = await post({
      name: 'plain',
      url: 'https://example.com/mcp',
      draft: false,
    });
    expect(saved.status).toBe(201);
    expect(addMcpServerFn).toHaveBeenCalledWith('plain', {
      url: 'https://example.com/mcp',
    });
    expect(addDraftServer).toHaveBeenCalledTimes(1);
  });

  it('accepts draft only for HTTP servers', async () => {
    const addDraftServer = vi.fn(async () => undefined);
    const app = createApp(makeDeps({}, { addDraftServer }));
    for (const body of [
      { name: 'local', command: 'node', draft: true },
      { name: 'remote', url: 'https://example.com/mcp', draft: 'yes' },
    ]) {
      const response = await app.request('/v1/mcp-servers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect(addDraftServer).not.toHaveBeenCalled();
  });

  it('answers 409 for a draft that collides with a configured server', async () => {
    const app = createApp(
      makeDeps(
        {},
        {
          addDraftServer: vi.fn(async () => {
            throw new ConfigValidationError(
              "MCP server 'existing' already exists",
              { code: 'already_exists' },
            );
          }),
        },
      ),
    );
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'existing',
        url: 'https://example.com/mcp',
        draft: true,
      }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'server_exists' });
  });

  it('answers 400 for a draft that cannot sign in by OAuth', async () => {
    const app = createApp(
      makeDeps(
        {},
        {
          addDraftServer: vi.fn(async () => {
            throw new ConfigValidationError(
              'A draft MCP server must use automatic OAuth and need no approval',
            );
          }),
        },
      ),
    );
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'manual',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer x' },
        draft: true,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_draft' });
  });

  it('answers 400 for a draft whose environment value is missing', async () => {
    const app = createApp(
      makeDeps(
        {},
        {
          addDraftServer: vi.fn(async () => {
            throw new ConfigValidationError(
              'Environment variable MISSING_TOKEN is not set',
              { code: 'environment_missing' },
            );
          }),
        },
      ),
    );
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'env',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Klex's own environment placeholder, not a template.
        url: 'https://example.com/mcp?key=${env:MISSING_TOKEN}',
        draft: true,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_draft' });
  });

  it('maps ConfigValidationError to 409', async () => {
    const app = createApp(
      makeDeps({
        addMcpServer: vi.fn(async () => {
          throw new ConfigValidationError("MCP server 'exists' already exists");
        }),
      }),
    );
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'exists',
        url: 'https://example.com/mcp',
      }),
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('already exists');
  });

  it('maps unexpected errors to 500', async () => {
    const app = createApp(
      makeDeps({
        addMcpServer: vi.fn(async () => {
          throw new Error('disk full');
        }),
      }),
    );
    const response = await app.request('/v1/mcp-servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'new-server',
        url: 'https://example.com/mcp',
      }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'Failed to create MCP server',
      code: 'internal_error',
    });
  });
});

// ---------------------------------------------------------------------------
// PATCH /v1/mcp-servers/:name
// ---------------------------------------------------------------------------

describe('PATCH /v1/mcp-servers/:name — update MCP server', () => {
  it('rejects invalid JSON body with 400', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Malformed JSON in request body',
      code: 'malformed_json',
    });
  });

  it('rejects invalid MCP server config with 400', async () => {
    const app = createApp(makeDeps());
    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invalid: true }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBeTruthy();
  });

  it('updates an existing server and returns updated statuses', async () => {
    const updateMcpServerFn = vi.fn(async () => klexConfigStub);
    const statuses = [makeServerInfo({ name: 'existing' })];
    const app = createApp(
      makeDeps(
        { updateMcpServer: updateMcpServerFn },
        { getServerStatuses: () => statuses },
      ),
    );
    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://updated.com/mcp' }),
    });
    expect(response.status).toBe(200);
    expect(updateMcpServerFn).toHaveBeenCalledWith('existing', {
      url: 'https://updated.com/mcp',
    });
    const body = (await response.json()) as { servers: McpServerInfo[] };
    expect(body.servers).toEqual(statuses);
  });

  it('keeps addedAt through URL and transport changes', async () => {
    const addedAt = '2026-12-01T00:00:00.000Z';
    for (const patch of [
      { url: 'https://updated.com/mcp' },
      { command: 'node' },
    ]) {
      const updateMcpServerFn = vi.fn(async () => klexConfigStub);
      const app = createApp(
        makeDeps({
          updateMcpServer: updateMcpServerFn,
          get: () =>
            ({
              mcpServers: {
                existing: { url: 'https://existing.example.com/mcp', addedAt },
              },
            }) as unknown as Readonly<KlexConfig>,
        }),
      );
      const response = await app.request('/v1/mcp-servers/existing', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      expect(response.status).toBe(200);
      expect(updateMcpServerFn).toHaveBeenCalledWith('existing', {
        ...patch,
        addedAt,
      });
    }
  });

  it('updates one header without replacing other stored headers', async () => {
    const updateMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(
      makeDeps({
        get: () =>
          ({
            mcpServers: {
              existing: {
                url: 'https://example.com/mcp',
                headers: {
                  Authorization: 'Bearer old',
                  'X-Tenant': 'acme',
                },
              },
            },
          }) as unknown as Readonly<KlexConfig>,
        updateMcpServer: updateMcpServerFn,
      }),
    );

    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        headerUpdates: { Authorization: 'Bearer new' },
      }),
    });

    expect(response.status).toBe(200);
    expect(updateMcpServerFn).toHaveBeenCalledWith('existing', {
      url: 'https://example.com/mcp',
      headers: {
        Authorization: 'Bearer new',
        'X-Tenant': 'acme',
      },
    });
  });

  it('applies removals before sets for case-only header renames', async () => {
    const updateMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(
      makeDeps({
        get: () =>
          ({
            mcpServers: {
              existing: {
                url: 'https://example.com/mcp',
                headers: {
                  Authorization: 'Bearer old',
                  'X-Tenant': 'acme',
                },
              },
            },
          }) as unknown as Readonly<KlexConfig>,
        updateMcpServer: updateMcpServerFn,
      }),
    );

    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        headerUpdates: {
          authorization: 'Bearer new',
          Authorization: null,
        },
      }),
    });

    expect(response.status).toBe(200);
    expect(updateMcpServerFn).toHaveBeenCalledWith('existing', {
      url: 'https://example.com/mcp',
      headers: {
        authorization: 'Bearer new',
        'X-Tenant': 'acme',
      },
    });
  });

  it('rejects full header replacement patches', async () => {
    const updateMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(makeDeps({ updateMcpServer: updateMcpServerFn }));

    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ headers: { Authorization: 'Bearer new' } }),
    });

    expect(response.status).toBe(400);
    expect(updateMcpServerFn).not.toHaveBeenCalled();
  });

  it('removes one header without replacing other stored headers', async () => {
    const updateMcpServerFn = vi.fn(async () => klexConfigStub);
    const app = createApp(
      makeDeps({
        get: () =>
          ({
            mcpServers: {
              existing: {
                url: 'https://example.com/mcp',
                headers: {
                  Authorization: 'Bearer old',
                  'X-Tenant': 'acme',
                },
              },
            },
          }) as unknown as Readonly<KlexConfig>,
        updateMcpServer: updateMcpServerFn,
      }),
    );

    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ headerUpdates: { Authorization: null } }),
    });

    expect(response.status).toBe(200);
    expect(updateMcpServerFn).toHaveBeenCalledWith('existing', {
      url: 'https://example.com/mcp',
      headers: { 'X-Tenant': 'acme' },
    });
  });

  it('maps ConfigValidationError to 404', async () => {
    const app = createApp(
      makeDeps({
        updateMcpServer: vi.fn(async () => {
          throw new ConfigValidationError("MCP server 'missing' not found");
        }),
      }),
    );
    const response = await app.request('/v1/mcp-servers/missing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/mcp' }),
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('not found');
  });

  it('maps unexpected errors to 500', async () => {
    const app = createApp(
      makeDeps({
        updateMcpServer: vi.fn(async () => {
          throw new Error('disk full');
        }),
      }),
    );
    const response = await app.request('/v1/mcp-servers/existing', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/mcp' }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'Failed to update MCP server',
      code: 'internal_error',
    });
  });
});

// ---------------------------------------------------------------------------
// DELETE /v1/mcp-servers/:name
// ---------------------------------------------------------------------------

describe('DELETE /v1/mcp-servers/:name — remove MCP server', () => {
  it('removes a server and returns updated statuses', async () => {
    const removeMcpServerFn = vi.fn(async () => undefined);
    const statuses: McpServerInfo[] = [];
    const app = createApp(
      makeDeps(
        {},
        { removeServer: removeMcpServerFn, getServerStatuses: () => statuses },
      ),
    );
    const response = await app.request('/v1/mcp-servers/old-server', {
      method: 'DELETE',
    });
    expect(response.status).toBe(200);
    expect(removeMcpServerFn).toHaveBeenCalledWith('old-server');
    const body = (await response.json()) as { servers: McpServerInfo[] };
    expect(body.servers).toEqual(statuses);
  });

  it('maps ConfigValidationError to 404', async () => {
    const app = createApp(
      makeDeps(
        {},
        {
          removeServer: vi.fn(async () => {
            throw new ConfigValidationError("MCP server 'missing' not found");
          }),
        },
      ),
    );
    const response = await app.request('/v1/mcp-servers/missing', {
      method: 'DELETE',
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('not found');
  });

  it('maps unexpected errors to 500', async () => {
    const app = createApp(
      makeDeps(
        {},
        {
          removeServer: vi.fn(async () => {
            throw new Error('disk full');
          }),
        },
      ),
    );
    const response = await app.request('/v1/mcp-servers/old-server', {
      method: 'DELETE',
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'Failed to delete MCP server',
      code: 'internal_error',
    });
  });
});

// ---------------------------------------------------------------------------
// GET /v1/mcp-servers/:name/tool-calls
// ---------------------------------------------------------------------------

describe('GET /v1/mcp-servers/:name/tool-calls — filtered tool call history', () => {
  it('filters records by namespace', async () => {
    const records = [
      makeToolCallRecord({ namespace: 'server-a' }),
      makeToolCallRecord({
        id: 'call-002',
        namespace: 'server-b',
        toolName: 'fetch',
      }),
      makeToolCallRecord({
        id: 'call-003',
        namespace: 'server-a',
        toolName: 'delete',
      }),
    ];
    const app = createApp(makeDeps({}, { getToolCallHistory: () => records }));
    const response = await app.request('/v1/mcp-servers/server-a/tool-calls');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { toolCalls: McpToolCallRecord[] };
    expect(body.toolCalls).toHaveLength(2);
    expect(body.toolCalls.every((r) => r.namespace === 'server-a')).toBe(true);
  });

  it('returns empty array when no records match the namespace', async () => {
    const records = [makeToolCallRecord({ namespace: 'server-a' })];
    const app = createApp(makeDeps({}, { getToolCallHistory: () => records }));
    const response = await app.request(
      '/v1/mcp-servers/nonexistent/tool-calls',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ toolCalls: [] });
  });
});

describe('MCP approval routes', () => {
  it.each(['approve', 'patch', 'delete', 'create'])(
    '%s reconciles persisted pending servers without connecting before approval',
    async (action) => {
      const directory = await mkdtemp(join(tmpdir(), 'klex-api-approval-'));
      const logging = {
        child: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
      } as unknown as RootLogger;
      const config = createConfig({
        logging,
        dataDirectory: directory,
        env: {
          PRIMARY_API_KEY: 'fixture-key',
          KLEX_CLOUD_TOKEN: 'fixture-cloud-token',
        },
      });
      const local = createLocalData({
        logging,
        dataDirectory: directory,
        klexVersion: '0.39.1',
        stores: [CONFIG_STORE_DEFINITION],
      });
      const connect = vi.fn(async () => {
        throw new Error('Controlled connection failure');
      });
      const mcp = createMcp({
        config,
        logging,
        dataDirectory: directory,
        connect,
      });
      const path = join(directory, 'config.json');
      try {
        await writeFile(
          path,
          await readFile(
            new URL(
              '../../../local-data-migration-fixtures/config-v14-klex-cloud.json',
              import.meta.url,
            ),
          ),
        );
        await local.start();
        await config.start();
        await config.mutate((current) => ({
          ...current,
          allowAutonomousMcpServers: false,
          mcpServers: {
            pending: {
              type: 'http',
              url: 'https://pending.example/mcp',
              approvalRequired: true,
            },
          },
        }));
        await mcp.start();
        const app = createApp({ config, mcp, logger });
        for (const route of ['/v1/mcp-servers', '/v1/mcp-servers/pending']) {
          const response = await app.request(route);
          expect(response.status).toBe(200);
          const body = await response.json();
          const server =
            route === '/v1/mcp-servers'
              ? mcpServersResponseSchema.parse(body).servers[0]
              : mcpServerResponseSchema.parse(body).server;
          expect(server).toMatchObject({
            status: 'approval_required',
            toolCount: 0,
            resourceCount: 0,
            promptCount: 0,
            supportsEvents: false,
          });
        }
        expect(connect).not.toHaveBeenCalled();
        if (action === 'create') {
          const response = await app.request('/v1/mcp-servers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: 'human',
              type: 'http',
              url: 'https://human.example/mcp',
            }),
          });
          expect(response.status).toBe(201);
          const stored = JSON.parse(await readFile(path, 'utf8'));
          expect(stored.mcpServers.human).not.toHaveProperty(
            'approvalRequired',
          );
          expect(stored.mcpServers.pending.approvalRequired).toBe(true);
          await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
          return;
        }
        const response = await app.request(
          '/v1/mcp-servers/pending' + (action === 'approve' ? '/approve' : ''),
          {
            method:
              action === 'approve'
                ? 'POST'
                : action === 'patch'
                  ? 'PATCH'
                  : 'DELETE',
            headers: { 'content-type': 'application/json' },
            ...(action === 'patch'
              ? { body: JSON.stringify({ url: 'https://updated.example/mcp' }) }
              : {}),
          },
        );
        expect(response.status).toBe(200);
        const stored = JSON.parse(await readFile(path, 'utf8'));
        if (action === 'delete') {
          expect(stored.mcpServers).toEqual({});
          expect(connect).not.toHaveBeenCalled();
        } else {
          expect(stored.mcpServers.pending).not.toHaveProperty(
            'approvalRequired',
          );
          await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
          expect(mcp.getServerStatuses()[0]?.status).not.toBe(
            'approval_required',
          );
        }
      } finally {
        await mcp.close();
        await config.close();
        await local.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  it.each(['approve', 'patch'])(
    'clears pending approval with %s while preserving configuration',
    async (action) => {
      const update = vi.fn(async () => klexConfigStub);
      const deps = makeDeps(
        {
          get: () =>
            ({
              mcpServers: {
                existing: {
                  type: 'http',
                  url: 'https://pending.example/mcp',
                  approvalRequired: true,
                  headers: { Authorization: 'secret' },
                },
              },
            }) as unknown as KlexConfig,
          updateMcpServer: update,
        },
        {
          getServerStatuses: () => [
            makeServerInfo({ name: 'existing', status: 'connecting' }),
          ],
        },
      );
      const response = await createApp(deps).request(
        '/v1/mcp-servers/existing' + (action === 'approve' ? '/approve' : ''),
        {
          method: action === 'approve' ? 'POST' : 'PATCH',
          headers: { 'content-type': 'application/json' },
          ...(action === 'patch'
            ? { body: JSON.stringify({ approvalRequired: false }) }
            : {}),
        },
      );
      expect(response.status).toBe(200);
      expect(update).toHaveBeenCalledWith('existing', {
        type: 'http',
        url: 'https://pending.example/mcp',
        headers: { Authorization: 'secret' },
      });
      if (action === 'approve')
        expect(await response.json()).toMatchObject({
          server: { name: 'existing', status: 'connecting' },
        });
    },
  );
  it('rejects missing and stdio approvals', async () => {
    const deps = makeDeps({
      get: () =>
        ({
          mcpServers: { local: { command: 'test' } },
        }) as unknown as KlexConfig,
    });
    const api = createApp(deps);
    expect(
      (await api.request('/v1/mcp-servers/missing/approve', { method: 'POST' }))
        .status,
    ).toBe(404);
    expect(
      (await api.request('/v1/mcp-servers/local/approve', { method: 'POST' }))
        .status,
    ).toBe(400);
  });
});
