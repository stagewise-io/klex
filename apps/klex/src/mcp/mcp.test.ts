import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';
import type {
  PushNotification,
  PushNotificationNotification,
} from '@stagewise/mcp-extension-push-notifications';

import type { CloudConnectivity } from '@/cloud-connectivity';
import type {
  Config,
  ConfigListener,
  KlexConfig,
  McpServerConfig,
} from '@/config';

import {
  type ConnectMcpServerOptions,
  McpAuthorizationRequiredError,
  type McpConnection,
  type McpConnectionFactory,
  type McpServerMetadata,
} from './connection';
import { createMcp, type Mcp, shouldUseCloudAuthorization } from './mcp';
import { McpPendingAuthorizationRegistry } from './oauth/pending-authorizations';
import * as registeredClient from './oauth/register-client';

const logging = {
  child: () => ({
    debug: () => undefined,
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined,
  }),
} as unknown as RootLogger;

const pushNotification: PushNotification = {
  eventId: 'event-1',
  sourceId: 'chat:local',
  type: 'chat.message.received',
  createdAt: '2026-07-20T10:30:00.000Z',
  content: [{ type: 'text', text: 'hello' }],
};

const toolContext = {
  executionId: 'test',
  sessionId: 'test-session',
  signal: new AbortController().signal,
};

afterEach(() => {
  vi.useRealTimers();
});

function createConfigHarness(initial: Record<string, McpServerConfig>): {
  config: Config;
  publish(servers: Record<string, McpServerConfig>): Promise<void>;
} {
  let servers = structuredClone(initial);
  let listener: ConfigListener | undefined;
  const config = {
    get: () => ({ mcpServers: servers }),
    resolveEnvironment: <T>(value: T) => value,
    mutate: async (fn: (value: KlexConfig) => KlexConfig) => {
      const next = fn({ mcpServers: servers } as KlexConfig);
      servers = next.mcpServers;
      await listener?.(next);
      return next;
    },
    getMcpServers: () => servers,
    subscribe: (next: ConfigListener) => {
      listener = next;
      return () => {
        if (listener === next) listener = undefined;
      };
    },
  } as unknown as Config;
  return {
    config,
    async publish(next) {
      servers = structuredClone(next);
      await listener?.({ mcpServers: servers } as unknown as KlexConfig);
    },
  };
}

function connection(namespace: string): McpConnection {
  return {
    namespace,
    metadata: {},
    tools: [
      {
        name: 'echo',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    supportsPushNotifications: false,
    pushNotifications: {},
    supportsRealtimeMedia: false,
    realtimeMedia: {},
    supportsResourceSubscription: false,
    invoke: vi.fn(),
    close: vi.fn(async () => undefined),
  } as unknown as McpConnection;
}

describe('agent Events watches', () => {
  it('discovers, deduplicates, persists and removes without reconnecting', async () => {
    const h = createConfigHarness({
      test: { url: 'https://test.example/mcp', headers: { Secret: 'keep' } },
    });
    const descriptor = {
      name: 'x',
      delivery: ['poll'],
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    };
    const events = {
      listEvents: vi.fn().mockResolvedValue([descriptor]),
      listEventsPage: vi.fn().mockResolvedValue({ events: [descriptor] }),
      poll: vi.fn(
        async (_p, options) =>
          new Promise((resolve) =>
            options.request.signal.addEventListener(
              'abort',
              () => resolve({ events: [] }),
              { once: true },
            ),
          ),
      ),
    };
    const c = {
      ...connection('test'),
      supportsEvents: true,
      events,
    } as unknown as McpConnection;
    const connect = vi.fn(async () => c);
    const mcp = createMcp({
      config: h.config,
      logging,
      dataDirectory: join(tmpdir(), randomTestDirectory()),
      connect,
    });
    await mcp.start();
    try {
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(mcp.getServerStatuses()[0]?.status).toBe('connected'),
      );
      const summary = await mcp.listMcpEvents('test');
      expect(summary.events[0]?.inputSchema).toBeUndefined();
      expect(
        (await mcp.listMcpEvents('test', { name: 'x' })).events[0]?.inputSchema,
      ).toBeDefined();
      await expect(mcp.watchMcpEvents('test', 'x', {})).rejects.toThrow(
        'invalid',
      );
      expect(h.config.get().mcpServers.test?.events).toBeUndefined();
      const first = await mcp.watchMcpEvents('test', 'x', { id: 'a' });
      const [second, concurrent] = await Promise.all([
        mcp.watchMcpEvents('test', 'x', { id: 'a' }),
        mcp.watchMcpEvents('test', 'x', { id: 'a' }),
      ]);
      expect(concurrent.watch.watchId).toBe(first.watch.watchId);
      expect(second.alreadyExisted).toBe(true);
      expect(second.watch.watchId).toBe(first.watch.watchId);
      expect(h.config.get().mcpServers.test?.events).toHaveLength(1);
      expect(h.config.get().mcpServers.test).toHaveProperty(
        'headers.Secret',
        'keep',
      );
      expect(mcp.getEventWatches()).toHaveLength(1);
      events.listEventsPage.mockResolvedValueOnce({
        events: [{ ...descriptor, description: 'x'.repeat(65536) }],
      } as never);
      await expect(mcp.listMcpEvents('test', { name: 'x' })).rejects.toThrow(
        'limit',
      );
      await expect(
        mcp.listMcpEvents('test', { name: 'x', cursor: 'page' }),
      ).rejects.toThrow('combined');
      const mutate = h.config.mutate;
      h.config.mutate = vi
        .fn()
        .mockRejectedValueOnce(new Error('disk unavailable'));
      await expect(
        mcp.watchMcpEvents('test', 'x', { id: 'b' }),
      ).rejects.toThrow('disk unavailable');
      h.config.mutate = mutate;
      expect(mcp.getEventWatches()).toHaveLength(1);
      expect(await mcp.unwatchMcpEvents(first.watch.watchId)).toEqual({
        removed: true,
      });
      expect(await mcp.unwatchMcpEvents(first.watch.watchId)).toEqual({
        removed: false,
      });
      expect(mcp.getEventWatches()).toEqual([]);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(c.close).not.toHaveBeenCalled();
    } finally {
      await mcp.close();
    }
  });
});

function randomTestDirectory(): string {
  return `events-watch-${Date.now()}-${Math.random()}`;
}

function resourceSubscriptionConnection(namespace: string): McpConnection {
  return {
    ...connection(namespace),
    supportsResourceSubscription: true,
    subscribeResource: vi.fn(async () => undefined),
    unsubscribeResource: vi.fn(async () => undefined),
  } as unknown as McpConnection;
}

function pushNotificationConnection(
  pushNotifications: Record<string, unknown>,
): McpConnection {
  return {
    ...connection('chat'),
    metadata: { protocolEra: 'modern' },
    supportsPushNotifications: true,
    pushNotifications,
  } as unknown as McpConnection;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, reject, resolve };
}

function setup(
  servers: Record<string, McpServerConfig>,
  connect: McpConnectionFactory,
  realtimeMediaEnabled = true,
  cloudConnectivity?: Partial<CloudConnectivity>,
) {
  const realtimeMediaCapability = realtimeMediaEnabled
    ? { transports: ['livekit-room'], media: ['audio'] as ['audio'] }
    : undefined;
  const config = createConfigHarness(servers);
  return {
    config,
    mcp: createMcp({
      logging,
      config: config.config,
      realtimeMediaCapability,
      dataDirectory: join(tmpdir(), 'klex-mcp-test'),
      connect,
      ...(cloudConnectivity
        ? { cloudConnectivity: cloudConnectivity as CloudConnectivity }
        : {}),
    }),
  };
}

async function namespaceNames(
  mcp: ReturnType<typeof createMcp>,
): Promise<string[]> {
  return mcp
    .getServerStatuses()
    .filter((server) => server.status === 'connected')
    .map(({ name }) => name);
}

async function waitForNamespace(
  mcp: ReturnType<typeof createMcp>,
  namespace: string,
): Promise<void> {
  await vi.waitFor(async () => {
    expect(await namespaceNames(mcp)).toContain(namespace);
  });
}

describe('MCP Events coexistence', () => {
  it('isolates synchronous and asynchronous Events listener failures', async () => {
    const { mcp } = setup(
      { chat: { url: 'https://example.com/mcp', events: [{ name: 'watch' }] } },
      async () =>
        ({
          ...connection('chat'),
          supportsEvents: true,
          events: {
            listEvents: async () => [{ name: 'watch', delivery: ['poll'] }],
            poll: async () => ({
              events: [
                {
                  eventId: 'e',
                  name: 'watch',
                  timestamp: '2026-01-01T00:00:00Z',
                  data: {},
                },
              ],
              cursor: 'c',
            }),
          },
        }) as unknown as McpConnection,
    );
    mcp.onPushNotification(() => {
      throw new Error('sync failure');
    });
    mcp.onPushNotification(async () => {
      throw new Error('async failure');
    });
    const received = vi.fn();
    mcp.onPushNotification(received);
    try {
      await mcp.start();
      await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
      expect(mcp.hasUnacknowledgedEvents()).toBe(false);
    } finally {
      await mcp.close();
    }
  });

  it('delivers both extensions and settles their progress independently', async () => {
    const ack = vi.fn(async () => undefined);
    const poll = vi.fn(async () => ({
      events: [
        {
          eventId: 'event-1',
          name: 'watch',
          timestamp: '2026-01-01T00:00:00Z',
          data: { text: 'watch' },
        },
      ],
      cursor: 'c1',
      nextPollMs: 60000,
    }));
    const { mcp } = setup(
      { chat: { url: 'https://example.com/mcp', events: [{ name: 'watch' }] } },
      async () =>
        ({
          ...pushNotificationConnection({
            listen: async () => ({
              closed: new Promise<void>(() => undefined),
            }),
            getEvents: async () => ({ events: [pushNotification] }),
            acknowledgeEvents: ack,
          }),
          supportsEvents: true,
          events: {
            listEvents: async () => [{ name: 'watch', delivery: ['poll'] }],
            poll,
          },
        }) as unknown as McpConnection,
    );
    const received: string[] = [];
    mcp.onPushNotification(({ event }) => {
      received.push(event.sourceId);
    });
    try {
      await mcp.start();
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received).toContain('chat:local');
      expect(received.some((source) => source.startsWith('events:'))).toBe(
        true,
      );
      expect(mcp.hasUnacknowledgedEvents()).toBe(true);
      await mcp.acknowledgeDeliveredEvents();
      expect(ack).toHaveBeenCalled();
      expect(mcp.hasUnacknowledgedEvents()).toBe(false);
    } finally {
      await mcp.close();
    }
  });
});

describe('MCP Realtime Media configuration', () => {
  it('disables capability registration and lifecycle operations', async () => {
    const options = deferred<ConnectMcpServerOptions>();
    const { mcp } = setup(
      { chat: { url: 'https://example.com/mcp' } },
      async (value) => {
        options.resolve(value);
        return connection('chat');
      },
      false,
    );

    await mcp.start();
    expect((await options.promise).realtimeMediaCapability).toBeUndefined();
    await expect(
      mcp.acceptRealtimeMediaSession('chat', 'call-1'),
    ).rejects.toThrow('Realtime Media is disabled in Klex configuration');
    await mcp.close();
  });
});

describe('MCP Push Notification subscriptions', () => {
  it('registers listeners and returns an idempotent unsubscribe function', async () => {
    const { mcp } = setup({}, async () => connection('unused'));
    const listener = vi.fn();

    const unsubscribe = mcp.onPushNotification(listener);
    unsubscribe();
    unsubscribe();

    await mcp.start();
    await mcp.close();
    expect(listener).not.toHaveBeenCalled();
  });
});

function liveNotification(
  event: PushNotification,
): PushNotificationNotification {
  return {
    method: 'io.stagewise/push-notifications/event',
    params: { event },
  } as PushNotificationNotification;
}

function numberedEvent(index: number): PushNotification {
  return { ...pushNotification, eventId: `event-${index}` };
}

/** Mimics a cursorless Cloud event store: oldest unACKed events first. */
function pendingQueueServer(events: PushNotification[]) {
  const pending = [...events];
  const closed = deferred<void>();
  const getEvents = vi.fn(async ({ limit }: { limit: number }) => ({
    events: pending.slice(0, limit),
    hasMore: pending.length > limit,
  }));
  const acknowledgeEvents = vi.fn(
    async ({ eventIds }: { eventIds: string[] }) => {
      for (const id of eventIds) {
        const index = pending.findIndex((event) => event.eventId === id);
        if (index >= 0) pending.splice(index, 1);
      }
    },
  );
  const server = pushNotificationConnection({
    listen: vi.fn(async () => ({ closed: closed.promise })),
    getEvents,
    acknowledgeEvents,
  });
  return { server, pending, getEvents, acknowledgeEvents };
}

describe('MCP Push Notification worker', () => {
  it.each(['modern', 'legacy', undefined] as const)(
    'recovers across eras and starts subscriptions/listen only for modern (era=%s)',
    async (protocolEra) => {
      const listen = vi.fn(async () => ({
        closed: new Promise<void>(() => undefined),
      }));
      const getEvents = vi.fn(async () => ({ events: [], hasMore: false }));
      const server = pushNotificationConnection({ listen, getEvents });
      server.metadata.protocolEra = protocolEra;
      if (protocolEra === 'legacy')
        server.metadata.protocolVersion = '2025-11-25';
      const { mcp } = setup(
        { chat: { url: 'https://chat.example/mcp' } },
        async () => server,
      );

      try {
        await mcp.start();
        await waitForNamespace(mcp, 'chat');
        await vi.waitFor(() => expect(getEvents).toHaveBeenCalledOnce());
        if (protocolEra === 'modern') {
          expect(listen).toHaveBeenCalledOnce();
        } else {
          expect(listen).not.toHaveBeenCalled();
        }
      } finally {
        await mcp.close();
      }
    },
  );

  it.each(['modern', 'legacy', undefined] as const)(
    'makes no push requests without the capability (era=%s)',
    async (protocolEra) => {
      const {
        server: supportedServer,
        getEvents,
        acknowledgeEvents,
      } = pendingQueueServer([]);
      const server = { ...supportedServer, supportsPushNotifications: false };
      server.metadata.protocolEra = protocolEra;
      let connectOptions: ConnectMcpServerOptions | undefined;
      const { mcp } = setup(
        { chat: { url: 'https://chat.example/mcp' } },
        async (options) => {
          connectOptions = options;
          return server;
        },
      );
      const listener = vi.fn();
      mcp.onPushNotification(listener);
      try {
        await mcp.start();
        await waitForNamespace(mcp, 'chat');
        await connectOptions?.onPushNotification(
          server,
          liveNotification(pushNotification),
        );
        await mcp.acknowledgeDeliveredEvents();
        expect(listener).not.toHaveBeenCalled();
        expect(server.pushNotifications.listen).not.toHaveBeenCalled();
        expect(getEvents).not.toHaveBeenCalled();
        expect(acknowledgeEvents).not.toHaveBeenCalled();
      } finally {
        await mcp.close();
      }
    },
  );

  it('recovers legacy pending events and queues unsolicited notifications without listen', async () => {
    let connectOptions: ConnectMcpServerOptions | undefined;
    const { server, pending, getEvents, acknowledgeEvents } =
      pendingQueueServer([pushNotification]);
    const initialRecovery = deferred<{
      events: PushNotification[];
      hasMore: boolean;
    }>();
    getEvents.mockReturnValueOnce(initialRecovery.promise);
    server.metadata.protocolEra = 'legacy';
    server.metadata.protocolVersion = '2025-11-25';
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async (options) => {
        connectOptions = options;
        return server;
      },
    );
    const listener = vi.fn();
    const unsubscribe = mcp.onPushNotification(listener);

    try {
      await mcp.start();
      await waitForNamespace(mcp, 'chat');
      await vi.waitFor(() => expect(getEvents).toHaveBeenCalledOnce());
      expect(connectOptions).toBeDefined();
      await connectOptions?.onPushNotification(
        server,
        liveNotification(numberedEvent(2)),
      );
      expect(listener).not.toHaveBeenCalled();
      initialRecovery.resolve({ events: [pushNotification], hasMore: false });
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
      expect(listener).toHaveBeenNthCalledWith(1, {
        namespace: 'chat',
        event: pushNotification,
      });
      expect(listener).toHaveBeenNthCalledWith(2, {
        namespace: 'chat',
        event: numberedEvent(2),
      });
      expect(acknowledgeEvents).not.toHaveBeenCalled();
      await mcp.acknowledgeDeliveredEvents();
      expect(pending).toHaveLength(0);
      expect(acknowledgeEvents).toHaveBeenCalledWith(
        { eventIds: [pushNotification.eventId, numberedEvent(2).eventId] },
        expect.anything(),
      );

      // A listener gap must re-drive pending recovery without a subscription.
      unsubscribe();
      pending.push(numberedEvent(3));
      await connectOptions?.onPushNotification(
        server,
        liveNotification(numberedEvent(3)),
      );
      // Let the queued unsolicited notification observe the listener gap.
      await new Promise((resolve) => setTimeout(resolve, 0));
      mcp.onPushNotification(listener);
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(3));
      await mcp.acknowledgeDeliveredEvents();
      expect(acknowledgeEvents).toHaveBeenCalledTimes(2);
      expect(pending).toHaveLength(0);
      expect(server.pushNotifications.listen).not.toHaveBeenCalled();
      expect(getEvents).toHaveBeenCalledTimes(2);
    } finally {
      await mcp.close();
    }
  });

  it('subscribes before draining and acknowledges only after the flush', async () => {
    const order: string[] = [];
    const closed = deferred<void>();
    const server = pushNotificationConnection({
      listen: vi.fn(async () => {
        order.push('listen');
        return { closed: closed.promise };
      }),
      getEvents: vi.fn(async () => {
        order.push('get');
        return { events: [pushNotification], hasMore: false };
      }),
      acknowledgeEvents: vi.fn(async () => {
        order.push('ack');
      }),
    });
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );
    mcp.onPushNotification(() => {
      order.push('publish');
    });

    await mcp.start();
    await vi.waitFor(() => expect(order).toContain('publish'));
    expect(order).toEqual(['listen', 'get', 'publish']);
    expect(mcp.hasUnacknowledgedEvents()).toBe(true);

    await mcp.acknowledgeDeliveredEvents();
    expect(order).toEqual(['listen', 'get', 'publish', 'ack']);
    expect(mcp.hasUnacknowledgedEvents()).toBe(false);
    await mcp.close();
  });

  it('retries acknowledgement without republishing the event', async () => {
    vi.useFakeTimers();
    const closed = deferred<void>();
    const acknowledgeEvents = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue(undefined);
    const server = pushNotificationConnection({
      listen: vi.fn(async () => ({ closed: closed.promise })),
      getEvents: vi.fn(async () => ({
        events: [pushNotification],
        hasMore: false,
      })),
      acknowledgeEvents,
    });
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );
    const listener = vi.fn();
    mcp.onPushNotification(listener);

    await mcp.start();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    const flush = mcp.acknowledgeDeliveredEvents();
    await vi.waitFor(() => expect(acknowledgeEvents).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(1_000);
    await flush;
    expect(acknowledgeEvents).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledOnce();
    await mcp.close();
  });

  it('deduplicates a live event received during pending recovery', async () => {
    const pendingPage = deferred<{
      events: PushNotification[];
      hasMore: boolean;
    }>();
    const closed = deferred<void>();
    let connectOptions: ConnectMcpServerOptions | undefined;
    const acknowledgeEvents = vi.fn(async () => undefined);
    const server = pushNotificationConnection({
      listen: vi.fn(async () => ({ closed: closed.promise })),
      getEvents: vi.fn(async () => pendingPage.promise),
      acknowledgeEvents,
    });
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async (options) => {
        connectOptions = options;
        return server;
      },
    );
    const listener = vi.fn();
    mcp.onPushNotification(listener);

    await mcp.start();
    await vi.waitFor(() => expect(connectOptions).toBeDefined());
    await connectOptions?.onPushNotification(
      server,
      liveNotification(pushNotification),
    );
    pendingPage.resolve({ events: [pushNotification], hasMore: false });

    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    // The live copy is still in flight, so it is neither republished nor ACKed.
    expect(acknowledgeEvents).not.toHaveBeenCalled();
    await mcp.acknowledgeDeliveredEvents();
    expect(acknowledgeEvents).toHaveBeenCalledOnce();
    expect(acknowledgeEvents).toHaveBeenCalledWith(
      { eventIds: ['event-1'] },
      expect.anything(),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    await mcp.close();
  });

  it('re-acknowledges an already acknowledged duplicate immediately', async () => {
    let connectOptions: ConnectMcpServerOptions | undefined;
    const { server, acknowledgeEvents } = pendingQueueServer([
      pushNotification,
    ]);
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async (options) => {
        connectOptions = options;
        return server;
      },
    );
    const listener = vi.fn();
    mcp.onPushNotification(listener);

    await mcp.start();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    await mcp.acknowledgeDeliveredEvents();
    expect(acknowledgeEvents).toHaveBeenCalledOnce();

    // A lost ACK makes the server redeliver the event.
    await connectOptions?.onPushNotification(
      server,
      liveNotification(pushNotification),
    );
    await vi.waitFor(() => expect(acknowledgeEvents).toHaveBeenCalledTimes(2));
    expect(listener).toHaveBeenCalledOnce();
    expect(mcp.hasUnacknowledgedEvents()).toBe(false);
    await mcp.close();
  });

  it('stops recovery at a page without progress and resumes after a flush', async () => {
    const events = Array.from({ length: 150 }, (_, index) =>
      numberedEvent(index),
    );
    const { server, pending, getEvents } = pendingQueueServer(events);
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );
    const listener = vi.fn();
    mcp.onPushNotification(listener);

    await mcp.start();
    // Page one delivers 100 events; page two repeats them and stops recovery.
    await vi.waitFor(() => expect(getEvents).toHaveBeenCalledTimes(2));
    expect(listener).toHaveBeenCalledTimes(100);

    await mcp.acknowledgeDeliveredEvents();
    expect(getEvents).toHaveBeenCalledTimes(3);
    expect(listener).toHaveBeenCalledTimes(150);
    expect(pending).toHaveLength(50);

    await mcp.acknowledgeDeliveredEvents();
    expect(pending).toHaveLength(0);
    expect(getEvents).toHaveBeenCalledTimes(3);
    await mcp.close();
  });

  it('leaves an event without listeners unacknowledged and redelivers it to the next listener', async () => {
    const { server, pending, getEvents, acknowledgeEvents } =
      pendingQueueServer([pushNotification]);
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );

    // No listener: the default session is being replaced.
    await mcp.start();
    await vi.waitFor(() => expect(getEvents).toHaveBeenCalledOnce());
    expect(mcp.hasUnacknowledgedEvents()).toBe(false);
    await mcp.acknowledgeDeliveredEvents();
    expect(acknowledgeEvents).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);

    // Registering the replacement listener alone re-drives recovery; no
    // live event or reconnect is needed.
    const listener = vi.fn();
    mcp.onPushNotification(listener);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({
          eventId: pushNotification.eventId,
        }),
      }),
    );
    expect(getEvents).toHaveBeenCalledTimes(2);

    await mcp.acknowledgeDeliveredEvents();
    expect(pending).toHaveLength(0);
    expect(mcp.hasUnacknowledgedEvents()).toBe(false);
    await mcp.close();
  });

  it.each(['modern', 'legacy', undefined] as const)(
    'retries listener-triggered recovery after a transient failure (era=%s)',
    async (protocolEra) => {
      const { server, pending, getEvents } = pendingQueueServer([
        pushNotification,
      ]);
      server.metadata.protocolEra = protocolEra;
      const { mcp } = setup(
        { chat: { url: 'https://chat.example/mcp' } },
        async () => server,
      );

      // Listener gap: the event stays pending with no delivered id to flush.
      await mcp.start();
      await vi.waitFor(() => expect(getEvents).toHaveBeenCalledOnce());
      // Legacy recovery starts immediately, without awaiting listen first.
      // Let its delivery attempt finish while there is still no listener.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(pending).toHaveLength(1);

      getEvents.mockRejectedValueOnce(new Error('transient'));
      const listener = vi.fn();
      mcp.onPushNotification(listener);
      await vi.waitFor(() => expect(getEvents).toHaveBeenCalledTimes(2));
      expect(listener).not.toHaveBeenCalled();

      // The retry runs after the first backoff step without another trigger.
      await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce(), {
        timeout: 3_000,
      });
      expect(getEvents).toHaveBeenCalledTimes(3);
      await mcp.acknowledgeDeliveredEvents();
      expect(pending).toHaveLength(0);
      await mcp.close();
    },
  );

  it.each(['legacy', undefined] as const)(
    'retries initial recovery without listen (era=%s)',
    async (protocolEra) => {
      const { server, pending, getEvents } = pendingQueueServer([
        pushNotification,
      ]);
      server.metadata.protocolEra = protocolEra;
      getEvents.mockRejectedValueOnce(new Error('transient'));
      const { mcp } = setup(
        { chat: { url: 'https://chat.example/mcp' } },
        async () => server,
      );
      const listener = vi.fn();
      mcp.onPushNotification(listener);
      try {
        await mcp.start();
        await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce(), {
          timeout: 3_000,
        });
        expect(getEvents).toHaveBeenCalledTimes(2);
        await mcp.acknowledgeDeliveredEvents();
        expect(pending).toHaveLength(0);
        expect(server.pushNotifications.listen).not.toHaveBeenCalled();
      } finally {
        await mcp.close();
      }
    },
  );

  it('redelivers to a listener that registers while initial recovery is running', async () => {
    const first = numberedEvent(1);
    const skipped = numberedEvent(2);
    const secondPage = deferred<{
      events: PushNotification[];
      hasMore: boolean;
    }>();
    const closed = deferred<void>();
    const getEvents = vi
      .fn()
      .mockResolvedValueOnce({ events: [first, skipped], hasMore: true })
      .mockReturnValueOnce(secondPage.promise)
      .mockResolvedValue({ events: [skipped], hasMore: false });
    const server = pushNotificationConnection({
      listen: vi.fn(async () => ({ closed: closed.promise })),
      getEvents,
      acknowledgeEvents: vi.fn(async () => undefined),
    });
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );
    // The outgoing session takes the first event, then goes away.
    const unsubscribe = mcp.onPushNotification(({ event }) => {
      if (event.eventId === skipped.eventId) {
        unsubscribe();
        throw new Error('inbox closed');
      }
    });

    await mcp.start();
    await vi.waitFor(() => expect(getEvents).toHaveBeenCalledTimes(2));
    // The replacement registers while the second page is still in flight.
    const replacement = vi.fn();
    mcp.onPushNotification(replacement);
    secondPage.resolve({ events: [], hasMore: false });

    await vi.waitFor(() => expect(replacement).toHaveBeenCalledOnce());
    expect(replacement).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ eventId: skipped.eventId }),
      }),
    );
    expect(getEvents).toHaveBeenCalledTimes(3);
    await mcp.close();
  });

  it('does not re-run recovery for a new listener when nothing is pending', async () => {
    const { server, getEvents } = pendingQueueServer([pushNotification]);
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );
    const listener = vi.fn();
    mcp.onPushNotification(listener);

    await mcp.start();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    await mcp.acknowledgeDeliveredEvents();
    const calls = getEvents.mock.calls.length;

    mcp.onPushNotification(vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getEvents).toHaveBeenCalledTimes(calls);
    await mcp.close();
  });

  it('leaves an event unacknowledged when its listener fails', async () => {
    const { server, pending, getEvents, acknowledgeEvents } =
      pendingQueueServer([pushNotification]);
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );
    const listener = vi.fn(() => {
      throw new Error('inbox closed');
    });
    mcp.onPushNotification(listener);

    await mcp.start();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(getEvents).toHaveBeenCalledOnce());
    expect(mcp.hasUnacknowledgedEvents()).toBe(false);
    await mcp.acknowledgeDeliveredEvents();
    expect(acknowledgeEvents).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    await mcp.close();
  });

  it('stops publishing the rest of a page once delivery is paused mid-page', async () => {
    const first = numberedEvent(1);
    const second = numberedEvent(2);
    const { server, pending } = pendingQueueServer([first, second]);
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => server,
    );
    // The drain begins while the first listener call is still running.
    const listener = vi.fn(() => mcp.pausePushDelivery());
    mcp.onPushNotification(listener);

    await mcp.start();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    await mcp.acknowledgeDeliveredEvents();

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ eventId: first.eventId }),
      }),
    );
    expect(listener).toHaveBeenCalledOnce();
    // Only the handled event is ACKed; the second stays for the next process.
    expect(pending.map((event) => event.eventId)).toEqual([second.eventId]);
    await mcp.close();
  });

  it('neither publishes nor acknowledges while delivery is paused', async () => {
    let connectOptions: ConnectMcpServerOptions | undefined;
    const { server, getEvents, acknowledgeEvents } = pendingQueueServer([
      pushNotification,
    ]);
    const { mcp } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async (options) => {
        connectOptions = options;
        return server;
      },
    );
    const listener = vi.fn();
    mcp.onPushNotification(listener);
    mcp.pausePushDelivery();

    await mcp.start();
    await vi.waitFor(() => expect(connectOptions).toBeDefined());
    await connectOptions?.onPushNotification(
      server,
      liveNotification(numberedEvent(2)),
    );
    await mcp.acknowledgeDeliveredEvents();

    expect(getEvents).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(acknowledgeEvents).not.toHaveBeenCalled();
    await mcp.close();
  });

  it.each([true, false])(
    'serializes replacement recovery behind an outgoing listener, handled=%s',
    async (handled) => {
      const first = pendingQueueServer([numberedEvent(1), numberedEvent(2)]);
      const second = pendingQueueServer([numberedEvent(1), numberedEvent(2)]);
      const servers = [first.server, second.server];
      const { mcp, config } = setup(
        { chat: { url: 'https://chat.example/mcp' } },
        async () => servers.shift() ?? second.server,
      );
      const release = deferred<void>();
      let calls = 0;
      const listener = vi.fn(
        async (_notification: { event: PushNotification }) => {
          if (calls++ === 0) {
            await release.promise;
            if (!handled) throw new Error('Outgoing inbox closed');
          }
        },
      );
      mcp.onPushNotification(listener);
      try {
        await mcp.start();
        await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
        await config.publish({ chat: { url: 'https://chat.example/v2/mcp' } });
        await vi.waitFor(() => expect(second.getEvents).toHaveBeenCalled());
        // The old reservation is not proof that either event was handled.
        await mcp.acknowledgeDeliveredEvents();
        expect(second.acknowledgeEvents).not.toHaveBeenCalled();
        expect(second.pending).toHaveLength(2);
        expect(listener).toHaveBeenCalledOnce();
        release.resolve();
        await vi.waitFor(() =>
          expect(listener).toHaveBeenCalledTimes(handled ? 2 : 3),
        );
        await mcp.acknowledgeDeliveredEvents();
        expect(second.pending).toEqual([]);
        expect(first.acknowledgeEvents).not.toHaveBeenCalled();
        expect(
          listener.mock.calls.map(
            ([notification]) => notification.event.eventId,
          ),
        ).toEqual(
          handled ? ['event-1', 'event-2'] : ['event-1', 'event-1', 'event-2'],
        );
      } finally {
        release.resolve();
        await mcp.close();
      }
    },
  );

  it('keeps in-flight events across a reconnect and acknowledges them later', async () => {
    const first = pendingQueueServer([pushNotification]);
    const second = pendingQueueServer([pushNotification]);
    const servers = [first.server, second.server];
    const { mcp, config } = setup(
      { chat: { url: 'https://chat.example/mcp' } },
      async () => servers.shift() ?? second.server,
    );
    const listener = vi.fn();
    mcp.onPushNotification(listener);

    await mcp.start();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());

    await config.publish({ chat: { url: 'https://chat.example/v2/mcp' } });
    await vi.waitFor(() => expect(second.getEvents).toHaveBeenCalled());
    // The redelivered copy is still in flight: not republished, not ACKed.
    expect(listener).toHaveBeenCalledOnce();
    expect(second.acknowledgeEvents).not.toHaveBeenCalled();
    expect(mcp.hasUnacknowledgedEvents()).toBe(true);

    await mcp.acknowledgeDeliveredEvents();
    expect(first.acknowledgeEvents).not.toHaveBeenCalled();
    expect(second.acknowledgeEvents).toHaveBeenCalledOnce();
    expect(second.pending).toHaveLength(0);
    await mcp.close();
  });
});

describe('MCP tool discovery', () => {
  async function discoveryHarness() {
    const { mcp } = setup(
      {
        'git.hub': { url: 'https://github.example/mcp' },
        other: { url: 'https://other.example/mcp' },
      },
      async ({ namespace }) => ({
        ...connection(namespace),
        invoke: vi.fn(async () => ({
          content: [{ type: 'text' as const, text: 'ok' }],
        })),
        tools: Array.from({ length: 23 }, (_, index) => ({
          name: `deploy-${index}`,
          title: 'Release preview',
          description: 'Deploy an application',
          inputSchema: {
            type: 'object',
            $schema: 'http://json-schema.org/draft-07/schema#',
            properties: { project: { type: 'string', format: 'uri' } },
            required: ['project'],
          },
          outputSchema: {
            type: 'object',
            properties: { url: { type: 'string' } },
          },
        })),
      }),
    );
    await mcp.start();
    await waitForNamespace(mcp, 'git.hub');
    await waitForNamespace(mcp, 'other');
    return mcp;
  }

  it('returns compact stable pages in original server order', async () => {
    const mcp = await discoveryHarness();
    try {
      const first = await mcp.listTools('git.hub', 'RELEASE', 0, toolContext);
      expect(first.items).toHaveLength(10);
      expect(first.total).toBe(23);
      expect(first.items[0]).toEqual([
        'deploy-0',
        'Deploy an application',
        { project: { type: 'string', required: true } },
        true,
      ]);
      const second = await mcp.listTools(
        'git.hub',
        'release',
        first.nextCursor!,
        toolContext,
      );
      const third = await mcp.listTools(
        'git.hub',
        'release',
        second.nextCursor!,
        toolContext,
      );
      expect(
        [...first.items, ...second.items, ...third.items].map(([name]) => name),
      ).toEqual(Array.from({ length: 23 }, (_, i) => `deploy-${i}`));
      expect(third.nextCursor).toBeNull();
      expect(
        (await mcp.listTools('git.hub', 'release missing', 0, toolContext))
          .items,
      ).toEqual([]);
      expect(
        (await mcp.listTools('git.hub', '   ', 0, toolContext)).items,
      ).toHaveLength(10);
      await expect(
        mcp.listTools('other', 'release', first.nextCursor!, toolContext),
      ).rejects.toMatchObject({ code: 'invalid-cursor' });
      mcp.releaseToolSession(toolContext.sessionId!);
      await expect(
        mcp.listTools('git.hub', 'release', first.nextCursor!, toolContext),
      ).rejects.toMatchObject({ code: 'invalid-cursor' });
    } finally {
      await mcp.close();
    }
  });

  it('returns compact details, preserves exact identities and validates formats before dispatch', async () => {
    const mcp = await discoveryHarness();
    try {
      const reference = { namespace: 'other', name: 'deploy-0' };
      const details = await mcp.getToolInfo(reference, toolContext);
      expect(details).toMatchObject({
        mcpServer: 'other',
        tool: {
          name: 'deploy-0',
          outputSchema: { type: 'object' },
          inputSchema: { required: ['project'] },
        },
      });
      await expect(
        mcp.invoke(reference, {}, toolContext),
      ).rejects.toMatchObject({ code: 'invalid-params' });
      expect(mcp.getToolCallHistory()).toHaveLength(0);
      expect(JSON.stringify(details)).not.toContain('json-schema.org');
      expect(JSON.stringify(details)).not.toContain('Release preview');
      await mcp.invoke(
        reference,
        { project: 'https://example.com/project' },
        toolContext,
      );
      expect(mcp.getToolCallHistory()).toHaveLength(1);
      await expect(
        mcp.listTools('missing', '', 0, toolContext),
      ).rejects.toMatchObject({ code: 'unknown-server' });
      await expect(
        mcp.getToolInfo({ ...reference, name: 'missing' }, toolContext),
      ).rejects.toMatchObject({ code: 'tool-not-found' });
    } finally {
      await mcp.close();
    }
  });
});

describe('MCP gateway lifecycle acceptance', () => {
  it('separates unknown, connecting, authorization and ambiguous catalogs', async () => {
    const pending = deferred<McpConnection>();
    const { mcp } = setup(
      {
        pending: { url: 'https://pending.test' },
        auth: { url: 'https://auth.test' },
        duplicate: { url: 'https://duplicate.test' },
        healthy: { url: 'https://healthy.test' },
      },
      async ({ namespace }) => {
        if (namespace === 'pending') return pending.promise;
        if (namespace === 'auth')
          throw new McpAuthorizationRequiredError(
            new Error('authorization required'),
          );
        const base = connection(namespace);
        return namespace === 'duplicate'
          ? { ...base, tools: [...base.tools, ...base.tools] }
          : base;
      },
    );
    await mcp.start();
    try {
      await waitForNamespace(mcp, 'healthy');
      await vi.waitFor(() =>
        expect(
          mcp.getServerStatuses().find((s) => s.name === 'auth')?.status,
        ).toBe('authorization_required'),
      );
      for (const [server, code] of [
        ['missing', 'unknown-server'],
        ['pending', 'server-unavailable'],
        ['auth', 'authorization-required'],
        ['duplicate', 'server-unavailable'],
      ] as const)
        await expect(
          mcp.listTools(server, '', 0, toolContext),
        ).rejects.toMatchObject({ code });
      expect(
        (await mcp.listTools('healthy', '', 0, toolContext)).items,
      ).toHaveLength(1);
    } finally {
      pending.resolve(connection('pending'));
      await mcp.close();
    }
  });

  it('replaces schema generations, invalidates cursors, isolates identical tool names and preserves full hostile metadata', async () => {
    const options = new Map<string, ConnectMcpServerOptions>();
    const live = new Map<string, McpConnection>();
    const { mcp } = setup(
      { a: { url: 'https://a.test' }, b: { url: 'https://b.test' } },
      async (next) => {
        options.set(next.namespace, next);
        const remote = {
          ...connection(next.namespace),
          tools: Array.from({ length: 11 }, (_, i) => ({
            name: i === 0 ? '__proto__' : `tool${i}`,
            description: '</tool>"\\n```\u202e',
            inputSchema: {
              type: 'object' as const,
              properties: { value: { type: 'string' as const } },
              required: ['value'],
            },
          })),
          invoke: vi.fn(async () => ({
            content: [{ type: 'text' as const, text: 'ok' }],
            isError: true,
          })),
        };
        live.set(next.namespace, remote);
        return remote;
      },
    );
    await mcp.start();
    await waitForNamespace(mcp, 'a');
    await waitForNamespace(mcp, 'b');
    try {
      const page = await mcp.listTools('a', '', 0, toolContext);
      const info = await mcp.getToolInfo(
        { namespace: 'a', name: '__proto__' },
        toolContext,
      );
      expect(JSON.parse(JSON.stringify(info)).tool).toEqual(
        live.get('a')!.tools[0],
      );
      await mcp.invoke(
        { namespace: 'a', name: '__proto__' },
        { value: 'x' },
        toolContext,
      );
      expect(live.get('b')!.invoke).not.toHaveBeenCalled();
      const remote = live.get('a')!;
      Object.defineProperty(remote, 'tools', {
        value: [
          {
            name: '__proto__',
            inputSchema: {
              type: 'object',
              properties: { value: { type: 'number' } },
              required: ['value'],
            },
          },
        ],
      });
      options.get('a')!.onToolsChanged(remote);
      await expect(
        mcp.listTools('a', '', page.nextCursor!, toolContext),
      ).rejects.toMatchObject({ code: 'invalid-cursor' });
      await expect(
        mcp.invoke(
          { namespace: 'a', name: '__proto__' },
          { value: 'x' },
          toolContext,
        ),
      ).rejects.toMatchObject({ code: 'invalid-params' });
      await mcp.invoke(
        { namespace: 'a', name: '__proto__' },
        { value: 1 },
        toolContext,
      );
      await expect(
        mcp.invoke({ namespace: 'a', name: 'tool1' }, {}, toolContext),
      ).rejects.toMatchObject({ code: 'tool-not-found' });
      expect(remote.invoke).toHaveBeenCalledTimes(2);
    } finally {
      await mcp.close();
    }
  });

  it('does not dispatch pre-aborted calls or replay cancelled and failed remote calls', async () => {
    const remote = {
      ...connection('s'),
      invoke: vi.fn(async (_tool, _input, signal: AbortSignal) => {
        await new Promise<void>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('secret')), {
            once: true,
          }),
        );
        return { content: [] };
      }),
    };
    const { mcp } = setup({ s: { url: 'https://s.test' } }, async () => remote);
    await mcp.start();
    await waitForNamespace(mcp, 's');
    try {
      await expect(
        mcp.invoke(
          { namespace: 's', name: 'echo' },
          {},
          { ...toolContext, signal: AbortSignal.abort() },
        ),
      ).rejects.toThrow();
      expect(remote.invoke).not.toHaveBeenCalled();
      const controller = new AbortController();
      const call = mcp.invoke(
        { namespace: 's', name: 'echo' },
        {},
        { ...toolContext, signal: controller.signal },
      );
      controller.abort();
      await expect(call).rejects.toMatchObject({ code: 'cancelled' });
      expect(remote.invoke).toHaveBeenCalledTimes(1);
      remote.invoke.mockRejectedValueOnce(new Error('secret transport'));
      await expect(
        mcp.invoke({ namespace: 's', name: 'echo' }, {}, toolContext),
      ).rejects.toMatchObject({ code: 'transport-failure' });
      expect(remote.invoke).toHaveBeenCalledTimes(2);
    } finally {
      await mcp.close();
    }
  });
});

describe('MCP gateway output budgets', () => {
  it('rejects oversized info without truncation and rejects oversized remote results without replay', async () => {
    const remote: McpConnection = {
      ...connection('s'),
      tools: [
        {
          name: 'large',
          description: 'x'.repeat(256 * 1024),
          inputSchema: { type: 'object' },
        },
      ],
      invoke: vi.fn(async () => ({
        content: [{ type: 'text' as const, text: 'x'.repeat(256 * 1024) }],
      })),
    };
    const { mcp } = setup(
      { s: { url: 'https://s.example/mcp' } },
      async () => remote,
    );
    await mcp.start();
    await waitForNamespace(mcp, 's');
    try {
      const reference = { namespace: 's', name: 'large' };
      await expect(
        mcp.getToolInfo(reference, toolContext),
      ).rejects.toMatchObject({
        code: 'tool-info-too-large',
        details: { allowedBytes: 256 * 1024 },
      });
      await expect(
        mcp.invoke(reference, {}, toolContext),
      ).rejects.toMatchObject({ code: 'result-too-large' });
      expect(remote.invoke).toHaveBeenCalledTimes(1);
      expect(mcp.getToolCallHistory()[0]?.isError).toBe(true);
    } finally {
      await mcp.close();
    }
  });
});

describe('MCP server statuses', () => {
  it('forwards only current connection metadata and replaces it after reconnect', async () => {
    vi.useFakeTimers();
    let activeOptions: ConnectMcpServerOptions | undefined;
    let activeConnection: McpConnection | undefined;
    let attempt = 0;
    const metadata = (version: string): McpServerMetadata => ({
      serverInfo: {
        name: 'advertised-name',
        title: 'Example',
        version,
        description: 'Server description',
        icons: [{ src: 'https://example.com/icon.svg' }],
      },
      capabilities: {
        resources: { subscribe: true },
        extensions: {
          'example.com/custom': { nested: ['a', { enabled: true }] },
        },
      },
      instructions: 'Usage instructions',
      protocolVersion: '2026-07-28',
      protocolEra: 'modern',
      supportedVersions: ['2026-07-28'],
    });
    const { mcp } = setup(
      { remote: { url: 'https://example.com/mcp' } },
      async (options) => {
        activeOptions = options;
        activeConnection = {
          ...connection(options.namespace),
          metadata: metadata(String(++attempt)),
        };
        return activeConnection;
      },
    );
    const assertNoMetadata = () => {
      for (const key of Object.keys(metadata('1'))) {
        expect(serverRow(mcp, 'remote')).not.toHaveProperty(key);
      }
    };
    try {
      assertNoMetadata();
      await mcp.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(serverRow(mcp, 'remote')).toMatchObject({
        name: 'remote',
        ...metadata('1'),
      });
      if (!activeOptions || !activeConnection)
        throw new Error('Expected an active connection');
      activeOptions.onDisconnect(activeConnection);
      assertNoMetadata();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(serverRow(mcp, 'remote')).toMatchObject({
        name: 'remote',
        ...metadata('2'),
      });
    } finally {
      await mcp.close();
    }
  });

  it('stops reconnecting after repeated post-connect 401s and requires authorization', async () => {
    vi.useFakeTimers();
    let activeOptions: ConnectMcpServerOptions | undefined;
    let activeConnection: McpConnection | undefined;
    let attempts = 0;
    const { mcp } = setup(
      { remote: { url: 'https://example.com/mcp' } },
      async (options) => {
        attempts += 1;
        activeOptions = options;
        activeConnection = connection(options.namespace);
        return activeConnection;
      },
    );
    const disconnectUnauthorized = () => {
      if (!activeOptions || !activeConnection)
        throw new Error('Expected an active connection');
      activeOptions.onDisconnect(activeConnection, 'unauthorized');
    };
    try {
      await mcp.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      // Backoff grows across successful connects: 1s, 2s, 4s.
      for (const delay of [1_000, 2_000, 4_000]) {
        disconnectUnauthorized();
        await vi.advanceTimersByTimeAsync(delay - 1);
        const before = attempts;
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(before + 1);
      }
      disconnectUnauthorized();
      expect(serverRow(mcp, 'remote')).toMatchObject({
        status: 'authorization_required',
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toBe(4);
    } finally {
      await mcp.close();
    }
  });

  it('resets the post-connect 401 budget when authorization is requested', async () => {
    let activeOptions: ConnectMcpServerOptions | undefined;
    let activeConnection: McpConnection | undefined;
    let attempts = 0;
    const { mcp } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async (options) => {
        attempts += 1;
        activeOptions = options;
        activeConnection = connection(options.namespace);
        return activeConnection;
      },
    );
    const disconnectUnauthorized = () => {
      if (!activeOptions || !activeConnection)
        throw new Error('Expected an active connection');
      activeOptions.onDisconnect(activeConnection, 'unauthorized');
    };
    try {
      await mcp.start();
      await waitForNamespace(mcp, 'protected');
      vi.useFakeTimers();
      for (const delay of [1_000, 2_000]) {
        disconnectUnauthorized();
        await vi.advanceTimersByTimeAsync(delay);
      }
      // The third 401 uses the last reconnect of the budget; re-authorize
      // during its backoff.
      disconnectUnauthorized();
      const before = attempts;
      // Resolves only after the wait for a pending login times out.
      const request = mcp.requestAuthorization('protected');
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(before + 1);
      // A fresh budget: the next 401 retries after 1s instead of parking.
      disconnectUnauthorized();
      expect(serverRow(mcp, 'protected')?.status).not.toBe(
        'authorization_required',
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(attempts).toBe(before + 2);
      await vi.advanceTimersByTimeAsync(60_000);
      await request;
    } finally {
      await mcp.close();
    }
  });

  it('preserves the persisted URL template instead of exposing the resolved runtime URL', async () => {
    const { mcp, config } = setup(
      { remote: { url: 'https://mcp.example.com/secret-path' } },
      async ({ namespace }) => connection(namespace),
    );
    config.config.get = () =>
      ({
        mcpServers: {
          remote: { url: 'https://mcp.example.com/${env:MCP_PATH}' },
        },
      }) as unknown as KlexConfig;

    try {
      expect(serverRow(mcp, 'remote')).toMatchObject({
        transport: 'http',
        url: 'https://mcp.example.com/${env:MCP_PATH}',
      });
    } finally {
      await mcp.close();
    }
  });

  it('omits the resolved runtime URL when persisted config is unavailable', async () => {
    const { mcp, config } = setup(
      { remote: { url: 'https://mcp.example.com/secret-path' } },
      async ({ namespace }) => connection(namespace),
    );

    config.config.get = undefined as unknown as Config['get'];
    try {
      const assertStatus = () => {
        expect(serverRow(mcp, 'remote')).toMatchObject({ transport: 'http' });
        expect(serverRow(mcp, 'remote')).not.toHaveProperty('url');
      };

      assertStatus();
      await mcp.start();
      await waitForNamespace(mcp, 'remote');
      assertStatus();
    } finally {
      await mcp.close();
    }
  });

  it('includes the persisted URL for HTTP servers and omits it for stdio servers', async () => {
    const { mcp, config } = setup(
      {
        remote: { url: 'https://remote.example/mcp' },
        local: { command: 'node', args: ['server.js'] },
      },
      async ({ namespace }) => connection(namespace),
    );
    config.config.get = () =>
      ({
        mcpServers: {
          remote: { url: 'https://remote.example/mcp' },
          local: { command: 'node', args: ['server.js'] },
        },
      }) as unknown as KlexConfig;

    try {
      const assertStatuses = () => {
        expect(serverRow(mcp, 'remote')).toMatchObject({
          transport: 'http',
          url: 'https://remote.example/mcp',
        });
        expect(serverRow(mcp, 'local')).toMatchObject({ transport: 'stdio' });
        expect(serverRow(mcp, 'local')).not.toHaveProperty('url');
      };

      assertStatuses();
      await mcp.start();
      await waitForNamespace(mcp, 'remote');
      await waitForNamespace(mcp, 'local');
      assertStatuses();
    } finally {
      await mcp.close();
    }
  });
});

describe('MCP namespace isolation', () => {
  it('starts immediately and publishes a healthy namespace independently', async () => {
    const pending = deferred<McpConnection>();
    const { mcp } = setup(
      {
        hanging: { url: 'https://hanging.example/mcp' },
        healthy: { url: 'https://healthy.example/mcp' },
      },
      async ({ namespace }) =>
        namespace === 'hanging' ? pending.promise : connection(namespace),
    );

    await mcp.start();
    await waitForNamespace(mcp, 'healthy');
    expect(await namespaceNames(mcp)).toEqual(['healthy']);
    expect(mcp.getServerStatuses()).toEqual([
      expect.objectContaining({ name: 'hanging', status: 'connecting' }),
      expect.objectContaining({ name: 'healthy', status: 'connected' }),
    ]);
    await mcp.close();
  });

  it('retries a failed namespace while another namespace remains pending', async () => {
    vi.useFakeTimers();
    const pending = deferred<McpConnection>();
    const attempts = new Map<string, number>();
    const connect = vi.fn(async ({ namespace }: ConnectMcpServerOptions) => {
      attempts.set(namespace, (attempts.get(namespace) ?? 0) + 1);
      if (namespace === 'hanging') return pending.promise;
      throw new Error('offline');
    });
    const { mcp } = setup(
      {
        failing: { url: 'https://failing.example/mcp' },
        hanging: { url: 'https://hanging.example/mcp' },
      },
      connect,
    );

    await mcp.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts.get('failing')).toBe(1);
    expect(mcp.getServerStatuses()).toContainEqual(
      expect.objectContaining({ name: 'failing', status: 'error' }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts.get('failing')).toBe(2);
    expect(attempts.get('hanging')).toBe(1);
    await mcp.close();
  });

  it('reports the last connection failure and the next retry time', async () => {
    vi.useFakeTimers();
    const { mcp } = setup(
      { failing: { url: 'https://failing.example/mcp' } },
      async () => {
        throw new Error('offline');
      },
    );

    await mcp.start();
    await vi.advanceTimersByTimeAsync(0);
    const failing = mcp
      .getServerStatuses()
      .find((server) => server.name === 'failing');
    expect(failing?.status).toBe('error');
    expect(failing?.lastError).toMatchObject({
      name: 'Error',
      message: 'offline',
    });
    expect(failing?.lastError?.at).toEqual(expect.any(String));
    expect(failing?.nextRetryAt).toEqual(expect.any(String));
    await mcp.close();
  });

  it('clears the last connection failure once a namespace connects', async () => {
    vi.useFakeTimers();
    let firstAttempt = true;
    const { mcp } = setup(
      { flaky: { url: 'https://flaky.example/mcp' } },
      async ({ namespace }: ConnectMcpServerOptions) => {
        if (firstAttempt) {
          firstAttempt = false;
          throw new Error('offline');
        }
        return connection(namespace);
      },
    );

    await mcp.start();
    await vi.advanceTimersByTimeAsync(0);
    // The first retry fires after RETRY_INITIAL_MS and succeeds.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await namespaceNames(mcp)).toContain('flaky');
    const flaky = mcp
      .getServerStatuses()
      .find((server) => server.name === 'flaky');
    expect(flaky?.status).toBe('connected');
    expect(flaky?.lastError).toBeNull();
    expect(flaky?.nextRetryAt).toBeNull();
    await mcp.close();
  });

  it('does not retry a namespace that requires authorization', async () => {
    vi.useFakeTimers();
    const connect = vi.fn(async () => {
      throw new McpAuthorizationRequiredError(new Error('unauthorized'));
    });
    const { mcp } = setup(
      { protected: { url: 'https://protected.example/mcp' } },
      connect,
    );

    await mcp.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledOnce();
    expect(mcp.getServerStatuses()).toContainEqual(
      expect.objectContaining({
        name: 'protected',
        status: 'authorization_required',
      }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledOnce();
    await mcp.close();
  });

  it('clears stale diagnostics when a retry requires authorization', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const { mcp } = setup(
      { protected: { url: 'https://protected.example/mcp' } },
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('offline');
        throw new McpAuthorizationRequiredError(new Error('unauthorized'));
      },
    );

    await mcp.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(serverRow(mcp, 'protected')).toMatchObject({
      status: 'error',
      lastError: { message: 'offline' },
      nextRetryAt: expect.any(String),
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(serverRow(mcp, 'protected')).toMatchObject({
      status: 'authorization_required',
      lastError: null,
      nextRetryAt: null,
    });
    await mcp.close();
  });

  it('connects an added namespace while an earlier attempt remains pending', async () => {
    const pending = deferred<McpConnection>();
    const connect = vi.fn(async ({ namespace }: ConnectMcpServerOptions) =>
      namespace === 'hanging' ? pending.promise : connection(namespace),
    );
    const { config, mcp } = setup(
      { hanging: { url: 'https://hanging.example/mcp' } },
      connect,
    );

    await mcp.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    await config.publish({
      added: { url: 'https://added.example/mcp' },
      hanging: { url: 'https://hanging.example/mcp' },
    });
    await waitForNamespace(mcp, 'added');
    expect(connect).toHaveBeenCalledTimes(2);
    await mcp.close();
  });

  it('replaces a pending namespace and closes the old connection', async () => {
    const oldPending = deferred<McpConnection>();
    const oldConnection = connection('server');
    const replacement = connection('server');
    const connect = vi.fn(async ({ config }: ConnectMcpServerOptions) =>
      'url' in config && config.url === 'https://old.example/mcp'
        ? oldPending.promise
        : replacement,
    );
    const { config, mcp } = setup(
      { server: { url: 'https://old.example/mcp' } },
      connect,
    );

    await mcp.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    await config.publish({ server: { url: 'https://new.example/mcp' } });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    await waitForNamespace(mcp, 'server');

    oldPending.resolve(oldConnection);
    await vi.waitFor(() => expect(oldConnection.close).toHaveBeenCalledOnce());
    expect(replacement.close).not.toHaveBeenCalled();
    await mcp.close();
  });

  it('removes a pending namespace and closes its late result', async () => {
    const pending = deferred<McpConnection>();
    const late = connection('removed');
    const { config, mcp } = setup(
      { removed: { url: 'https://removed.example/mcp' } },
      async () => pending.promise,
    );

    await mcp.start();
    await config.publish({});
    pending.resolve(late);
    await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
    expect(await namespaceNames(mcp)).toEqual([]);
    expect(mcp.getServerStatuses()).toEqual([]);
    await mcp.close();
  });

  it('reconnects the same namespace after removal and re-addition', async () => {
    const oldPending = deferred<McpConnection>();
    const late = connection('server');
    const replacement = connection('server');
    const connect = vi.fn(async ({ config }: ConnectMcpServerOptions) =>
      'url' in config && config.url === 'https://old.example/mcp'
        ? oldPending.promise
        : replacement,
    );
    const { config, mcp } = setup(
      { server: { url: 'https://old.example/mcp' } },
      connect,
    );

    await mcp.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    await config.publish({});
    await config.publish({ server: { url: 'https://new.example/mcp' } });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    await waitForNamespace(mcp, 'server');
    oldPending.resolve(late);
    await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
    await mcp.close();
  });

  it('preserves unchanged connections and retry timers across config updates', async () => {
    vi.useFakeTimers();
    const attempts = new Map<string, number>();
    const connect = vi.fn(async ({ namespace }: ConnectMcpServerOptions) => {
      attempts.set(namespace, (attempts.get(namespace) ?? 0) + 1);
      if (namespace === 'failing') throw new Error('offline');
      return connection(namespace);
    });
    const { config, mcp } = setup(
      {
        failing: { url: 'https://failing.example/mcp' },
        healthy: { url: 'https://healthy.example/mcp' },
      },
      connect,
    );

    await mcp.start();
    await vi.advanceTimersByTimeAsync(0);
    await config.publish({
      added: { url: 'https://added.example/mcp' },
      failing: { url: 'https://failing.example/mcp' },
      healthy: { url: 'https://healthy.example/mcp' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts.get('healthy')).toBe(1);
    expect(attempts.get('added')).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts.get('failing')).toBe(2);
    expect(attempts.get('healthy')).toBe(1);
    await mcp.close();
  });

  it('exposes realtime lifecycle operations and notifications by namespace', async () => {
    let options: ConnectMcpServerOptions | undefined;
    const accept = vi.fn(async () => ({
      transport: {
        profile: 'livekit-room' as const,
        url: 'wss://livekit.example.com',
        token: 'secret',
      },
    }));
    const reject = vi.fn(async () => undefined);
    const end = vi.fn(async () => undefined);
    const realtimeConnection = {
      ...connection('voice'),
      supportsRealtimeMedia: true,
      realtimeMedia: {
        listen: vi.fn(async () => ({ closed: new Promise(() => undefined) })),
        accept,
        reject,
        end,
        serverCapability: () => ({
          transports: ['livekit-room'],
          media: ['audio', 'video'],
        }),
      },
    } as unknown as McpConnection;
    const connect = vi.fn(async (input: ConnectMcpServerOptions) => {
      options = input;
      return realtimeConnection;
    });
    const { mcp } = setup(
      { voice: { url: 'https://voice.example/mcp' } },
      connect,
    );
    const listener = vi.fn();
    mcp.onRealtimeMediaNotification(listener);

    await mcp.start();
    await waitForNamespace(mcp, 'voice');
    await options?.onRealtimeMediaNotification(realtimeConnection, {
      jsonrpc: '2.0',
      method: 'io.stagewise/realtime-media/session-offered',
      params: {
        sessionId: 'session-1',
        expiresAt: '2026-08-01T18:00:00.000Z',
      },
    });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    await expect(
      mcp.acceptRealtimeMediaSession('voice', 'session-1'),
    ).resolves.toMatchObject({ transport: { profile: 'livekit-room' } });
    await mcp.rejectRealtimeMediaSession('voice', 'session-2');
    await mcp.endRealtimeMediaSession('voice', 'session-1');
    // Klex is configured audio-only here, so the server's video offer is moot.
    expect(mcp.realtimeMediaVideoNegotiated('voice')).toBe(false);
    expect(accept).toHaveBeenCalledWith('session-1');
    expect(reject).toHaveBeenCalledWith('session-2');
    expect(end).toHaveBeenCalledWith('session-1');
    await mcp.close();
  });

  it('publishes realtime availability transitions without duplicates', async () => {
    let options: ConnectMcpServerOptions | undefined;
    const connectionWithRealtime = {
      ...connection('voice'),
      supportsRealtimeMedia: true,
      realtimeMedia: {
        listen: vi.fn(async () => ({ closed: new Promise(() => undefined) })),
      },
    } as unknown as McpConnection;
    const { mcp } = setup(
      { voice: { url: 'https://voice.example/mcp' } },
      async (input) => {
        options = input;
        return connectionWithRealtime;
      },
    );
    const listener = vi.fn();
    mcp.onRealtimeMediaAvailability(listener);

    await mcp.start();
    await vi.waitFor(() =>
      expect(listener).toHaveBeenCalledWith({
        namespace: 'voice',
        available: true,
      }),
    );
    options?.onDisconnect(connectionWithRealtime);
    options?.onDisconnect(connectionWithRealtime);
    await vi.waitFor(() =>
      expect(listener).toHaveBeenLastCalledWith({
        namespace: 'voice',
        available: false,
      }),
    );
    expect(listener.mock.calls).toEqual([
      [{ namespace: 'voice', available: true }],
      [{ namespace: 'voice', available: false }],
    ]);
    await mcp.close();
  });

  it('publishes unavailability when the realtime subscription fails', async () => {
    const subscriptionClosed = deferred<void>();
    const connectionWithRealtime = {
      ...connection('voice'),
      supportsRealtimeMedia: true,
      realtimeMedia: {
        listen: vi.fn(async () => ({ closed: subscriptionClosed.promise })),
      },
    } as unknown as McpConnection;
    const { mcp } = setup(
      { voice: { url: 'https://voice.example/mcp' } },
      async () => connectionWithRealtime,
    );
    const listener = vi.fn();
    mcp.onRealtimeMediaAvailability(listener);

    await mcp.start();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    subscriptionClosed.resolve();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
    expect(listener).toHaveBeenLastCalledWith({
      namespace: 'voice',
      available: false,
    });
    expect(connectionWithRealtime.close).toHaveBeenCalledOnce();
    expect(serverRow(mcp, 'voice')).toMatchObject({
      status: 'error',
      lastError: {
        name: 'Error',
        message: 'Realtime Media subscription closed',
        at: expect.any(String),
      },
      nextRetryAt: expect.any(String),
    });
    await mcp.close();
  });

  it('ignores stale realtime disconnect callbacks after replacement', async () => {
    const connections: McpConnection[] = [];
    const options: ConnectMcpServerOptions[] = [];
    const { config, mcp } = setup(
      { voice: { url: 'https://one.example/mcp' } },
      async (input) => {
        options.push(input);
        const created = {
          ...connection('voice'),
          supportsRealtimeMedia: true,
          realtimeMedia: {
            listen: vi.fn(async () => ({
              closed: new Promise(() => undefined),
            })),
          },
        } as unknown as McpConnection;
        connections.push(created);
        return created;
      },
    );
    const listener = vi.fn();
    mcp.onRealtimeMediaAvailability(listener);

    await mcp.start();
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    await config.publish({ voice: { url: 'https://two.example/mcp' } });
    await vi.waitFor(() => expect(connections).toHaveLength(2));
    const callCount = listener.mock.calls.length;
    options[0]?.onDisconnect(connections[0] as McpConnection);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(callCount);
    await mcp.close();
    expect(listener).toHaveBeenLastCalledWith({
      namespace: 'voice',
      available: false,
    });
  });

  it('closes a connection that resolves after non-blocking shutdown', async () => {
    const pending = deferred<McpConnection>();
    const late = connection('late');
    const connect = vi.fn(async () => pending.promise);
    const { mcp } = setup(
      { late: { url: 'https://late.example/mcp' } },
      connect,
    );

    await mcp.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    await mcp.close();
    pending.resolve(late);
    await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
    expect(await namespaceNames(mcp)).toEqual([]);
  });
});

describe('MCP cloud auth (discovery-driven)', () => {
  it('connects HTTP servers without cloudAuth when cloud connectivity is absent', async () => {
    const captured = deferred<ConnectMcpServerOptions>();
    const connect = vi.fn(async (opts: ConnectMcpServerOptions) => {
      captured.resolve(opts);
      return connection('cloud-mcp');
    });
    const { mcp } = setup(
      { 'cloud-mcp': { url: 'https://cloud.example/mcp' } },
      connect,
      false,
    );

    await mcp.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    expect((await captured.promise).cloudAuth).toBeUndefined();
    await mcp.close();
  });

  it('passes cloudAuth to every HTTP server when cloud is enabled', async () => {
    const captured = deferred<ConnectMcpServerOptions>();
    const connect = vi.fn(async (opts: ConnectMcpServerOptions) => {
      captured.resolve(opts);
      return connection('cloud-mcp');
    });
    const getAccessToken = vi.fn(async () => 'cloud-bearer-token');
    const invalidateAccessToken = vi.fn();
    const { mcp } = setup(
      { 'cloud-mcp': { url: 'https://cloud.example/mcp' } },
      connect,
      false,
      { isCloudEnabled: () => true, getAccessToken, invalidateAccessToken },
    );

    await mcp.start();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

    const opts = await captured.promise;
    expect(opts.cloudAuth).toBeDefined();
    const token = await opts.cloudAuth?.getAccessToken(
      'https://cloud.example/mcp',
      ['mcp:access'],
    );
    expect(token).toBe('cloud-bearer-token');
    expect(getAccessToken).toHaveBeenCalledWith('https://cloud.example/mcp', [
      'mcp:access',
    ]);

    // Verify invalidate is wired through
    opts.cloudAuth?.invalidate('https://cloud.example/mcp');
    expect(invalidateAccessToken).toHaveBeenCalledWith(
      'https://cloud.example/mcp',
    );

    await mcp.close();
  });

  it('connects HTTP servers regardless of cloud state', async () => {
    const connect = vi.fn(async () => connection('local-mcp'));
    const { mcp } = setup(
      { 'local-mcp': { url: 'https://local.example/mcp' } },
      connect,
      false,
      { isCloudEnabled: () => false, getAccessToken: vi.fn() },
    );

    await mcp.start();
    await waitForNamespace(mcp, 'local-mcp');
    await mcp.close();
  });
});

const cloudReady: Partial<CloudConnectivity> = {
  isCloudEnabled: () => true,
  isEnrolled: () => true,
  getTunnelState: () => 'connected',
  getCloudBaseUrl: () => 'https://cloud.example.com',
};

describe('MCP OAuth channel selection', () => {
  it('keeps enrolled agents on cloud OAuth while the tunnel is disconnected', () => {
    expect(
      shouldUseCloudAuthorization({
        ...cloudReady,
        getTunnelState: () => 'disconnected',
      } as CloudConnectivity),
    ).toBe(true);
  });

  it('uses local OAuth for agents that are not cloud-managed', () => {
    expect(
      shouldUseCloudAuthorization({
        ...cloudReady,
        isEnrolled: () => false,
      } as CloudConnectivity),
    ).toBe(false);
    expect(shouldUseCloudAuthorization(undefined)).toBe(false);
  });
});

function setupAuthorization(
  servers: Record<string, McpServerConfig>,
  connect: McpConnectionFactory,
  cloudConnectivity: Partial<CloudConnectivity> = cloudReady,
) {
  const config = createConfigHarness(servers);
  const pendingAuthorizations = new McpPendingAuthorizationRegistry();
  return {
    config,
    pendingAuthorizations,
    mcp: createMcp({
      logging,
      config: config.config,
      dataDirectory: join(tmpdir(), 'klex-mcp-test'),
      connect,
      cloudConnectivity: cloudConnectivity as CloudConnectivity,
      pendingAuthorizations,
    }),
  };
}

function serverRow(mcp: Mcp, name: string) {
  return mcp.getServerStatuses().find((server) => server.name === name);
}

function authorizationOf(mcp: Mcp, name: string) {
  return serverRow(mcp, name)?.authorization ?? null;
}

describe('MCP cloud authorization requests', () => {
  it('can restart authorization after registered-client discovery fails', async () => {
    const configure = vi
      .spyOn(registeredClient, 'saveRegisteredOAuthClient')
      .mockRejectedValue(new Error('Discovery unavailable'));
    let attempt = 0;
    const { mcp, pendingAuthorizations } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async ({ namespace, signal, onAuthorizationStatus }) => {
        onAuthorizationStatus?.('authorizing');
        const state = `retry-${++attempt}`;
        await pendingAuthorizations.register(
          {
            serverName: namespace,
            serverUrl: 'https://protected.example/mcp',
            authorizationUrl: `https://auth.example/authorize?state=${state}`,
            state,
          },
          { signal, timeoutMs: 60_000 },
        );
        return connection(namespace);
      },
    );
    try {
      await mcp.start();
      await vi.waitFor(() =>
        expect(authorizationOf(mcp, 'protected')).not.toBeNull(),
      );
      await expect(
        mcp.requestAuthorization('protected', { clientId: 'customer-app' }),
      ).rejects.toThrow('Discovery unavailable');
      // The server is retried with its stored credentials, not left down.
      await vi.waitFor(() => expect(attempt).toBe(2));
      expect(serverRow(mcp, 'protected')?.status).toBe('authorizing');
      expect(await mcp.requestAuthorization('protected')).toMatchObject({
        outcome: 'pending',
        authorization: { state: 'retry-2' },
      });
    } finally {
      await mcp.close();
      configure.mockRestore();
    }
  });

  it('keeps a pending authorization when a client replacement cannot start', async () => {
    const configure = vi.spyOn(registeredClient, 'saveRegisteredOAuthClient');
    let tunnel: 'connected' | 'disconnected' = 'connected';
    const { mcp, pendingAuthorizations } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async ({ namespace, signal, onAuthorizationStatus }) => {
        onAuthorizationStatus?.('authorizing');
        await pendingAuthorizations.register(
          {
            serverName: namespace,
            serverUrl: 'https://protected.example/mcp',
            authorizationUrl: 'https://auth.example/authorize?state=parked',
            state: 'parked',
          },
          { signal, timeoutMs: 60_000 },
        );
        return connection(namespace);
      },
      { ...cloudReady, getTunnelState: () => tunnel },
    );
    try {
      await mcp.start();
      await vi.waitFor(() =>
        expect(authorizationOf(mcp, 'protected')).not.toBeNull(),
      );
      tunnel = 'disconnected';
      expect(
        await mcp.requestAuthorization('protected', {
          clientId: 'customer-app',
        }),
      ).toEqual({ outcome: 'unavailable' });
      expect(configure).not.toHaveBeenCalled();
      expect(pendingAuthorizations.findByServer('protected')).toMatchObject({
        state: 'parked',
      });
    } finally {
      await mcp.close();
      configure.mockRestore();
    }
  });

  it('replaces the OAuth client on a connected server and retires its old connection', async () => {
    const active = connection('protected');
    const configure = vi
      .spyOn(registeredClient, 'saveRegisteredOAuthClient')
      .mockImplementation(async () => {
        expect(active.close).toHaveBeenCalledTimes(1);
      });
    let attempts = 0;
    const { mcp, pendingAuthorizations } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async ({ namespace, signal }) => {
        if (++attempts === 1) return active;
        await pendingAuthorizations.register(
          {
            serverName: namespace,
            serverUrl: 'https://protected.example/mcp',
            authorizationUrl:
              'https://auth.example/authorize?state=replacement',
            state: 'replacement',
          },
          { signal, timeoutMs: 60_000 },
        );
        return connection(namespace);
      },
    );
    try {
      await mcp.start();
      await waitForNamespace(mcp, 'protected');
      expect(await mcp.requestAuthorization('protected')).toEqual({
        outcome: 'already_connected',
      });
      const client = {
        clientId: 'replacement',
        clientSecret: 'replacement-secret',
      };
      expect(await mcp.requestAuthorization('protected', client)).toMatchObject(
        {
          outcome: 'pending',
          authorization: { state: 'replacement' },
        },
      );
      expect(configure.mock.calls[0]?.[4]).toEqual(client);
      expect(serverRow(mcp, 'protected')?.toolCount).toBe(0);
    } finally {
      await mcp.close();
      configure.mockRestore();
    }
  });

  it('applies corrected secrets and scopes for the same client, including concurrent replacements', async () => {
    const gate = deferred<void>();
    const configure = vi
      .spyOn(registeredClient, 'saveRegisteredOAuthClient')
      .mockImplementationOnce(() => gate.promise)
      .mockResolvedValue(undefined);
    let attempt = 0;
    const { mcp, pendingAuthorizations } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async ({ namespace, signal }) => {
        const state = `attempt-${++attempt}`;
        await pendingAuthorizations.register(
          {
            serverName: namespace,
            serverUrl: 'https://protected.example/mcp',
            authorizationUrl: `https://auth.example/authorize?client_id=same-client&state=${state}`,
            state,
          },
          { signal, timeoutMs: 60_000 },
        );
        return connection(namespace);
      },
    );
    try {
      await mcp.start();
      await vi.waitFor(() =>
        expect(authorizationOf(mcp, 'protected')).not.toBeNull(),
      );
      const original = authorizationOf(mcp, 'protected');
      const corrected = { clientId: 'same-client', clientSecret: 'corrected' };
      const first = mcp.requestAuthorization('protected', corrected);
      await vi.waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
      const expanded = { ...corrected, scope: 'crm.read crm.write' };
      const second = mcp.requestAuthorization('protected', expanded);
      gate.resolve();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult.outcome).toBe('pending');
      expect(secondResult.outcome).toBe('pending');
      expect(configure).toHaveBeenCalledTimes(2);
      expect(configure.mock.calls.map((call) => call[4])).toEqual([
        corrected,
        expanded,
      ]);
      expect(authorizationOf(mcp, 'protected')?.id).not.toBe(original?.id);
      expect(await mcp.requestAuthorization('protected')).toEqual(secondResult);
    } finally {
      await mcp.close();
      configure.mockRestore();
    }
  });

  it('reports unknown servers and servers that do not use interactive OAuth', async () => {
    const { mcp } = setupAuthorization(
      {
        local: { command: 'node', args: ['server.js'] },
        keyed: {
          url: 'https://keyed.example/mcp',
          headers: { Authorization: 'Bearer static' },
        },
      },
      async ({ namespace }: ConnectMcpServerOptions) => connection(namespace),
    );

    await mcp.start();
    expect(await mcp.requestAuthorization('missing')).toEqual({
      outcome: 'not_found',
    });
    expect(await mcp.requestAuthorization('local')).toEqual({
      outcome: 'unsupported_transport',
    });
    expect(await mcp.requestAuthorization('keyed')).toEqual({
      outcome: 'manual_credentials',
    });
    expect(serverRow(mcp, 'local')?.usesInteractiveOAuth).toBe(false);
    expect(serverRow(mcp, 'keyed')?.usesInteractiveOAuth).toBe(false);
    await mcp.close();
  });

  it('reports the cloud channel as unavailable while the tunnel is down', async () => {
    const { mcp } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async () => {
        throw new McpAuthorizationRequiredError(new Error('unauthorized'));
      },
      { ...cloudReady, getTunnelState: () => 'disconnected' },
    );

    await mcp.start();
    expect(await mcp.requestAuthorization('protected')).toEqual({
      outcome: 'unavailable',
    });
    await mcp.close();
  });

  it('returns a parked authorization after the tunnel disconnects', async () => {
    const { mcp, pendingAuthorizations } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async ({ namespace, signal }: ConnectMcpServerOptions) => {
        await pendingAuthorizations.register(
          {
            serverName: namespace,
            serverUrl: 'https://protected.example/mcp',
            authorizationUrl: 'https://auth.example/authorize?state=secret',
            state: 'secret',
          },
          { signal, timeoutMs: 60_000 },
        );
        return connection(namespace);
      },
      { ...cloudReady, getTunnelState: () => 'disconnected' },
    );

    await mcp.start();
    await vi.waitFor(() =>
      expect(authorizationOf(mcp, 'protected')).not.toBeNull(),
    );
    expect(await mcp.requestAuthorization('protected')).toMatchObject({
      outcome: 'pending',
      authorization: { serverName: 'protected', state: 'secret' },
    });
    await mcp.close();
  });

  it('re-drives a connection attempt and returns the parked authorization', async () => {
    let parked = false;
    const { mcp, pendingAuthorizations } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async ({ namespace, signal }: ConnectMcpServerOptions) => {
        // First attempt fails outright; later attempts park an authorization the
        // way the cloud session factory does.
        if (!parked) {
          parked = true;
          throw new McpAuthorizationRequiredError(new Error('unauthorized'));
        }
        await pendingAuthorizations.register(
          {
            serverName: namespace,
            serverUrl: 'https://protected.example/mcp',
            authorizationUrl: 'https://auth.example/authorize?state=secret',
            state: 'secret',
          },
          { signal, timeoutMs: 60_000 },
        );
        return connection(namespace);
      },
    );

    await mcp.start();
    await vi.waitFor(() =>
      expect(mcp.getServerStatuses()).toContainEqual(
        expect.objectContaining({
          name: 'protected',
          status: 'authorization_required',
        }),
      ),
    );

    const result = await mcp.requestAuthorization('protected');
    expect(result).toMatchObject({
      outcome: 'pending',
      authorization: { serverName: 'protected', state: 'secret' },
    });
    if (result.outcome !== 'pending') throw new Error('Expected authorization');
    expect(authorizationOf(mcp, 'protected')).toMatchObject({
      id: expect.any(String),
    });

    // A second request is idempotent while the first is still live.
    const repeated = await mcp.requestAuthorization('protected');
    expect(repeated).toEqual(result);
    expect(authorizationOf(mcp, 'protected')).toEqual({
      id: result.authorization.id,
      createdAt: result.authorization.createdAt,
      expiresAt: result.authorization.expiresAt,
    });

    expect(
      mcp.completeAuthorization(
        'secret',
        new URLSearchParams({ code: 'auth-code' }),
      ),
    ).toBe('accepted');
    await waitForNamespace(mcp, 'protected');
    await mcp.close();
  });

  it('times out when the attempt never reaches the authorization step', async () => {
    vi.useFakeTimers();
    const { mcp } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async () => {
        throw new McpAuthorizationRequiredError(new Error('unauthorized'));
      },
    );

    await mcp.start();
    await vi.advanceTimersByTimeAsync(0);
    const result = mcp.requestAuthorization('protected');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toEqual({ outcome: 'timeout' });
    await mcp.close();
  });

  it('cancels a pending authorization', async () => {
    const { mcp, pendingAuthorizations } = setupAuthorization(
      { protected: { url: 'https://protected.example/mcp' } },
      async ({ namespace, signal }: ConnectMcpServerOptions) => {
        await pendingAuthorizations.register(
          {
            serverName: namespace,
            serverUrl: 'https://protected.example/mcp',
            authorizationUrl: 'https://auth.example/authorize?state=secret',
            state: 'secret',
          },
          { signal, timeoutMs: 60_000 },
        );
        return connection(namespace);
      },
    );

    await mcp.start();
    await vi.waitFor(() =>
      expect(authorizationOf(mcp, 'protected')).not.toBeNull(),
    );
    expect(mcp.cancelAuthorization('protected')).toBe(true);
    expect(mcp.cancelAuthorization('unknown')).toBe(false);
    expect(authorizationOf(mcp, 'protected')).toBeNull();
    await mcp.close();
  });
});

describe('MCP Resource Subscriptions', () => {
  it('subscribeResource delegates to the connection', async () => {
    const conn = resourceSubscriptionConnection('server');
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await mcp.subscribeResource(
      'server',
      'file:///data.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn.subscribeResource).toHaveBeenCalledWith(
      'file:///data.txt',
      expect.any(AbortSignal),
    );
    await mcp.close();
  });

  it('unsubscribeResource delegates to the connection', async () => {
    const conn = resourceSubscriptionConnection('server');
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await mcp.subscribeResource(
      'server',
      'file:///data.txt',
      AbortSignal.timeout(5_000),
    );
    await mcp.unsubscribeResource(
      'server',
      'file:///data.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn.unsubscribeResource).toHaveBeenCalledWith(
      'file:///data.txt',
      expect.any(AbortSignal),
    );
    await mcp.close();
  });

  it('supportsResourceSubscription reflects server capabilities', async () => {
    const conn = resourceSubscriptionConnection('server');
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    expect(mcp.supportsResourceSubscription('server')).toBe(true);
    await mcp.close();
  });

  it('supportsResourceSubscription returns false for unsupported server', async () => {
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => connection('server'),
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    expect(mcp.supportsResourceSubscription('server')).toBe(false);
    await mcp.close();
  });

  it('onResourceUpdated listener receives updates', async () => {
    const conn = resourceSubscriptionConnection('server');
    let connectOptions: ConnectMcpServerOptions | undefined;
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async (opts) => {
        connectOptions = opts;
        return conn;
      },
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    const updates: { namespace: string; uri: string }[] = [];
    const unsub = mcp.onResourceUpdated((event) => {
      updates.push(event);
    });

    // Simulate a resource updated notification
    connectOptions?.onResourceUpdated?.(conn, 'file:///data.txt');

    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates.at(0)?.namespace).toBe('server');
    expect(updates.at(0)?.uri).toBe('file:///data.txt');

    unsub();
    await mcp.close();
  });

  it('ignores resource updates from a replaced connection', async () => {
    const conn1 = resourceSubscriptionConnection('server');
    const conn2 = resourceSubscriptionConnection('server');
    const connections = [conn1, conn2];
    const connectOptions: ConnectMcpServerOptions[] = [];
    const { config, mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async (options) => {
        connectOptions.push(options);
        return connections[connectOptions.length - 1] ?? conn2;
      },
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');
    const updates: string[] = [];
    mcp.onResourceUpdated(({ uri }) => {
      updates.push(uri);
    });

    await config.publish({
      server: { url: 'https://example.com/mcp-replaced' },
    });
    await vi.waitFor(() => expect(connectOptions).toHaveLength(2));
    await connectOptions[0]?.onResourceUpdated?.(conn1, 'file:///stale.txt');
    await connectOptions[1]?.onResourceUpdated?.(conn2, 'file:///current.txt');

    expect(updates).toEqual(['file:///current.txt']);
    await mcp.close();
  });

  it('reconnection re-subscribes tracked URIs', async () => {
    const conn1 = resourceSubscriptionConnection('server');
    const connections: McpConnection[] = [conn1];
    let connectCallCount = 0;
    const { mcp, config } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => {
        const c = connections[connectCallCount] ?? conn1;
        connectCallCount++;
        return c;
      },
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    // Subscribe to a resource
    await mcp.subscribeResource(
      'server',
      'file:///tracked.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn1.subscribeResource).toHaveBeenCalledTimes(1);

    // Simulate reconnection by publishing a new config (same server)
    const conn2 = resourceSubscriptionConnection('server');
    connections.push(conn2);
    config.publish({ server: { url: 'https://example.com/mcp-v2' } });

    // Wait for reconnect and re-subscription
    await vi.waitFor(() =>
      expect(conn2.subscribeResource).toHaveBeenCalledTimes(1),
    );
    expect(conn2.subscribeResource).toHaveBeenCalledWith(
      'file:///tracked.txt',
      expect.any(AbortSignal),
    );

    await mcp.close();
  });

  it('reference-counts consumers of the same resource', async () => {
    const conn = resourceSubscriptionConnection('server');
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await mcp.subscribeResource(
      'server',
      'file:///shared.txt',
      AbortSignal.timeout(5_000),
    );
    await mcp.subscribeResource(
      'server',
      'file:///shared.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn.subscribeResource).toHaveBeenCalledTimes(1);

    await mcp.unsubscribeResource(
      'server',
      'file:///shared.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn.unsubscribeResource).not.toHaveBeenCalled();
    await mcp.unsubscribeResource(
      'server',
      'file:///shared.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn.unsubscribeResource).toHaveBeenCalledTimes(1);
    await mcp.close();
  });

  it('shares an in-flight first subscription', async () => {
    let resolveSubscribe: (() => void) | undefined;
    const conn = resourceSubscriptionConnection('server');
    vi.mocked(conn.subscribeResource).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSubscribe = resolve;
        }),
    );
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    const first = mcp.subscribeResource(
      'server',
      'file:///shared.txt',
      AbortSignal.timeout(5_000),
    );
    const second = mcp.subscribeResource(
      'server',
      'file:///shared.txt',
      AbortSignal.timeout(5_000),
    );
    await vi.waitFor(() =>
      expect(conn.subscribeResource).toHaveBeenCalledTimes(1),
    );
    resolveSubscribe?.();
    await Promise.all([first, second]);
    await mcp.close();
  });

  it('rolls back all references when the shared subscribe fails', async () => {
    const conn = resourceSubscriptionConnection('server');
    vi.mocked(conn.subscribeResource).mockRejectedValueOnce(
      new Error('subscribe failed'),
    );
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await expect(
      mcp.subscribeResource(
        'server',
        'file:///shared.txt',
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow('subscribe failed');
    await mcp.subscribeResource(
      'server',
      'file:///shared.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn.subscribeResource).toHaveBeenCalledTimes(2);
    await mcp.close();
  });

  it('keeps a concurrent acquisition live while the final release is in flight', async () => {
    const unsubscribe = deferred<void>();
    const conn = resourceSubscriptionConnection('server');
    vi.mocked(conn.unsubscribeResource).mockReturnValueOnce(
      unsubscribe.promise,
    );
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await mcp.subscribeResource(
      'server',
      'file:///raced.txt',
      AbortSignal.timeout(5_000),
    );
    const release = mcp.unsubscribeResource(
      'server',
      'file:///raced.txt',
      AbortSignal.timeout(5_000),
    );
    await vi.waitFor(() =>
      expect(conn.unsubscribeResource).toHaveBeenCalledTimes(1),
    );

    const acquire = mcp.subscribeResource(
      'server',
      'file:///raced.txt',
      AbortSignal.timeout(5_000),
    );
    unsubscribe.resolve(undefined);
    await Promise.all([release, acquire]);
    expect(conn.subscribeResource).toHaveBeenCalledTimes(2);

    await mcp.unsubscribeResource(
      'server',
      'file:///raced.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn.unsubscribeResource).toHaveBeenCalledTimes(2);
    await mcp.close();
  });

  it('retries a failed reconnect subscription without poisoning the lease', async () => {
    const conn1 = resourceSubscriptionConnection('server');
    const conn2 = resourceSubscriptionConnection('server');
    vi.mocked(conn2.subscribeResource)
      .mockRejectedValueOnce(new Error('temporary reconnect failure'))
      .mockResolvedValue(undefined);
    const connections = [conn1, conn2];
    let connectCallCount = 0;
    const { config, mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => connections[connectCallCount++] ?? conn2,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');
    await mcp.subscribeResource(
      'server',
      'file:///retry.txt',
      AbortSignal.timeout(5_000),
    );

    await config.publish({
      server: { url: 'https://example.com/mcp-reconnected' },
    });
    await vi.waitFor(
      () => expect(conn2.subscribeResource).toHaveBeenCalledTimes(2),
      { timeout: 3_000 },
    );

    await mcp.unsubscribeResource(
      'server',
      'file:///retry.txt',
      AbortSignal.timeout(5_000),
    );
    expect(conn2.unsubscribeResource).toHaveBeenCalledTimes(1);
    await mcp.close();
  });

  it('replaces a stale resubscription retry with one for the new connection', async () => {
    const conn1 = resourceSubscriptionConnection('server');
    const conn2 = resourceSubscriptionConnection('server');
    const conn3 = resourceSubscriptionConnection('server');
    vi.mocked(conn2.subscribeResource).mockRejectedValue(
      new Error('connection two failed'),
    );
    vi.mocked(conn3.subscribeResource)
      .mockRejectedValueOnce(new Error('connection three failed once'))
      .mockResolvedValue(undefined);
    const connections = [conn1, conn2, conn3];
    let connectCallCount = 0;
    const { config, mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => connections[connectCallCount++] ?? conn3,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');
    await mcp.subscribeResource(
      'server',
      'file:///retry.txt',
      AbortSignal.timeout(5_000),
    );

    await config.publish({
      server: { url: 'https://example.com/mcp-v2' },
    });
    await vi.waitFor(() =>
      expect(conn2.subscribeResource).toHaveBeenCalledOnce(),
    );
    await config.publish({
      server: { url: 'https://example.com/mcp-v3' },
    });
    await vi.waitFor(
      () => expect(conn3.subscribeResource).toHaveBeenCalledTimes(2),
      { timeout: 3_000 },
    );

    await mcp.close();
  });

  it('aggregates every resource and template page when cursor is omitted', async () => {
    const conn = resourceSubscriptionConnection('server');
    conn.listResources = vi.fn().mockImplementation((_signal, cursor) => {
      if (cursor === 'resources-2') {
        return { resources: [{ name: 'two', uri: 'file:///two' }] };
      }
      return {
        resources: [{ name: 'one', uri: 'file:///one' }],
        nextCursor: 'resources-2',
      };
    });
    conn.listResourceTemplates = vi
      .fn()
      .mockImplementation((_signal, cursor) => {
        if (cursor === 'templates-2') {
          return {
            resourceTemplates: [{ name: 'two', uriTemplate: 'file:///{two}' }],
          };
        }
        return {
          resourceTemplates: [{ name: 'one', uriTemplate: 'file:///{one}' }],
          nextCursor: 'templates-2',
        };
      });
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    const result = await mcp.listResources('server');
    expect(result.resources.map((resource) => resource.name)).toEqual([
      'one',
      'two',
    ]);
    expect(result.resourceTemplates.map((template) => template.name)).toEqual([
      'one',
      'two',
    ]);
    expect(conn.listResources).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      'resources-2',
    );
    expect(conn.listResourceTemplates).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      'templates-2',
    );
    await mcp.close();
  });

  it('rejects an aggregated resource catalog above the total-entry limit', async () => {
    const conn = resourceSubscriptionConnection('server');
    conn.listResources = vi.fn().mockResolvedValue({
      resources: Array.from({ length: 10_001 }, (_, index) => ({
        name: `resource-${index}`,
        uri: `file:///resource-${index}`,
      })),
    });
    conn.listResourceTemplates = vi
      .fn()
      .mockResolvedValue({ resourceTemplates: [] });
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await expect(mcp.listResources('server')).rejects.toThrow(
      'total-entry limit',
    );
    await mcp.close();
  });

  it('rejects an aggregated resource catalog above the byte limit', async () => {
    const conn = resourceSubscriptionConnection('server');
    conn.listResources = vi.fn().mockResolvedValue({
      resources: [
        {
          name: 'oversized',
          uri: 'file:///oversized',
          description: 'x'.repeat(5 * 1024 * 1024),
        },
      ],
    });
    conn.listResourceTemplates = vi
      .fn()
      .mockResolvedValue({ resourceTemplates: [] });
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await expect(mcp.listResources('server')).rejects.toThrow(
      'serialized-size limit',
    );
    await mcp.close();
  });

  it('rejects repeated resource pagination cursors', async () => {
    const conn = resourceSubscriptionConnection('server');
    conn.listResources = vi.fn().mockResolvedValue({
      resources: [],
      nextCursor: 'same',
    });
    conn.listResourceTemplates = vi
      .fn()
      .mockResolvedValue({ resourceTemplates: [] });
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => conn,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');

    await expect(mcp.listResources('server')).rejects.toThrow(
      'repeated cursor',
    );
    await mcp.close();
  });

  it('starts with fresh resource subscription state after close', async () => {
    const conn1 = resourceSubscriptionConnection('server');
    const conn2 = resourceSubscriptionConnection('server');
    const connections = [conn1, conn2];
    let connectCallCount = 0;
    const { mcp } = setup(
      { server: { url: 'https://example.com/mcp' } },
      async () => connections[connectCallCount++] ?? conn2,
    );
    await mcp.start();
    await waitForNamespace(mcp, 'server');
    await mcp.subscribeResource(
      'server',
      'file:///a.txt',
      AbortSignal.timeout(5_000),
    );
    await mcp.close();

    await mcp.start();
    await waitForNamespace(mcp, 'server');
    await mcp.subscribeResource(
      'server',
      'file:///a.txt',
      AbortSignal.timeout(5_000),
    );

    expect(conn2.subscribeResource).toHaveBeenCalledOnce();
    await mcp.close();
  });
});

describe('MCP approval gate', () => {
  it.each([undefined, 'http', 'streamable-http'] as const)(
    'never connects pending %s servers, including OAuth; connects after approval',
    async (type) => {
      const connect = vi.fn(async () => connection('pending'));
      const server = {
        type,
        url: 'https://pending.example/mcp',
        approvalRequired: true,
      };
      const { mcp, config } = setup({ pending: server }, connect);
      await mcp.start();
      try {
        expect(connect).not.toHaveBeenCalled();
        expect(mcp.getServerStatuses()).toEqual([
          expect.objectContaining({
            name: 'pending',
            status: 'approval_required',
            toolCount: 0,
            resourceCount: 0,
            promptCount: 0,
            supportsEvents: false,
            usesInteractiveOAuth: false,
          }),
        ]);
        expect(await mcp.requestAuthorization('pending')).toEqual({
          outcome: 'approval_required',
        });
        expect(connect).not.toHaveBeenCalled();
        await config.publish({ pending: { type, url: server.url } });
        await vi.waitFor(() =>
          expect(mcp.getServerStatuses()[0]?.status).toBe('connected'),
        );
        expect(connect).toHaveBeenCalledTimes(1);
        await config.publish({ pending: server });
        expect(mcp.getServerStatuses()[0]?.status).toBe('approval_required');
        await config.publish({});
        expect(mcp.getServerStatuses()).toEqual([]);
        expect(connect).toHaveBeenCalledTimes(1);
      } finally {
        await mcp.close();
      }
    },
  );
});
