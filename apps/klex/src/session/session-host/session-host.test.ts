import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { IntrospectionScope } from '@/introspection';
import type { Mcp } from '@/mcp';
import { SessionInboxUrgency } from '@/session/inbox';
import { createInteraction, type Interaction } from '@/session/interaction';
import type {
  ChatSessionHandle,
  SessionFactory,
  SessionHooks,
  SessionInfo,
  SessionStatus,
} from '@/session/types';

import { createSessionHost, SessionHostDrainingError } from './session-host';

const logging = {
  child: () => ({
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    warn: vi.fn(),
  }),
} as unknown as RootLogger;

function createScope(path: string[] = []): IntrospectionScope {
  const children = new Map<string, IntrospectionScope>();
  return {
    path,
    introspect: vi.fn(),
    child: vi.fn((id: string) => {
      if (children.has(id)) throw new Error(`Duplicate child: ${id}`);
      const child = createScope([...path, id]);
      children.set(id, child);
      return child;
    }),
    removeChild: vi.fn((id: string) => {
      children.delete(id);
    }),
  };
}

interface FakeSession extends ChatSessionHandle {
  status: SessionStatus;
  hooks?: SessionHooks;
  quiescent: boolean;
  runtimeState: SessionInfo['runtimeState'];
}

function createFakeSession(options: {
  hooks?: SessionHooks;
  start?: () => Promise<void>;
}): FakeSession {
  const session: FakeSession = {
    sessionId: 'default',
    status: 'active',
    hooks: options.hooks,
    quiescent: true,
    runtimeState: 'idle',
    inbox: {
      send: vi.fn(),
      sendMessage: vi.fn(),
      close: vi.fn(),
    },
    start: vi.fn(options.start ?? (async () => undefined)),
    close: vi.fn(async () => {
      session.status = 'terminated';
    }),
    restorePendingEvents: vi.fn(),
    getMessages: vi.fn(() => []),
    recordRealtimeObservation: vi.fn(),
    recordRealtimeTranscript: vi.fn(),
    closeRealtimeTranscript: vi.fn(),
    prepareRealtimeContext: vi.fn(),
    getSessionInfo: vi.fn(
      (): SessionInfo => ({
        id: 'default',
        name: 'default',
        kind: 'default',
        parentId: null,
        modelPurpose: 'chat',
        status: session.status,
        runtimeState:
          session.status === 'active' ? session.runtimeState : 'terminated',
        model: { id: null, isFallback: false, fallbackIndex: 0 },
        usage: {
          chat: {
            latest: null,
            total: {
              inputTokens: 0,
              outputTokens: 0,
              inputCacheWriteTokens: 0,
              inputCacheReadTokens: 0,
            },
          },
          extensions: {},
        },
        turns: 0,
        steps: 0,
        messageCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    ),
    acquireInteractionLease: vi.fn(
      async () =>
        ({
          id: 'lease-1',
          sessionId: 'default',
        }) as never,
    ),
    createChildSession: vi.fn(),
    waitForIdle: vi.fn(async () => true),
    isQuiescent: vi.fn(() => session.quiescent),
  };
  return session;
}

function getSession(sessions: FakeSession[], index: number): FakeSession {
  const session = sessions[index];
  if (!session) throw new Error(`Missing fake session at index ${index}`);
  return session;
}

function createFakeMcp() {
  return {
    hasUnacknowledgedEvents: vi.fn(() => false),
    acknowledgeDeliveredEvents: vi.fn(async () => undefined),
  };
}

function createHost(
  sessionFactory: SessionFactory,
  mcp: ReturnType<typeof createFakeMcp> = createFakeMcp(),
  interaction?: Interaction,
) {
  return createSessionHost({
    logging,
    mcp: mcp as unknown as Mcp,
    introspection: createScope(),
    sessionFactory,
    basePrompt: 'test base prompt',
    interaction,
  });
}

describe('SessionHost', () => {
  it('retains passive observations across default-session replacement without detaching voice', async () => {
    const interaction = createInteraction();
    interaction.registerEndpoint(() => undefined);
    const sessions: FakeSession[] = [];
    let ready!: () => void;
    const starting = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const host = createHost(
      (params) => {
        const session = createFakeSession({
          hooks: params.hooks,
          start: sessions.length ? () => starting : undefined,
        });
        sessions.push(session);
        return session;
      },
      createFakeMcp(),
      interaction,
    );
    await host.start();
    const call = await host.attachRealtime({
      mode: 'realtime',
      namespace: 'voice',
      externalSessionId: 'call',
      signal: new AbortController().signal,
      model: { modelId: 'voice', contextSize: 32_000, inputCapabilities: {} },
    });
    sessions[0]!.status = 'terminated';
    call.record({
      type: 'user-transcript',
      eventId: 'during',
      timestamp: 'now',
      text: 'Keep going',
    });
    const replacing = sessions[0]!.hooks!.onTerminated!({
      sessionId: 'default',
      reason: 'fatal',
      pendingEvents: [],
    });
    await Promise.resolve();
    ready();
    await replacing;
    expect(
      sessions[1]!.recordRealtimeTranscript,
    ).toHaveBeenCalledExactlyOnceWith(call.id, {
      speaker: 'user',
      text: 'Keep going',
      timestamp: 'now',
    });
    expect(sessions[1]!.inbox.send).not.toHaveBeenCalled();
    expect(host.hasActiveRealtimeCall()).toBe(true);
    await host.close();
  });

  it.each(['before', 'while'] as const)(
    'joins Gemini deltas buffered during replacement and closes a call ended %s the replacement starts',
    async (detachTiming) => {
      const interaction = createInteraction();
      interaction.registerEndpoint(() => undefined);
      const sessions: FakeSession[] = [];
      let ready!: () => void;
      const starting = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const host = createHost(
        (params) => {
          const session = createFakeSession({
            hooks: params.hooks,
            start: sessions.length ? () => starting : undefined,
          });
          sessions.push(session);
          return session;
        },
        createFakeMcp(),
        interaction,
      );
      await host.start();
      const call = await host.attachRealtime({
        mode: 'realtime',
        namespace: 'voice',
        externalSessionId: 'call',
        signal: new AbortController().signal,
        model: { modelId: 'voice', contextSize: 32_000, inputCapabilities: {} },
      });
      sessions[0]!.status = 'terminated';
      for (let index = 0; index < 5_000; index++)
        call.record({
          type: 'user-transcript',
          eventId: `fragment-${index}`,
          timestamp: 'now',
          text: index % 2 ? 'lo' : ' hal',
          delta: true,
        });
      if (detachTiming === 'before') call.detach('ended');
      const replacing = sessions[0]!.hooks!.onTerminated!({
        sessionId: 'default',
        reason: 'fatal',
        pendingEvents: [],
      });
      await vi.waitFor(() => expect(sessions).toHaveLength(2));
      if (detachTiming === 'while') call.detach('ended');
      ready();
      await replacing;
      expect(
        sessions[1]!.recordRealtimeTranscript,
      ).toHaveBeenCalledExactlyOnceWith(call.id, {
        speaker: 'user',
        text: ' hallo'.repeat(2_500),
        timestamp: 'now',
        delta: true,
      });
      // The call ended during replacement; its transcript still closes.
      expect(
        sessions[1]!.closeRealtimeTranscript,
      ).toHaveBeenCalledExactlyOnceWith(call.id);
      expect(
        vi.mocked(sessions[1]!.recordRealtimeTranscript).mock
          .invocationCallOrder[0],
      ).toBeLessThan(
        vi.mocked(sessions[1]!.closeRealtimeTranscript).mock
          .invocationCallOrder[0]!,
      );
      await host.close();
    },
  );

  it('keeps attachment admission separate from execution quiescence and drain', async () => {
    const interaction = createInteraction();
    interaction.registerEndpoint(() => undefined);
    const session = createFakeSession({});
    const host = createHost(() => session, createFakeMcp(), interaction);
    await host.start();
    const request = {
      mode: 'realtime' as const,
      namespace: 'test',
      externalSessionId: 'call',
      signal: new AbortController().signal,
      model: { modelId: 'voice', contextSize: 32_000, inputCapabilities: {} },
    };
    const attachment = await host.attachRealtime(request);
    expect(host.hasActiveRealtimeCall()).toBe(true);
    expect(host.isQuiescent()).toBe(true);
    expect(session.acquireInteractionLease).not.toHaveBeenCalled();
    attachment.record({
      type: 'user-transcript',
      eventId: 'speech',
      timestamp: 'now',
      text: 'Hello',
    });
    expect(session.recordRealtimeTranscript).toHaveBeenCalledExactlyOnceWith(
      attachment.id,
      { speaker: 'user', text: 'Hello', timestamp: 'now' },
    );
    host.beginDrain();
    expect(() =>
      attachment.submit({
        eventId: 'work',
        intent: 'task',
        text: 'Continue working',
      }),
    ).not.toThrow();
    await expect(host.attachRealtime(request)).rejects.toBeInstanceOf(
      SessionHostDrainingError,
    );
    attachment.detach();
    expect(host.hasActiveRealtimeCall()).toBe(false);
    expect(interaction.requests()[0]?.state).toBe('accepted');
    await host.close();
  });

  it('keeps recording a hung-up call until the voice side detaches', async () => {
    const interaction = createInteraction();
    const endpoint = interaction.registerEndpoint(() => undefined);
    const session = createFakeSession({});
    const host = createHost(() => session, createFakeMcp(), interaction);
    await host.start();
    const attachment = await host.attachRealtime({
      mode: 'realtime',
      namespace: 'voice',
      externalSessionId: 'call',
      signal: new AbortController().signal,
      model: { modelId: 'voice', contextSize: 32_000, inputCapabilities: {} },
    });
    const final = {
      type: 'assistant-transcript' as const,
      eventId: 'final',
      timestamp: 'now',
      text: 'Goodbye',
    };
    expect(endpoint.endCall(attachment.id)).toBe('accepted');
    expect(interaction.activeCallId).toBeUndefined();
    expect(host.hasActiveRealtimeCall()).toBe(true);
    attachment.record(final);
    expect(session.recordRealtimeTranscript).toHaveBeenCalledExactlyOnceWith(
      attachment.id,
      { speaker: 'assistant', text: 'Goodbye', timestamp: 'now' },
    );
    expect(session.closeRealtimeTranscript).not.toHaveBeenCalled();
    attachment.detach();
    expect(session.closeRealtimeTranscript).toHaveBeenCalledExactlyOnceWith(
      attachment.id,
    );
    expect(host.hasActiveRealtimeCall()).toBe(false);
    expect(() => attachment.record(final)).toThrow('detached');
    await host.close();
  });

  it('starts only one default session when start is called repeatedly', async () => {
    const sessions: FakeSession[] = [];
    const host = createHost((params) => {
      const session = createFakeSession({ hooks: params.hooks });
      sessions.push(session);
      return session;
    });

    await Promise.all([host.start(), host.start()]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.start).toHaveBeenCalledOnce();
    await host.close();
  });

  it('cleans up and rejects startup when the default session cannot start', async () => {
    const startupError = new Error('extension failed to start');
    const session = createFakeSession({
      start: async () => {
        throw startupError;
      },
    });
    const host = createHost(() => session);

    await expect(host.start()).rejects.toBe(startupError);
    expect(session.close).toHaveBeenCalledOnce();
  });

  it('rejects startup when the default session terminates while starting', async () => {
    const session = createFakeSession({});
    session.start = vi.fn(async () => {
      session.status = 'terminated';
    });
    const host = createHost(() => session);

    await expect(host.start()).rejects.toThrow(
      'Default session terminated during startup',
    );
    expect(session.close).toHaveBeenCalledOnce();
  });

  it('retains pending events when replacement startup fails and retries later', async () => {
    const pendingEvent = {
      eventId: 'pending-retry',
      sourceEnv: 'test',
      urgency: SessionInboxUrgency.Default,
      context: {
        sourceEnv: 'test',
        metadata: {},
        content: [{ type: 'text' as const, text: 'retry me' }],
      },
    };
    const sessions: FakeSession[] = [];
    let attempt = 0;
    const host = createHost((params) => {
      attempt++;
      const session = createFakeSession({
        hooks: params.hooks,
        ...(attempt === 2 && {
          start: async () => {
            throw new Error('replacement startup failed');
          },
        }),
      });
      sessions.push(session);
      return session;
    });
    await host.start();

    const terminated = getSession(sessions, 0);
    terminated.status = 'terminated';
    await terminated.hooks?.onTerminated?.({
      sessionId: 'default',
      reason: 'fatal test error',
      pendingEvents: [pendingEvent],
    });

    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.close).toHaveBeenCalledOnce();

    await host.acquireInteractionLease({} as never);

    expect(sessions).toHaveLength(3);
    expect(sessions[2]?.restorePendingEvents).toHaveBeenCalledWith([
      pendingEvent,
    ]);
    await host.close();
  });

  it('replaces a terminated session and restores its pending events', async () => {
    const sessions: FakeSession[] = [];
    const host = createHost((params) => {
      const session = createFakeSession({ hooks: params.hooks });
      sessions.push(session);
      return session;
    });
    await host.start();

    const terminated = getSession(sessions, 0);
    terminated.status = 'terminated';
    const pendingEvent = {
      eventId: 'pending-1',
      sourceEnv: 'test',
      urgency: SessionInboxUrgency.Default,
      context: {
        sourceEnv: 'test',
        metadata: {},
        content: [{ type: 'text' as const, text: 'hello' }],
      },
    };

    await terminated.hooks?.onTerminated?.({
      sessionId: 'default',
      reason: 'fatal test error',
      pendingEvents: [pendingEvent],
    });

    expect(sessions).toHaveLength(2);
    const replacement = getSession(sessions, 1);
    expect(replacement.restorePendingEvents).toHaveBeenCalledWith([
      pendingEvent,
    ]);
    await host.close();
  });

  describe('quiescence and drain', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('is quiescent only while started and the default session is quiescent', async () => {
      const session = createFakeSession({});
      const host = createHost(() => session);

      expect(host.isQuiescent()).toBe(false);
      await host.start();
      expect(host.isQuiescent()).toBe(true);

      session.quiescent = false;
      expect(host.isQuiescent()).toBe(false);

      session.quiescent = true;
      await host.close();
      expect(host.isQuiescent()).toBe(false);
    });

    it('is not quiescent while the default session is terminated', async () => {
      const session = createFakeSession({});
      const host = createHost(() => session);
      await host.start();
      expect(host.isQuiescent()).toBe(true);

      // Interrupted mid-turn; no replacement yet. Delivered events must not
      // be ACKed in this window.
      session.status = 'terminated';
      expect(host.isQuiescent()).toBe(false);
      await host.close();
    });

    it('reports a leased default session', async () => {
      const session = createFakeSession({});
      const host = createHost(() => session);
      await host.start();

      expect(host.isInteractionLeased()).toBe(false);
      session.runtimeState = 'leased';
      expect(host.isInteractionLeased()).toBe(true);
      await host.close();
    });

    it('rejects new interaction leases while draining', async () => {
      const session = createFakeSession({});
      const host = createHost(() => session);
      await host.start();

      host.beginDrain();

      await expect(
        host.acquireInteractionLease({} as never),
      ).rejects.toBeInstanceOf(SessionHostDrainingError);
      expect(session.acquireInteractionLease).not.toHaveBeenCalled();
      await host.close();
    });

    it('flushes delivered events only when quiescent', async () => {
      vi.useFakeTimers();
      const session = createFakeSession({});
      const mcp = createFakeMcp();
      mcp.hasUnacknowledgedEvents.mockReturnValue(true);
      const host = createHost(() => session, mcp);
      await host.start();

      session.quiescent = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(mcp.acknowledgeDeliveredEvents).not.toHaveBeenCalled();

      session.quiescent = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mcp.acknowledgeDeliveredEvents).toHaveBeenCalledOnce();
      await host.close();
    });

    it('does not flush when nothing is unacknowledged', async () => {
      vi.useFakeTimers();
      const mcp = createFakeMcp();
      const host = createHost(() => createFakeSession({}), mcp);
      await host.start();

      await vi.advanceTimersByTimeAsync(3_000);
      expect(mcp.acknowledgeDeliveredEvents).not.toHaveBeenCalled();
      await host.close();
    });

    it('stops the flush poller on close', async () => {
      vi.useFakeTimers();
      const mcp = createFakeMcp();
      mcp.hasUnacknowledgedEvents.mockReturnValue(true);
      const host = createHost(() => createFakeSession({}), mcp);
      await host.start();
      await host.close();

      await vi.advanceTimersByTimeAsync(3_000);
      expect(mcp.acknowledgeDeliveredEvents).not.toHaveBeenCalled();
    });
  });
});
