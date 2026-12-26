import { describe, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { CloudConnectivity } from '@/cloud-connectivity';
import type { Config } from '@/config';
import type { Diagnostics, DiagnosticsTokenVerifier } from '@/diagnostics';
import type { Introspector } from '@/introspection';
import type { Mcp } from '@/mcp';
import type { ModelCallLogger } from '@/model-call-logger';
import type { ProviderRegistry } from '@/provider-registry';
import type { EpisodeSummaryLog } from '@/session/chat/extensions/episode-summary';
import { type Soul, SoulError } from '@/session/chat/extensions/soul';
import { createTodoList } from '@/session/chat/extensions/todos/todo-list';
import type { SessionHistory } from '@/session-history';
import type { SkillRegistry } from '@/skills';

import { type AdminApi, createAdminApi } from './admin-api';

const logger = {
  child: () => ({
    debug: () => undefined,
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined,
  }),
} as unknown as RootLogger;

const config = {} as Config;
const mcp = {} as Mcp;
const introspector = {} as Introspector;
const modelCallLogger = {} as ModelCallLogger;
const providerRegistry = {
  listProviderTypes: () => [],
  listInstances: () => [],
} as unknown as ProviderRegistry;
const cloudConnectivity = {
  start: async () => undefined,
  close: async () => undefined,
  getAccessToken: async () => 'token',
  invalidateAccessToken: () => undefined,
  getApiClient: () => ({}),
  isEnrolled: () => true,
  isCloudEnabled: () => true,
  isTrustedAuthorizationServer: () => true,
  getEnrollmentState: () => ({
    clientId: 'client-1',
    enrolledAt: '2025-01-01T00:00:00Z',
    kid: 'kid-1',
  }),
  getCloudBaseUrl: () => 'https://cloud.example',
  enroll: async () => ({
    clientId: 'client-1',
    enrolledAt: '2025-01-01T00:00:00Z',
  }),
  getTunnelState: () => 'disconnected',
} as unknown as CloudConnectivity;
const soul: Soul = {
  getStatus: async () => ({ failure: null }),
  get: () => null,
  create: async () => 'Created soul',
  update: async () => 'Updated soul',
  put: async (content) => content,
};
const sessionHistory = {} as unknown as SessionHistory;
const skillRegistry = {} as SkillRegistry;
const episodeSummaryLog: EpisodeSummaryLog = {
  isAvailable: () => false,
  list: async () => ({ items: [], nextCursor: null, hasMore: false }),
};
const todoList = createTodoList();
const diagnostics = {} as Diagnostics;
const diagnosticsTokens = {} as DiagnosticsTokenVerifier;

describe('AdminApi', () => {
  describe('dangerous local port enabled', () => {
    let api: AdminApi;

    it('starts and binds to the configured port', async () => {
      api = createAdminApi({
        logging: logger,
        config,
        mcp,
        introspector,
        modelCallLogger,
        providerRegistry,
        cloudConnectivity,
        diagnostics,
        diagnosticsTokens,
        sessionHistory,
        skillRegistry,
        episodeSummaryLog,
        todoList,
        soul,
        localPort: 19999,
        timezone: 'UTC',
      });

      await api.start();

      // Verify the port is listening by making a request. The server binds
      // loopback only, so the client must dial 127.0.0.1 explicitly.
      const response = await fetch('http://127.0.0.1:19999/v1/health');
      expect(response.status).toBe(200);
    });

    it('closes the server', async () => {
      await api.close();

      await expect(fetch('http://127.0.0.1:19999/v1/health')).rejects.toThrow();
    });
  });

  describe('private mode', () => {
    let api: AdminApi;

    it('starts without binding a local port', async () => {
      api = createAdminApi({
        logging: logger,
        config,
        mcp,
        introspector,
        modelCallLogger,
        providerRegistry,
        cloudConnectivity,
        diagnostics,
        diagnosticsTokens,
        sessionHistory,
        skillRegistry,
        episodeSummaryLog,
        todoList,
        soul,
        localPort: undefined,
        timezone: 'UTC',
      });

      await api.start();

      await expect(fetch('http://127.0.0.1:19998/v1/health')).rejects.toThrow();

      const response = await api.handle(
        new Request('http://klex.local/v1/health'),
      );
      expect(response.status).toBe(200);
    });

    it.each([
      ['unknown path', new Request('http://klex.local/v1/unknown')],
      [
        'unsupported method',
        new Request('http://klex.local/v1/health', { method: 'POST' }),
      ],
    ])('formats %s errors as JSON', async (_case, request) => {
      const response = await api.handle(request);

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: 'Not found',
        code: 'not_found',
      });
    });

    it('does not expose removed god-message routes or OpenAPI schemas', async () => {
      for (const [path, method] of [
        ['/v1/god-messages', 'POST'],
        ['/v1/god-messages/session', 'GET'],
        ['/v1/god-messages/messages', 'GET'],
        ['/v1/god-messages/reset', 'POST'],
      ]) {
        const response = await api.handle(
          new Request(`http://klex.local${path}`, { method }),
        );
        expect(response.status).toBe(404);
      }
      const response = await api.handle(
        new Request('http://klex.local/v1/openapi.json'),
      );
      expect(await response.text()).not.toMatch(
        /god-message|GodMessage|GodSession/,
      );
    });

    it('serves the soul contract and advertises it in OpenAPI through the admin handler', async () => {
      const read = await api.handle(new Request('http://klex.local/v1/soul'));
      expect(read.status).toBe(200);
      expect(await read.json()).toBeNull();
      for (const [method, status, expected] of [
        ['POST', 201, 'Created soul'],
        ['PATCH', 200, 'Updated soul'],
      ] as const) {
        const response = await api.handle(
          new Request('http://klex.local/v1/soul', {
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ instructions: 'Be precise' }),
          }),
        );
        expect(response.status).toBe(status);
        expect(await response.json()).toBe(expected);
      }
      const put = await api.handle(
        new Request('http://klex.local/v1/soul', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ soul: 'Template soul' }),
        }),
      );
      expect(put.status).toBe(200);
      expect(await put.json()).toBe('Template soul');
      const spec = await api.handle(
        new Request('http://klex.local/v1/openapi.json'),
      );
      expect(await spec.json()).toMatchObject({
        paths: { '/v1/soul': { get: {}, post: {}, patch: {}, put: {} } },
      });
    });

    it('cancels in-flight soul writes on shutdown without a local listener', async () => {
      const started = Promise.withResolvers<AbortSignal>();
      const create: Soul['create'] = async (_instructions, signal) => {
        if (!signal) throw new Error('Missing cancellation signal');
        started.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        throw new SoulError('request_cancelled', 'Cancelled');
      };
      const closingApi = createAdminApi({
        logging: logger,
        config,
        mcp,
        introspector,
        modelCallLogger,
        providerRegistry,
        cloudConnectivity,
        diagnostics,
        diagnosticsTokens,
        sessionHistory,
        skillRegistry,
        episodeSummaryLog,
        todoList,
        soul: { ...soul, create },
        localPort: undefined,
        timezone: 'UTC',
      });
      await closingApi.start();
      try {
        const response = closingApi.handle(
          new Request('http://klex.local/v1/soul', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ instructions: 'Be precise' }),
          }),
        );
        const signal = await started.promise;
        expect(signal.aborted).toBe(false);
        await closingApi.close();
        expect(signal.aborted).toBe(true);
        expect((await response).status).toBe(503);
      } finally {
        await closingApi.close();
      }
    });

    it('close() is safe without a local listener', async () => {
      await api.close();
    });
  });
});
