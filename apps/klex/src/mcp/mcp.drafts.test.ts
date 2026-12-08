import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { CloudConnectivity } from '@/cloud-connectivity';
import {
  type Config,
  type ConfigListener,
  ConfigValidationError,
  type KlexConfig,
  type McpServerConfig,
} from '@/config';

import {
  type ConnectMcpServerOptions,
  McpAuthorizationRequiredError,
  type McpConnection,
  type McpConnectionFactory,
} from './connection';
import { createMcp, type Mcp } from './mcp';
import { McpPendingAuthorizationRegistry } from './oauth/pending-authorizations';
import * as registeredClient from './oauth/register-client';
import { McpOAuthStore } from './oauth/store';

const url = 'https://mcp.example.com/mcp';
const redirect = 'https://cloud.example.com/v1/mcp-oauth/callback';
const issuer = 'https://auth.example.com';
const key = (name: string, serverUrl = url) => `${name}\u0000${serverUrl}`;
const cloudReady: Partial<CloudConnectivity> = {
  isCloudEnabled: () => true,
  isEnrolled: () => true,
  getTunnelState: () => 'connected',
  getCloudBaseUrl: () => 'https://cloud.example.com',
};
const logging = {
  child: () => ({
    debug: () => undefined,
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined,
  }),
} as unknown as RootLogger;

const directories: string[] = [];
const modules: Mcp[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(modules.splice(0).map((mcp) => mcp.close()));
  await Promise.all(
    directories.splice(0).map((directory) =>
      // An aborted attempt may still be finishing a write.
      rm(directory, { recursive: true, force: true, maxRetries: 5 }),
    ),
  );
  vi.restoreAllMocks();
});

function connection(namespace: string): McpConnection {
  return {
    namespace,
    metadata: {},
    tools: [{ name: 'search', inputSchema: { type: 'object' } }],
    supportsPushNotifications: false,
    supportsRealtimeMedia: false,
    supportsResourceSubscription: false,
    close: vi.fn(async () => undefined),
    listResources: async () => ({ resources: [] }),
    listResourceTemplates: async () => ({ resourceTemplates: [] }),
  } as unknown as McpConnection;
}

interface ServerBehavior {
  needsAuth?: boolean;
  /** Held before anything is parked, e.g. slow discovery. */
  beforePark?: Promise<void>;
  /** Held between the callback and the token exchange. */
  exchange?: Promise<void>;
  /** Fails before anything else, e.g. `initialize` rejected. */
  failConnect?: Error;
  /** Fails after client registration, before any authorization is parked. */
  failBeforePark?: Error;
  exchangeFails?: boolean;
  timeoutMs?: number;
}

/**
 * Emulates the real connect path: dynamic registration writes a client
 * secret to the store before consent, an interactive attempt parks on the
 * registry, and a code is exchanged for tokens.
 */
function oauthServer(
  persistent: McpOAuthStore,
  registry: McpPendingAuthorizationRegistry,
  behavior: (namespace: string) => ServerBehavior,
) {
  const interactive: (boolean | undefined)[] = [];
  const attempts: ConnectMcpServerOptions[] = [];
  const connections: McpConnection[] = [];
  let attempt = 0;
  const connect: McpConnectionFactory = async (options) => {
    interactive.push(options.interactiveAuthorization);
    attempts.push(options);
    const { namespace, signal } = options;
    const store = options.oauthStore ?? persistent;
    const connected = () => {
      const created = connection(namespace);
      connections.push(created);
      return created;
    };
    const serverUrl = 'url' in options.config ? options.config.url : '';
    const storeKey = key(namespace, serverUrl);
    const mode = behavior(namespace);
    if (mode.failConnect) throw mode.failConnect;
    if (!mode.needsAuth || (await store.tokens(storeKey))) return connected();
    if (mode.beforePark) await mode.beforePark;
    signal.throwIfAborted();
    await store.saveClientInformation(
      storeKey,
      redirect,
      { client_id: 'dcr', client_secret: 'dcr-secret' },
      issuer,
      signal,
    );
    if (mode.failBeforePark) throw mode.failBeforePark;
    if (options.interactiveAuthorization === false)
      throw new McpAuthorizationRequiredError(new Error('not requested'));
    const state = `state-${++attempt}`;
    const params = await registry
      .register(
        {
          serverName: namespace,
          serverUrl,
          authorizationUrl: `${issuer}/authorize?state=${state}`,
          state,
        },
        { signal, timeoutMs: mode.timeoutMs ?? 60_000 },
      )
      .catch((error: unknown) => {
        throw new McpAuthorizationRequiredError(error);
      });
    const denied = params.get('error');
    if (denied) throw new McpAuthorizationRequiredError(new Error(denied));
    if (mode.exchange) await mode.exchange;
    if (mode.exchangeFails)
      throw new McpAuthorizationRequiredError(new Error('invalid_grant'));
    await store.saveTokens(
      storeKey,
      { access_token: 'access', token_type: 'Bearer' },
      undefined,
      signal,
    );
    return connected();
  };
  return { connect, interactive, attempts, connections };
}

async function setup(
  initial: Record<string, McpServerConfig>,
  behavior: (namespace: string) => ServerBehavior = () => ({
    needsAuth: true,
  }),
  directory?: string,
  hooks: {
    /** Before the config mutator runs. */
    beforeMutate?: () => Promise<void>;
    /** After the mutator ran, before the write is published. */
    afterMutate?: () => Promise<void>;
  } = {},
) {
  const dataDirectory =
    directory ?? (await mkdtemp(join(tmpdir(), 'klex-mcp-drafts-')));
  if (!directory) directories.push(dataDirectory);
  let servers = structuredClone(initial);
  let listener: ConfigListener | undefined;
  const notify = () => listener?.({ mcpServers: servers } as KlexConfig);
  const config = {
    get: () => ({ mcpServers: servers }),
    getMcpServers: () => servers,
    resolveEnvironment: <T>(value: T) => value,
    subscribe: (next: ConfigListener) => {
      listener = next;
      return () => {
        if (listener === next) listener = undefined;
      };
    },
    mutate: async (fn: (value: KlexConfig) => KlexConfig) => {
      await hooks.beforeMutate?.();
      const next = fn({ mcpServers: servers } as KlexConfig);
      await hooks.afterMutate?.();
      servers = next.mcpServers;
      await notify();
      return next;
    },
    removeMcpServer: async (name: string) => {
      if (!servers[name])
        throw new ConfigValidationError('MCP server not found', {
          code: 'not_found',
        });
      const next = { ...servers };
      delete next[name];
      servers = next;
      await notify();
      return { mcpServers: next } as KlexConfig;
    },
  };
  const store = new McpOAuthStore(
    join(dataDirectory, 'credentials', 'mcp-oauth.json'),
  );
  const registry = new McpPendingAuthorizationRegistry();
  const server = oauthServer(store, registry, behavior);
  const mcp = createMcp({
    config: config as unknown as Config,
    logging,
    dataDirectory,
    connect: server.connect,
    cloudConnectivity: cloudReady as CloudConnectivity,
    pendingAuthorizations: registry,
    oauthStore: store,
  });
  modules.push(mcp);
  return {
    mcp,
    store,
    registry,
    dataDirectory,
    interactive: server.interactive,
    attempts: server.attempts,
    connections: server.connections,
    servers: () => servers,
    async publish(next: Record<string, McpServerConfig>) {
      servers = structuredClone(next);
      await notify();
    },
  };
}

function row(mcp: Mcp, name: string) {
  return mcp.getServerStatuses().find((server) => server.name === name);
}

async function namespaces(mcp: Mcp): Promise<string[]> {
  const snapshot = await mcp.snapshot({
    executionId: 'test',
    signal: new AbortController().signal,
  });
  return snapshot.namespaces.map((namespace) => namespace.name);
}

describe('MCP connectedAt', () => {
  it('stamps the first connect, keeps it through revocation and reports addedAt', async () => {
    const addedAt = '2026-12-01T00:00:00.000Z';
    const first = await setup(
      { notion: { url, addedAt }, local: { command: 'node' } },
      () => ({}),
    );
    await first.mcp.start();
    await vi.waitFor(() =>
      expect(row(first.mcp, 'notion')?.connectedAt).toEqual(expect.any(String)),
    );
    const connectedAt = row(first.mcp, 'notion')?.connectedAt;
    expect(row(first.mcp, 'notion')).toMatchObject({
      status: 'connected',
      addedAt,
    });
    // stdio servers have no OAuth state; entries without addedAt report null.
    expect(row(first.mcp, 'local')).toMatchObject({
      connectedAt: null,
      addedAt: null,
    });
    await first.mcp.close();

    // Revoked later: tokens gone, sign-in required, still "connected once".
    await first.store.invalidate(key('notion'), 'all');
    const second = await setup(
      { notion: { url, addedAt } },
      () => ({ needsAuth: true }),
      first.dataDirectory,
    );
    await second.mcp.start();
    await vi.waitFor(() =>
      expect(row(second.mcp, 'notion')?.status).toBe('authorization_required'),
    );
    expect(row(second.mcp, 'notion')?.connectedAt).toBe(connectedAt);
  });

  it('counts entries saved before the stamp existed as connected only with tokens', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'klex-mcp-drafts-'));
    directories.push(directory);
    const legacy = new McpOAuthStore(
      join(directory, 'credentials', 'mcp-oauth.json'),
    );
    await legacy.saveTokens(key('notion'), {
      access_token: 'old',
      token_type: 'Bearer',
    });
    await legacy.saveCodeVerifier(key('apollo'), 'abandoned');
    // Saved by this version (it has addedAt), got tokens, never connected.
    await legacy.saveTokens(key('fresh'), {
      access_token: 'new',
      token_type: 'Bearer',
    });
    const h = await setup(
      {
        notion: { url },
        apollo: { url },
        fresh: { url, addedAt: '2026-12-08T00:00:00.000Z' },
      },
      (namespace) => ({
        needsAuth: true,
        ...(namespace === 'fresh'
          ? { failConnect: new Error('initialize failed') }
          : {}),
      }),
      directory,
    );
    await h.mcp.start();
    expect(row(h.mcp, 'notion')?.connectedAt).toEqual(expect.any(String));
    await vi.waitFor(() => expect(row(h.mcp, 'fresh')?.status).toBe('error'));
    expect(row(h.mcp, 'fresh')?.connectedAt).toBeNull();
    await vi.waitFor(() =>
      expect(row(h.mcp, 'apollo')?.status).toBe('authorization_required'),
    );
    expect(row(h.mcp, 'apollo')?.connectedAt).toBeNull();
  });
});

describe('MCP server drafts', () => {
  it('stays unlisted and without tools until its sign-in succeeds, then is saved', async () => {
    const h = await setup({});
    await h.mcp.start();
    await h.mcp.addDraftServer('notion-1', { url });
    expect(h.mcp.getServerStatuses()).toEqual([]);

    const result = await h.mcp.requestAuthorization('notion-1');
    expect(result).toMatchObject({ outcome: 'pending' });
    if (result.outcome !== 'pending') throw new Error('Expected pending');
    expect(h.mcp.getServerStatuses()).toEqual([]);
    expect(await namespaces(h.mcp)).toEqual([]);
    expect(h.servers()).toEqual({});

    h.mcp.completeAuthorization(
      result.authorization.state,
      new URLSearchParams({ code: 'code' }),
    );
    await vi.waitFor(() =>
      expect(row(h.mcp, 'notion-1')?.status).toBe('connected'),
    );
    expect(h.servers()).toEqual({
      'notion-1': { url, addedAt: expect.any(String) },
    });
    expect(row(h.mcp, 'notion-1')).toMatchObject({
      connectedAt: expect.any(String),
      addedAt: h.servers()['notion-1']?.addedAt,
    });
    expect(await namespaces(h.mcp)).toEqual(['notion-1']);
  });

  it('is saved at once and answered already_connected when no sign-in is needed', async () => {
    const h = await setup({}, () => ({}));
    await h.mcp.start();
    await h.mcp.addDraftServer('public', { url });
    await expect(h.mcp.requestAuthorization('public')).resolves.toEqual({
      outcome: 'already_connected',
    });
    expect(h.servers().public).toEqual({ url, addedAt: expect.any(String) });
    expect(row(h.mcp, 'public')).toMatchObject({
      status: 'connected',
      connectedAt: expect.any(String),
    });
  });

  it.each([
    'cancel',
    'denial',
    'timeout',
    'failed exchange',
    'connect error',
  ] as const)(
    'leaves nothing behind when the first attempt ends by %s',
    async (ending) => {
      const h = await setup({}, () => ({
        needsAuth: true,
        ...(ending === 'timeout' ? { timeoutMs: 20 } : {}),
        ...(ending === 'failed exchange' ? { exchangeFails: true } : {}),
        ...(ending === 'connect error'
          ? {
              failBeforePark: new TypeError(
                'fetch failed: https://10.0.0.1/?sig=secret',
              ),
            }
          : {}),
      }));
      await h.mcp.start();
      await h.mcp.addDraftServer('apollo-1', { url });
      const result = await h.mcp.requestAuthorization('apollo-1');
      if (ending === 'connect error') {
        expect(result).toEqual({
          outcome: 'connect_failed',
          message: 'The server could not be reached.',
        });
      } else {
        if (result.outcome !== 'pending') throw new Error('Expected pending');
        // Consent pending: the dynamic client exists in memory only.
        expect(await h.store.summarize(key('apollo-1'))).toMatchObject({
          hasServerEntry: false,
        });
        const { state } = result.authorization;
        if (ending === 'cancel')
          expect(h.mcp.cancelAuthorization('apollo-1')).toBe(true);
        if (ending === 'denial')
          h.mcp.completeAuthorization(
            state,
            new URLSearchParams({ error: 'access_denied' }),
          );
        if (ending === 'failed exchange')
          h.mcp.completeAuthorization(
            state,
            new URLSearchParams({ code: 'code' }),
          );
      }
      await vi.waitFor(() =>
        expect(h.registry.findByServer('apollo-1')).toBeUndefined(),
      );
      await vi.waitFor(async () =>
        expect(
          await h.attempts.at(-1)?.oauthStore?.summarize(key('apollo-1')),
        ).toMatchObject({ hasServerEntry: false }),
      );
      expect(await h.store.summarize(key('apollo-1'))).toMatchObject({
        hasServerEntry: false,
      });
      expect(h.mcp.getServerStatuses()).toEqual([]);
      expect(h.servers()).toEqual({});
      expect(await h.mcp.requestAuthorization('apollo-1')).toEqual({
        outcome: 'not_found',
      });
      // The name is free again.
      await expect(
        h.mcp.addDraftServer('apollo-1', { url }),
      ).resolves.toBeUndefined();
    },
  );

  it('drops a relayed OAuth client secret with an abandoned draft', async () => {
    vi.spyOn(registeredClient, 'saveRegisteredOAuthClient').mockImplementation(
      async (store, serverName, serverUrl, _redirectUrl, client) => {
        await store.saveClientInformation(
          `${serverName}\u0000${serverUrl}`,
          redirect,
          {
            client_id: client.clientId,
            ...(client.clientSecret
              ? { client_secret: client.clientSecret }
              : {}),
          },
          issuer,
        );
      },
    );
    const h = await setup({});
    await h.mcp.start();
    await h.mcp.addDraftServer('hubspot-1', { url });
    const result = await h.mcp.requestAuthorization('hubspot-1', {
      clientId: 'customer-app',
      clientSecret: 'customer-secret',
    });
    expect(result).toMatchObject({ outcome: 'pending' });
    const draftStore = h.attempts.at(-1)?.oauthStore;
    expect(await draftStore?.summarize(key('hubspot-1'))).toMatchObject({
      hasClientInformation: true,
    });
    // Never on disk, so an abrupt exit leaves no secret behind.
    expect(await h.store.summarize(key('hubspot-1'))).toMatchObject({
      hasServerEntry: false,
    });
    expect(h.mcp.cancelAuthorization('hubspot-1')).toBe(true);
    expect(
      await draftStore?.clientInformation(key('hubspot-1'), redirect, issuer),
    ).toBeUndefined();
  });

  it('replaces a draft re-added under its name and never shadows a configured server', async () => {
    const other = 'https://other.example.com/mcp';
    const h = await setup({ existing: { url } });
    await h.mcp.start();
    await expect(
      h.mcp.addDraftServer('existing', { url }),
    ).rejects.toMatchObject({ code: 'already_exists' });

    await h.mcp.addDraftServer('custom', { url });
    expect(await h.mcp.requestAuthorization('custom')).toMatchObject({
      outcome: 'pending',
    });
    await h.mcp.addDraftServer('custom', { url: other });
    expect(h.registry.findByServer('custom')).toBeUndefined();
    expect(await h.store.summarize(key('custom'))).toMatchObject({
      hasServerEntry: false,
    });
    expect(await h.mcp.requestAuthorization('custom')).toMatchObject({
      outcome: 'pending',
      authorization: { serverUrl: other },
    });
  });

  it('removes a draft through removeServer and its OAuth state on shutdown', async () => {
    const h = await setup({});
    await h.mcp.start();
    await h.mcp.addDraftServer('removed', { url });
    await h.mcp.requestAuthorization('removed');
    await h.mcp.removeServer('removed');
    expect(await h.store.summarize(key('removed'))).toMatchObject({
      hasServerEntry: false,
    });
    await expect(h.mcp.removeServer('removed')).rejects.toMatchObject({
      code: 'not_found',
    });

    await h.mcp.addDraftServer('open', { url });
    await h.mcp.requestAuthorization('open');
    expect(
      await h.attempts.at(-1)?.oauthStore?.summarize(key('open')),
    ).toMatchObject({ hasClientInformation: true });
    await h.mcp.close();
    expect(h.registry.findByServer('open')).toBeUndefined();
    expect(await h.store.summarize(key('open'))).toMatchObject({
      hasServerEntry: false,
    });
  });
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe('MCP server draft races', () => {
  it('rejects drafts that cannot sign in and expires drafts nobody finishes', async () => {
    const h = await setup({});
    await h.mcp.start();
    await expect(
      h.mcp.addDraftServer('manual', {
        url,
        headers: { Authorization: 'Bearer x' },
      }),
    ).rejects.toMatchObject({ code: 'validation' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await h.mcp.addDraftServer('idle', { url });
    vi.advanceTimersByTime(20 * 60_000);
    vi.useRealTimers();
    expect(await h.mcp.requestAuthorization('idle')).toEqual({
      outcome: 'not_found',
    });
  });

  it('lets a configured server supersede a waiting draft of the same name', async () => {
    const h = await setup({});
    await h.mcp.start();
    await h.mcp.addDraftServer('notion', { url });
    expect(await h.mcp.requestAuthorization('notion')).toMatchObject({
      outcome: 'pending',
    });
    const draftStore = h.attempts.at(-1)?.oauthStore;

    // The bot adds the same name and URL while consent is pending.
    await h.publish({ notion: { url } });
    expect(h.registry.findByServer('notion')).toBeUndefined();
    expect(await draftStore?.summarize(key('notion'))).toMatchObject({
      hasServerEntry: false,
    });
    await vi.waitFor(() =>
      expect(row(h.mcp, 'notion')?.status).toBe('authorization_required'),
    );
    // A fresh, non-interactive attempt on the persistent store.
    expect(h.attempts.at(-1)).toMatchObject({
      interactiveAuthorization: false,
    });
    expect(h.attempts.at(-1)?.oauthStore).toBeUndefined();
    expect(h.servers()).toEqual({ notion: { url } });
    expect(row(h.mcp, 'notion')).toMatchObject({
      connectedAt: null,
      addedAt: null,
    });
  });

  it('cancels a draft before its authorization is parked and during the exchange', async () => {
    const early = gate();
    const h = await setup({}, () => ({
      needsAuth: true,
      beforePark: early.opened,
    }));
    await h.mcp.start();
    await h.mcp.addDraftServer('slow', { url });
    const request = h.mcp.requestAuthorization('slow');
    await vi.waitFor(() => expect(h.attempts).toHaveLength(1));
    expect(h.mcp.cancelAuthorization('slow')).toBe(true);
    early.open();
    expect(await request).toEqual({ outcome: 'not_found' });
    expect(h.registry.findByServer('slow')).toBeUndefined();

    const exchange = gate();
    const late = await setup({}, () => ({
      needsAuth: true,
      exchange: exchange.opened,
    }));
    await late.mcp.start();
    await late.mcp.addDraftServer('slow', { url });
    const result = await late.mcp.requestAuthorization('slow');
    if (result.outcome !== 'pending') throw new Error('Expected pending');
    late.mcp.completeAuthorization(
      result.authorization.state,
      new URLSearchParams({ code: 'code' }),
    );
    // Callback consumed, exchange in flight: no pending entry is left.
    expect(late.registry.findByServer('slow')).toBeUndefined();
    expect(late.mcp.cancelAuthorization('slow')).toBe(true);
    exchange.open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(late.servers()).toEqual({});
    expect(late.connections).toHaveLength(0);
    expect(await late.store.summarize(key('slow'))).toMatchObject({
      hasServerEntry: false,
    });
  });

  it('answers timeout and drops the draft when client setup eats the deadline', async () => {
    vi.spyOn(registeredClient, 'saveRegisteredOAuthClient').mockImplementation(
      (_store, _name, _url, _redirect, _client, options) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          options?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(options.signal?.reason);
          });
        }),
    );
    const never = gate();
    const h = await setup({}, () => ({
      needsAuth: true,
      beforePark: never.opened,
    }));
    await h.mcp.start();
    await h.mcp.addDraftServer('slow', { url });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const request = h.mcp.requestAuthorization('slow', { clientId: 'app' });
    await vi.advanceTimersByTimeAsync(10_000);
    // Setup took 10 of the 15 seconds; the attempt gets only the rest.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await request).toEqual({ outcome: 'timeout' });
    vi.useRealTimers();
    expect(await h.mcp.requestAuthorization('slow')).toEqual({
      outcome: 'not_found',
    });
  });

  it('keeps a draft whose config write outlasts the deadline', async () => {
    const written = gate();
    const release = gate();
    let hold = true;
    const h = await setup({}, () => ({}), undefined, {
      afterMutate: async () => {
        if (!hold) return;
        hold = false;
        written.open();
        await release.opened;
      },
    });
    await h.mcp.start();
    await h.mcp.addDraftServer('slow', { url });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const request = h.mcp.requestAuthorization('slow');
    await written.opened;
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    release.open();
    expect(await request).toEqual({ outcome: 'already_connected' });
    expect(h.servers().slow).toEqual({ url, addedAt: expect.any(String) });
    expect(row(h.mcp, 'slow')?.status).toBe('connected');
  });

  it('answers at the deadline for a draft cancelled before its attempt parked', async () => {
    const never = gate();
    const h = await setup({}, () => ({
      needsAuth: true,
      beforePark: never.opened,
    }));
    await h.mcp.start();
    await h.mcp.addDraftServer('stuck', { url });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const request = h.mcp.requestAuthorization('stuck');
    await vi.waitFor(() => expect(h.attempts).toHaveLength(1));
    expect(h.mcp.cancelAuthorization('stuck')).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    expect(await request).toEqual({ outcome: 'timeout' });
    expect(h.servers()).toEqual({});
    await expect(h.mcp.requestAuthorization('stuck')).resolves.toEqual({
      outcome: 'not_found',
    });
  });

  it('reconnects a draft whose connection closes while it is being saved', async () => {
    const written = gate();
    const release = gate();
    let hold = true;
    const h = await setup({}, () => ({}), undefined, {
      afterMutate: async () => {
        if (!hold) return;
        hold = false;
        written.open();
        await release.opened;
      },
    });
    await h.mcp.start();
    await h.mcp.addDraftServer('flaky', { url });
    const request = h.mcp.requestAuthorization('flaky');
    await written.opened;
    const connection = h.connections[0];
    if (!connection) throw new Error('Expected a connection');
    h.attempts[0]?.onDisconnect(connection);
    release.open();
    expect(await request).toEqual({ outcome: 'already_connected' });
    expect(h.servers().flaky).toEqual({ url, addedAt: expect.any(String) });
    expect(row(h.mcp, 'flaky')?.status).not.toBe('connected');
    expect(await namespaces(h.mcp)).toEqual([]);
    // The scheduled reconnect brings it back.
    await vi.waitFor(
      () => expect(row(h.mcp, 'flaky')?.status).toBe('connected'),
      { timeout: 5_000 },
    );
  });

  it.each(['before', 'after'] as const)(
    'keeps config and credentials in agreement when shutdown lands %s the config write',
    async (moment) => {
      const reached = gate();
      const release = gate();
      let hold = true;
      const pause = async () => {
        if (!hold) return;
        hold = false;
        reached.open();
        await release.opened;
      };
      const h = await setup({}, () => ({ needsAuth: true }), undefined, {
        ...(moment === 'before' ? { beforeMutate: pause } : {}),
        ...(moment === 'after' ? { afterMutate: pause } : {}),
      });
      await h.mcp.start();
      await h.mcp.addDraftServer('notion', { url });
      const result = await h.mcp.requestAuthorization('notion');
      if (result.outcome !== 'pending') throw new Error('Expected pending');
      h.mcp.completeAuthorization(
        result.authorization.state,
        new URLSearchParams({ code: 'code' }),
      );
      await reached.opened;
      const closed = h.mcp.close();
      release.open();
      await closed;
      const saved = await h.store.summarize(key('notion'));
      if (moment === 'before') {
        expect(h.servers()).toEqual({});
        expect(saved).toMatchObject({ hasServerEntry: false });
      } else {
        expect(h.servers().notion).toEqual({
          url,
          addedAt: expect.any(String),
        });
        expect(saved).toMatchObject({ hasTokens: true });
        expect(
          (await h.store.connectedAtByServer('unused')).get(key('notion')),
        ).toBe(h.servers().notion?.addedAt);
      }
    },
  );
});

describe('MCP connectedAt across URL edits', () => {
  it('forgets the old stamp when a running server goes from A to B and back', async () => {
    const other = 'https://other.example.com/mcp';
    let reachable = true;
    const h = await setup({ notion: { url } }, () =>
      reachable ? {} : { needsAuth: true },
    );
    await h.mcp.start();
    await vi.waitFor(() =>
      expect(row(h.mcp, 'notion')?.connectedAt).toEqual(expect.any(String)),
    );
    reachable = false;
    await h.publish({ notion: { url: other } });
    await vi.waitFor(() =>
      expect(row(h.mcp, 'notion')?.status).toBe('authorization_required'),
    );
    expect(row(h.mcp, 'notion')?.connectedAt).toBeNull();
    await h.publish({ notion: { url } });
    await vi.waitFor(() =>
      expect(row(h.mcp, 'notion')?.status).toBe('authorization_required'),
    );
    expect(row(h.mcp, 'notion')?.connectedAt).toBeNull();
    await vi.waitFor(async () =>
      expect(
        (await h.store.connectedAtByServer('unused')).has(key('notion')),
      ).toBe(false),
    );
  });
});

describe('MCP authorization parking', () => {
  it('parks a cloud authorization only for attempts somebody asked for', async () => {
    const h = await setup({ revoked: { url } });
    await h.mcp.start();
    await vi.waitFor(() =>
      expect(row(h.mcp, 'revoked')?.status).toBe('authorization_required'),
    );
    expect(h.interactive).toEqual([false]);
    expect(row(h.mcp, 'revoked')?.authorization).toBeNull();

    expect(await h.mcp.requestAuthorization('revoked')).toMatchObject({
      outcome: 'pending',
    });
    expect(h.interactive).toEqual([false, true]);
  });
});
