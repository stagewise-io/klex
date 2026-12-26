import { describe, expect, it, vi } from 'vitest';

import {
  createRealtimeMediaHttpSubscriptionManager,
  withRealtimeMediaClientCapability,
} from '../src/index.js';

function listenRequest(
  id: number,
  consumerKey: string,
  signal?: AbortSignal,
): Request {
  return new Request('https://example.com/mcp', {
    method: 'POST',
    headers: { 'x-consumer': consumerKey },
    signal,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'subscriptions/listen',
      params: {
        notifications: { 'io.stagewise/realtime-media': {} },
        _meta: withRealtimeMediaClientCapability({}),
      },
    }),
  });
}

async function readMessage(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<unknown> {
  const decoder = new TextDecoder();
  while (true) {
    const result = await reader.read();
    if (result.done) throw new Error('stream ended');
    const frame = decoder.decode(result.value);
    const line = frame.split('\n').find((value) => value.startsWith('data: '));
    if (line) return JSON.parse(line.slice(6));
  }
}

describe('Realtime Media HTTP subscriptions', () => {
  it('targets offers and ended notifications by authenticated consumer', async () => {
    const delegate = vi.fn(async () => new Response('delegate'));
    const state = vi.fn();
    const manager = createRealtimeMediaHttpSubscriptionManager(delegate, {
      resolveConsumerKey: (request) => request.headers.get('x-consumer') ?? '',
      keepAliveMs: 0,
      onSubscriptionStateChanged: state,
    });
    const response = await manager.fetch(listenRequest(1, 'consumer-a'));
    const reader = response.body?.getReader();
    if (!reader) throw new Error('missing stream');
    expect(await readMessage(reader)).toMatchObject({
      method: 'notifications/subscriptions/acknowledged',
    });
    manager.publishSessionOffered('consumer-a', {
      sessionId: 'session-1',
      expiresAt: '2026-08-01T18:00:00.000Z',
      context: { text: 'session facts', metadata: { value: [1, null] } },
    });
    expect(await readMessage(reader)).toMatchObject({
      method: 'io.stagewise/realtime-media/session-offered',
      params: {
        sessionId: 'session-1',
        context: { text: 'session facts', metadata: { value: [1, null] } },
      },
    });
    expect(() =>
      manager.publishSessionOffered('consumer-a', {
        sessionId: 'invalid',
        expiresAt: '2026-08-01T18:00:00.000Z',
        context: { text: 'x'.repeat(4096) },
      }),
    ).toThrow();
    manager.publishSessionEnded('consumer-a', {
      sessionId: 'session-1',
      reason: 'remote',
    });
    expect(await readMessage(reader)).toMatchObject({
      method: 'io.stagewise/realtime-media/session-ended',
    });
    manager.close();
    expect(state).toHaveBeenCalledWith('consumer-a', false);
  });

  it('delegates unrelated requests', async () => {
    const delegate = vi.fn(async () => new Response('delegate'));
    const manager = createRealtimeMediaHttpSubscriptionManager(delegate, {
      resolveConsumerKey: () => 'consumer-a',
    });
    const response = await manager.fetch(
      new Request('https://example.com/mcp', { method: 'GET' }),
    );
    expect(await response.text()).toBe('delegate');
    expect(delegate).toHaveBeenCalledOnce();
  });

  it('does not install a subscription after shutdown during identity resolution', async () => {
    const resolving = Promise.withResolvers<void>();
    const identity = Promise.withResolvers<string>();
    const state = vi.fn();
    const manager = createRealtimeMediaHttpSubscriptionManager(
      async () => Response.json({}),
      {
        keepAliveMs: 0,
        resolveConsumerKey: () => {
          resolving.resolve();
          return identity.promise;
        },
        onSubscriptionStateChanged: state,
      },
    );

    const pending = manager.fetch(listenRequest(1, 'consumer-a'));
    await resolving.promise;
    manager.close();
    identity.resolve('consumer-a');

    const response = await pending;
    try {
      expect(manager.subscriberCount).toBe(0);
      expect(state).not.toHaveBeenCalled();
      expect(await response.json()).toMatchObject({
        id: 1,
        error: { code: -32603 },
      });
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
    }
  });

  it('preserves the active subscription if a reconnect aborts during identity resolution', async () => {
    const resolving = Promise.withResolvers<void>();
    const identity = Promise.withResolvers<string>();
    const state = vi.fn();
    const manager = createRealtimeMediaHttpSubscriptionManager(
      async () => Response.json({}),
      {
        keepAliveMs: 0,
        resolveConsumerKey: (request) => {
          if (request.headers.get('x-consumer') === 'consumer-a')
            return 'consumer-a';
          resolving.resolve();
          return identity.promise;
        },
        onSubscriptionStateChanged: state,
      },
    );
    const first = (
      await manager.fetch(listenRequest(1, 'consumer-a'))
    ).body?.getReader();
    if (!first) throw new Error('missing stream');
    await readMessage(first);
    const controller = new AbortController();
    const pending = manager.fetch(
      listenRequest(2, 'pending', controller.signal),
    );
    await resolving.promise;
    controller.abort();
    identity.resolve('consumer-a');

    const response = await pending;
    try {
      expect(manager.subscriberCount).toBe(1);
      expect(state.mock.calls).toEqual([['consumer-a', true]]);
      expect(await response.json()).toMatchObject({
        id: 2,
        error: { code: -32000, message: 'Subscription request aborted' },
      });
      manager.publishSessionEnded('consumer-a', {
        sessionId: 'session-1',
        reason: 'remote',
      });
      expect(await readMessage(first)).toMatchObject({
        method: 'io.stagewise/realtime-media/session-ended',
      });
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
      await first.cancel();
      manager.close();
    }
  });
});
