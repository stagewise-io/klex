import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';
import type { RealtimeMediaNotification } from '@stagewise/mcp-extension-realtime-media';

import type { Mcp, McpRealtimeMediaNotificationListener } from '@/mcp';
import {
  createInteraction,
  type InteractionLeaseRequest,
  type RealtimeConversationAttachment,
} from '@/session/interaction';

import {
  createGPTLiveProcessorFactory,
  type GPTLiveWebSocket,
} from './gpt-live/gpt-live-session';
import { createRealtimeSessionCoordinator } from './session-coordinator';
import {
  createDeterministicEchoProcessorFactory,
  createDeterministicMediaTransportConnector,
  DETERMINISTIC_REALTIME_MODEL,
} from './test-support';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const logging = { child: () => logger } as unknown as RootLogger;

describe('PR 474 merge-risk reproductions', () => {
  it('R1: a second independent spoken task collapses into the first request and its answer is rejected as stale', () => {
    const bridge = createInteraction();
    const endpoint = bridge.registerEndpoint(() => undefined);
    const call = bridge.attach('call');
    // GPT-Live client delegations always arrive as intent=task without ids.
    const weather = call.submit({
      eventId: 'e1',
      intent: 'task',
      text: 'What is the weather in Berlin?',
    });
    const email = call.submit({
      eventId: 'e2',
      intent: 'task',
      text: 'Also email Anna that I am late.',
    });
    expect(email.requestId).toBe(weather.requestId);
    expect(email).toMatchObject({ revision: 2, intent: 'correction' });
    // Chat answers the weather question with the current revision...
    expect(
      endpoint.publish({
        callId: 'call',
        requestId: email.requestId,
        revision: 2,
        eventId: 'weather-result',
        kind: 'result',
        text: 'It is 4 degrees and raining.',
        delivery: 'when-idle',
      }),
    ).toBe('accepted');
    // ...and the second task's outcome can no longer be delivered.
    expect(
      endpoint.publish({
        callId: 'call',
        requestId: email.requestId,
        revision: 2,
        eventId: 'email-result',
        kind: 'result',
        text: 'Email to Anna sent.',
        delivery: 'when-idle',
      }),
    ).toBe('stale');
    // A result for the original revision is also stale.
    expect(
      endpoint.publish({
        callId: 'call',
        requestId: weather.requestId,
        revision: 1,
        eventId: 'weather-result-r1',
        kind: 'result',
        text: 'It is 4 degrees and raining.',
        delivery: 'when-idle',
      }),
    ).toBe('stale');
  });

  it('R2: unfinished requests from ended calls accumulate until no call can delegate (default capacity)', () => {
    const bridge = createInteraction();
    const endpoint = bridge.registerEndpoint(() => undefined);
    for (let index = 0; index < 256; index++) {
      const call = bridge.attach(`call-${index}`);
      const request = call.submit({
        eventId: 'ask',
        intent: 'task',
        text: 'Book a table',
      });
      // Chat asks a clarification; the caller hangs up before answering.
      endpoint.publish({
        callId: call.id,
        requestId: request.requestId,
        revision: 1,
        eventId: 'clarify',
        kind: 'clarification',
        text: 'For how many people?',
        delivery: 'when-idle',
      });
      call.detach('caller-hung-up');
    }
    const next = bridge.attach('fresh-call');
    expect(() =>
      next.submit({ eventId: 'ask', intent: 'task', text: 'What time is it?' }),
    ).toThrow('Request capacity reached');
    expect(
      bridge
        .requests()
        .filter((request) => request.state === 'waiting-for-clarification'),
    ).toHaveLength(256);
  });

  it('R3: one late GPT-Live append acknowledgement (>5 s) fails delivery', async () => {
    vi.useFakeTimers();
    try {
      class FakeSocket extends EventEmitter implements GPTLiveWebSocket {
        readyState = 0;
        sent: string[] = [];
        close = vi.fn(() => {
          this.readyState = 3;
        });
        terminate = vi.fn(() => {
          this.readyState = 3;
        });
        send(data: string): void {
          this.sent.push(data);
        }
      }
      const socket = new FakeSocket();
      const factory = createGPTLiveProcessorFactory({
        logging,
        config: {
          modelId: 'gpt-live-1',
          apiKey: 'test',
          baseUrl: 'https://example.test/v1',
        },
        connect: () => socket,
        startupTimeoutMs: 1000,
      });
      const creating = factory.create({
        namespace: 'test',
        sessionId: 'call',
        signal: new AbortController().signal,
        context: {
          instructions: 'Voice',
          messages: [],
          tools: [],
          model: DETERMINISTIC_REALTIME_MODEL,
          historyRevision: 0,
          updateWatermark: 0,
        },
      });
      socket.readyState = 1;
      socket.emit('open');
      socket.emit(
        'message',
        Buffer.from(
          JSON.stringify({ type: 'session.started', session: { id: 's' } }),
        ),
      );
      const session = await creating;
      const sending = session.sendDelivery!({
        callId: 'call',
        eventId: 'answer',
        sequence: 1,
        kind: 'result',
        text: 'The train leaves at noon.',
        delivery: 'when-idle',
      });
      const outcome = sending.then(
        () => 'resolved',
        (error: Error) => error.message,
      );
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await outcome).toBe('Live append acknowledgement timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('R3: the coordinator turns any delivery rejection into a hangup', async () => {
    const h = coordinatorHarness();
    await h.coordinator.start();
    await h.offer('2026-08-01T19:00:00Z');
    const processor = await h.processors.nextProcessor();
    vi.spyOn(processor, 'sendDelivery').mockRejectedValue(
      new Error('Live append acknowledgement timeout'),
    );
    await vi.waitFor(() => expect(h.accept).toHaveBeenCalledOnce());
    await processor.emit({
      type: 'tool-call',
      eventId: 'ask',
      request: {
        executionId: 'ask',
        name: 'think',
        input: { intent: 'task', text: 'When does my train leave?' },
      },
    });
    await vi.waitFor(() => expect(h.interaction.requests()).toHaveLength(1));
    const request = h.interaction.requests()[0]!;
    h.endpoint.publish({
      callId: request.callId,
      requestId: request.requestId,
      revision: 1,
      eventId: 'progress',
      kind: 'progress',
      text: 'Still checking the timetable.',
      delivery: 'silent',
    });
    await vi.waitFor(() => expect(h.end).toHaveBeenCalledOnce());
    expect(h.coordinator.getActiveSessionCount()).toBe(0);
    await h.coordinator.close();
  });

  it('R4: a briefing that uses its full budget leaves 3 s for provider startup; a 3.5 s startup drops the call unanswered', async () => {
    let now = Date.parse('2026-08-01T18:00:00Z');
    const h = coordinatorHarness({
      now: () => now,
      bootstrap: async (request) => {
        // Briefing times out exactly at its deadline and falls back.
        now += request.deadline! - Date.now();
        return {
          context: {
            instructions: 'Fallback briefing',
            messages: [],
            tools: [],
            model: DETERMINISTIC_REALTIME_MODEL,
            historyRevision: 0,
            updateWatermark: 0,
          },
          commit: vi.fn(),
          rollback: vi.fn(),
        };
      },
    });
    const create = h.processors.create.bind(h.processors);
    vi.spyOn(h.processors, 'create').mockImplementation(async (options) => {
      now += 3_500;
      return create(options);
    });
    await h.coordinator.start();
    // Klex Cloud's default offer window is 15 s (CHAT_CALLS_OFFER_MS).
    await h.offer('2026-08-01T18:00:15Z');
    await vi.waitFor(() => expect(h.reject).toHaveBeenCalledOnce());
    expect(h.accept).not.toHaveBeenCalled();
    await h.coordinator.close();
  });
});

function coordinatorHarness(
  options: {
    now?: () => number;
    bootstrap?: (
      request: InteractionLeaseRequest,
    ) => ReturnType<RealtimeConversationAttachment['bootstrap']>;
  } = {},
) {
  const interaction = createInteraction();
  const endpoint = interaction.registerEndpoint(() => undefined);
  let notification: McpRealtimeMediaNotificationListener;
  const reject = vi.fn(async () => undefined);
  const end = vi.fn(async () => undefined);
  const accept = vi.fn(async () => ({
    transport: {
      kind: 'livekit-room',
      descriptor: { profile: 'livekit-room', url: 'wss://x', token: 't' },
    },
  }));
  const mcp = {
    onPushNotification: () => () => undefined,
    onRealtimeMediaNotification: (
      listener: McpRealtimeMediaNotificationListener,
    ) => {
      notification = listener;
      return () => undefined;
    },
    onRealtimeMediaAvailability: () => () => undefined,
    acceptRealtimeMediaSession: accept,
    rejectRealtimeMediaSession: reject,
    endRealtimeMediaSession: end,
    realtimeMediaVideoNegotiated: () => false,
  } as unknown as Mcp;
  const host = {
    acquireInteractionLease: vi.fn(),
    attachRealtime: vi.fn(async (request: InteractionLeaseRequest) => ({
      ...interaction.attach('call'),
      bootstrap: () =>
        options.bootstrap?.(request) ??
        Promise.resolve({
          context: {
            instructions: 'Voice',
            messages: [],
            tools: [],
            model: DETERMINISTIC_REALTIME_MODEL,
            historyRevision: 0,
            updateWatermark: 0,
          },
          commit: vi.fn(),
          rollback: vi.fn(),
        }),
      record: () => undefined,
    })),
  };
  const processors = createDeterministicEchoProcessorFactory();
  const coordinator = createRealtimeSessionCoordinator({
    logging,
    mcp,
    mediaTransportConnector: createDeterministicMediaTransportConnector(),
    processorFactory: processors,
    conversationHost: host,
    model: DETERMINISTIC_REALTIME_MODEL,
    now: options.now ?? (() => Date.parse('2026-08-01T18:00:00Z')),
  });
  const offer = (expiresAt: string) =>
    notification!({
      namespace: 'voice',
      notification: {
        jsonrpc: '2.0',
        method: 'io.stagewise/realtime-media/session-offered',
        params: { sessionId: 'call', expiresAt },
      } as RealtimeMediaNotification,
    });
  return {
    coordinator,
    interaction,
    endpoint,
    processors,
    reject,
    end,
    accept,
    offer,
  };
}
