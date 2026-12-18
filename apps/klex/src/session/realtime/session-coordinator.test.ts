import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';
import type { RealtimeMediaNotification } from '@stagewise/mcp-extension-realtime-media';

import type {
  Mcp,
  McpPushNotification,
  McpPushNotificationListener,
  McpRealtimeMediaAvailabilityListener,
  McpRealtimeMediaNotificationListener,
} from '@/mcp';
import {
  createInteraction,
  guardRecording,
  type InteractionLeaseRequest,
  type RealtimeCommitEvent,
  type RealtimeConversationAttachment,
} from '@/session/interaction';

import type { RealtimeModelEvent } from './model-session';
import { createRealtimeSessionCoordinator } from './session-coordinator';
import {
  createDeterministicEchoProcessorFactory,
  createDeterministicMediaTransportConnector,
  DETERMINISTIC_REALTIME_MODEL,
} from './test-support';

const logging = {
  child: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
} as unknown as RootLogger;
function setup(
  options: {
    bootstrap?: RealtimeConversationAttachment['bootstrap'];
    accept?: () => Promise<unknown>;
    now?: () => number;
    video?: boolean;
    waitForPickup?: boolean;
    proactiveOpeningGraceMs?: number;
    proactivePickupTimeoutMs?: number;
  } = {},
) {
  const interaction = createInteraction();
  const accepted = vi.fn();
  const endpoint = interaction.registerEndpoint(accepted);
  const records: RealtimeCommitEvent[] = [];
  let notification: McpRealtimeMediaNotificationListener;
  let availability: McpRealtimeMediaAvailabilityListener;
  let push: McpPushNotificationListener;
  const unsubscribePush = vi.fn();
  const reject = vi.fn(async () => undefined);
  const end = vi.fn(async () => undefined);
  const accept = vi.fn(
    options.accept ??
      (async () => ({
        transport: {
          kind: 'livekit-room',
          descriptor: {
            profile: 'livekit-room',
            url: 'wss://example.test',
            token: 'test',
          },
        },
      })),
  );
  const mcp = {
    onPushNotification: (listener: McpPushNotificationListener) => {
      push = listener;
      return unsubscribePush;
    },
    onRealtimeMediaNotification: (
      listener: McpRealtimeMediaNotificationListener,
    ) => {
      notification = listener;
      return () => undefined;
    },
    onRealtimeMediaAvailability: (
      listener: McpRealtimeMediaAvailabilityListener,
    ) => {
      availability = listener;
      return () => undefined;
    },
    acceptRealtimeMediaSession: accept,
    rejectRealtimeMediaSession: reject,
    endRealtimeMediaSession: end,
    realtimeMediaVideoNegotiated: () => options.video ?? false,
  } as unknown as Mcp;
  const bootstrap = vi.fn(
    options.bootstrap ??
      (async () => ({
        context: {
          instructions: 'Voice identity',
          startupUserGreeting: 'Hallo',
          messages: [],
          tools: [],
          model: DETERMINISTIC_REALTIME_MODEL,
          historyRevision: 0,
          updateWatermark: 0,
        },
        commit: vi.fn(),
        rollback: vi.fn(),
      })),
  );
  const host = {
    acquireInteractionLease: vi.fn(async () => {
      throw new Error('Exclusive execution forbidden');
    }),
    attachRealtime: vi.fn(async (_request: InteractionLeaseRequest) => {
      const attachment = interaction.attach('call');
      const recording = guardRecording(attachment, (event) => {
        records.push(event);
      });
      return {
        ...attachment,
        bootstrap,
        record: recording.record,
        detach: recording.detach,
      };
    }),
  };
  const connector = createDeterministicMediaTransportConnector();
  if (options.waitForPickup) {
    const connect = connector.connect.bind(connector);
    vi.spyOn(connector, 'connect').mockImplementation(async (...args) => {
      const transport = await connect(...args);
      await transport.audioSources[Symbol.asyncIterator]().next();
      return transport;
    });
  }
  const processors = createDeterministicEchoProcessorFactory();
  const vision = {
    run: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  const createVision = vi.fn(() => vision);
  const coordinator = createRealtimeSessionCoordinator({
    createVision,
    proactiveOpeningGraceMs: options.proactiveOpeningGraceMs,
    proactivePickupTimeoutMs: options.proactivePickupTimeoutMs,
    logging,
    mcp,
    mediaTransportConnector: connector,
    processorFactory: processors,
    conversationHost: host,
    model: DETERMINISTIC_REALTIME_MODEL,
    now: options.now ?? (() => Date.parse('2026-08-01T18:00:00Z')),
  });
  const notify = (
    method: 'session-offered' | 'session-ended',
    context?: unknown,
    expiresAt = '2026-08-01T19:00:00Z',
  ) =>
    notification!({
      namespace: 'voice',
      notification: {
        jsonrpc: '2.0',
        method: `io.stagewise/realtime-media/${method}`,
        params: {
          sessionId: 'call',
          expiresAt,
          ...(context === undefined ? {} : { context }),
        },
      } as RealtimeMediaNotification,
    });
  const stop = async () => {
    await notify('session-ended');
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    await coordinator.close();
  };
  return {
    coordinator,
    vision,
    createVision,
    push: (event: McpPushNotification) => push!(event),
    unsubscribePush,
    connector,
    processors,
    host,
    interaction,
    endpoint,
    accepted,
    records,
    reject,
    end,
    accept,
    bootstrap,
    notify,
    stop,
    unavailable: () => availability!({ namespace: 'voice', available: false }),
  };
}
afterEach(() => vi.useRealTimers());

describe('realtime attachment coordinator', () => {
  const outboundContext = {
    metadata: {
      direction: 'outbound',
      initiatedBy: 'agent',
      callee: 'test-user',
      reason: 'Discuss the requested project update',
    },
  };

  async function outbound(context = outboundContext) {
    vi.useFakeTimers();
    const h = setup({ waitForPickup: true });
    await h.coordinator.start();
    await h.notify('session-offered', context);
    const processor = await h.processors.nextProcessor();
    const transport = await h.connector.nextTransport();
    await vi.advanceTimersByTimeAsync(0);
    return { ...h, processor, transport };
  }

  it('waits for pickup then exactly the opening grace, preserving call metadata', async () => {
    const h = await outbound();
    expect(h.host.attachRealtime.mock.calls[0]?.[0].externalContext).toEqual(
      outboundContext,
    );
    expect(h.processor.context.startupUserGreeting).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.processor.receivedUpdates).toHaveLength(0);
    await h.transport.addSource('callee');
    await vi.advanceTimersByTimeAsync(2499);
    expect(h.processor.receivedUpdates).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.processor.receivedUpdates).toEqual([
      expect.objectContaining({ requestResponse: true, modelText: 'Hallo' }),
    ]);
    await h.coordinator.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['when-idle', 'interrupt'] as const)(
    'holds %s Chat delivery until the proactive opening finishes',
    async (delivery) => {
      const h = await outbound();
      const opening = Promise.withResolvers<void>();
      const sendUpdate = h.processor.sendUpdate.bind(h.processor);
      vi.spyOn(h.processor, 'sendUpdate').mockImplementation(async (update) => {
        await sendUpdate(update);
        await opening.promise;
      });
      const sendDelivery = vi.spyOn(h.processor, 'sendDelivery');
      const publish = (eventId: string) =>
        h.endpoint.publish({
          callId: 'call',
          eventId,
          kind: 'context',
          text: 'The project update is ready.',
          delivery,
        });
      expect(publish('before-pickup')).toBe('accepted');
      await vi.advanceTimersByTimeAsync(1000);
      expect(sendDelivery).not.toHaveBeenCalled();
      await h.transport.addSource('callee');
      expect(publish('during-grace')).toBe('accepted');
      await vi.advanceTimersByTimeAsync(2499);
      expect(sendDelivery).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.processor.receivedUpdates).toHaveLength(1);
      expect(h.processor.receivedUpdates[0]?.event.context.content).toEqual([
        {
          type: 'text',
          text: 'The callee picked up and has not spoken yet. Greet them briefly in the briefing language and explain why you called.',
        },
      ]);
      expect(sendDelivery).not.toHaveBeenCalled();
      opening.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(sendDelivery).toHaveBeenCalledTimes(2);
      await h.coordinator.close();
    },
  );

  it.each(['speech-started', 'user-transcript'] as const)(
    'holds queued Chat delivery when %s arrives during the proactive opening send',
    async (type) => {
      const h = await outbound();
      const opening = Promise.withResolvers<void>();
      const sendUpdate = h.processor.sendUpdate.bind(h.processor);
      const openingSend = vi
        .spyOn(h.processor, 'sendUpdate')
        .mockImplementationOnce(async (update) => {
          await opening.promise;
          await sendUpdate(update);
        });
      const sendDelivery = vi.spyOn(h.processor, 'sendDelivery');
      expect(
        h.endpoint.publish({
          callId: 'call',
          eventId: 'queued',
          kind: 'context',
          text: 'The project update is ready.',
          delivery: 'when-idle',
        }),
      ).toBe('accepted');
      await h.transport.addSource('callee');
      await vi.advanceTimersByTimeAsync(2500);
      expect(openingSend).toHaveBeenCalledOnce();
      expect(h.processor.receivedUpdates).toHaveLength(0);
      await h.processor.emit(
        type === 'speech-started'
          ? { type }
          : { type, eventId: 'hello', text: 'Hello' },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(sendDelivery).not.toHaveBeenCalled();
      opening.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(sendDelivery).toHaveBeenCalledOnce();
      expect(h.processor.receivedUpdates[0]).toEqual(
        expect.objectContaining({ requestResponse: true, modelText: 'Hallo' }),
      );
      await h.coordinator.close();
    },
  );

  it.each(['speech-started', 'user-transcript'] as const)(
    'releases queued Chat delivery when %s cancels the opening',
    async (type) => {
      const h = await outbound();
      const sendDelivery = vi.spyOn(h.processor, 'sendDelivery');
      expect(
        h.endpoint.publish({
          callId: 'call',
          eventId: 'queued',
          kind: 'context',
          text: 'The project update is ready.',
          delivery: 'when-idle',
        }),
      ).toBe('accepted');
      await h.transport.addSource('callee');
      await vi.advanceTimersByTimeAsync(100);
      expect(sendDelivery).not.toHaveBeenCalled();
      await h.processor.emit(
        type === 'speech-started'
          ? { type }
          : { type, eventId: 'hello', text: 'Hello' },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(sendDelivery).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5000);
      expect(h.processor.receivedUpdates).toHaveLength(1);
      await h.coordinator.close();
    },
  );

  it.each<RealtimeModelEvent>([
    { type: 'speech-started' },
    { type: 'user-transcript', eventId: 'hi', text: 'Hi' },
    {
      type: 'approximate-transcript-group',
      eventId: 'hi',
      speaker: 'user',
      text: 'Hi',
      startMs: 0,
      endMs: 100,
    },
  ])('cancels the synthetic opening on $type', async (event) => {
    const h = await outbound();
    await h.transport.addSource('callee');
    await vi.advanceTimersByTimeAsync(100);
    await h.processor.emit(event);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.processor.receivedUpdates).toHaveLength(0);
    await h.coordinator.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses pickup fallback for a muted callee and recognizes initiatedBy alone', async () => {
    const h = await outbound({
      metadata: { ...outboundContext.metadata, direction: 'unspecified' },
    });
    await vi.advanceTimersByTimeAsync(4499);
    expect(h.processor.receivedUpdates).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.processor.receivedUpdates).toHaveLength(1);
    await h.coordinator.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['pickup', 'grace'] as const)(
    'clears pending %s timers on close',
    async (phase) => {
      const h = await outbound();
      if (phase === 'grace') {
        await h.transport.addSource('callee');
        await vi.advanceTimersByTimeAsync(0);
      }
      await h.coordinator.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(h.processor.receivedUpdates).toHaveLength(0);
    },
  );

  it('forwards passive MCP context while waiting for pickup', async () => {
    const h = await outbound();
    await h.push({
      namespace: 'voice',
      event: {
        eventId: 'waiting',
        sourceId: 'room',
        type: 'update',
        createdAt: '2026-08-01T18:00:01Z',
        content: [],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.processor.receivedUpdates).toEqual([
      expect.objectContaining({
        eventId: 'voice:waiting',
        requestResponse: false,
      }),
    ]);
    await vi.advanceTimersByTimeAsync(4500);
    expect(h.processor.receivedUpdates[1]?.requestResponse).toBe(true);
    await h.coordinator.close();
  });

  it('opens inbound calls immediately even without an audio source', async () => {
    vi.useFakeTimers();
    const h = setup({ waitForPickup: true });
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await h.connector.nextTransport();
    await vi.advanceTimersByTimeAsync(0);
    expect(processor.context.startupUserGreeting).toBe('Hallo');
    expect(processor.receivedUpdates).toEqual([
      expect.objectContaining({
        sequence: 0,
        modelText: 'Hallo',
        requestResponse: true,
      }),
    ]);
    await h.coordinator.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles an already available audio source with an injected grace', async () => {
    vi.useFakeTimers();
    const h = setup({
      proactiveOpeningGraceMs: 10,
      proactivePickupTimeoutMs: 20,
    });
    await h.coordinator.start();
    await h.notify('session-offered', { metadata: { direction: 'outbound' } });
    const processor = await h.processors.nextProcessor();
    await h.connector.nextTransport();
    await vi.advanceTimersByTimeAsync(9);
    expect(processor.receivedUpdates).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(processor.receivedUpdates).toHaveLength(1);
    await h.coordinator.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['pickup', 'grace'] as const)(
    'cancels %s when the remote call ends',
    async (phase) => {
      const h = await outbound();
      if (phase === 'grace') await h.transport.addSource('callee');
      await vi.advanceTimersByTimeAsync(0);
      await h.notify('session-ended');
      await vi.advanceTimersByTimeAsync(5000);
      expect(h.processor.receivedUpdates).toHaveLength(0);
      expect(h.coordinator.getActiveSessionCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await h.coordinator.close();
    },
  );

  it('creates and closes negotiated video and accepts maximum-length delegation without a frame', async () => {
    const h = setup({ video: true });
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() => expect(h.vision.run).toHaveBeenCalledOnce());
    expect(h.createVision).toHaveBeenCalledOnce();
    await processor.emit({
      type: 'tool-call',
      eventId: 'long',
      request: {
        executionId: 'long',
        name: 'act',
        input: { intent: 'task', text: 'x'.repeat(16_000) },
      },
    });
    await vi.waitFor(() => expect(h.accepted).toHaveBeenCalledOnce());
    expect(h.interaction.requests()[0]?.text.length).toBe(16_000);
    await h.stop();
    expect(h.vision.close).toHaveBeenCalledOnce();
  });

  it('triggers opening speech without submitting synthetic speech as work', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() =>
      expect(
        processor.receivedUpdates.some(
          (update) =>
            update.event.context.metadata.kind === 'realtime-session-started',
        ),
      ).toBe(true),
    );
    const start = processor.receivedUpdates.find(
      (update) =>
        update.event.context.metadata.kind === 'realtime-session-started',
    );
    expect(start?.requestResponse).toBe(true);
    expect(start?.modelText).toBe('Hallo');
    expect(h.accepted).not.toHaveBeenCalled();
    await h.stop();
  });

  it('mirrors every call-host event as passive context, without delegating work or waiting for delivery', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    const event = (
      namespace: string,
      eventId: string,
    ): McpPushNotification => ({
      namespace,
      event: {
        eventId,
        sourceId: 'another-channel',
        type: 'participant.changed',
        createdAt: '2026-08-01T18:00:01Z',
        content: [{ type: 'text', text: 'Maya joined' }],
        data: { participants: ['Maya'], sessionId: 'different-call' },
      },
    });
    await h.push(event('other-server', 'ignore'));
    await h.push(event('voice', 'participant'));
    await h.push(event('voice', 'participant'));
    await h.push({
      ...event('voice', 'semantic'),
      occurrence: {
        eventId: 'semantic',
        name: 'room.updated',
        timestamp: '2026-08-01T18:00:02Z',
        data: { title: 'Planning' },
      },
    });
    await vi.waitFor(() =>
      expect(
        processor.receivedUpdates.filter((u) => u.event.sourceEnv === 'voice'),
      ).toHaveLength(2),
    );
    const updates = processor.receivedUpdates.filter(
      (u) => u.event.sourceEnv === 'voice',
    );
    expect(updates.every((u) => !u.requestResponse)).toBe(true);
    expect(JSON.stringify(updates)).toContain('Maya joined');
    expect(JSON.stringify(updates)).toContain('different-call');
    expect(JSON.stringify(updates)).toContain('room.updated');
    expect(h.accepted).not.toHaveBeenCalled();
    const blocked = Promise.withResolvers<void>();
    const send = vi
      .spyOn(processor, 'sendUpdate')
      .mockImplementation(async () => blocked.promise);
    await h.push(event('voice', 'slow'));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await h.push(event('voice', 'behind-slow'));
    blocked.resolve();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await h.stop();
    expect(h.unsubscribePush).toHaveBeenCalledOnce();
    await h.push(event('voice', 'after-close'));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('bounds large events and isolates provider failure from MCP ingestion', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    const event: McpPushNotification = {
      namespace: 'voice',
      event: {
        eventId: 'large',
        sourceId: 'room',
        type: 'update',
        createdAt: '2026-08-01T18:00:01Z',
        content: [{ type: 'text', text: 'x'.repeat(40_000) }],
      },
    };
    await h.push(event);
    await vi.waitFor(() =>
      expect(
        processor.receivedUpdates.some((u) => u.eventId === 'voice:large'),
      ).toBe(true),
    );
    const update = processor.receivedUpdates.find(
      (u) => u.eventId === 'voice:large',
    )!;
    expect(JSON.stringify(update)).toContain('[Event truncated');
    expect(JSON.stringify(update).length).toBeLessThan(33_000);
    vi.spyOn(processor, 'sendUpdate').mockRejectedValue(
      new Error('Provider unavailable'),
    );
    expect(() =>
      h.push({ ...event, event: { ...event.event, eventId: 'fail-1' } }),
    ).not.toThrow();
    await vi.waitFor(() => expect(processor.sendUpdate).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    // One failed passive event keeps the call; repeated failures end it.
    expect(h.coordinator.getActiveSessionCount()).toBe(1);
    h.push({ ...event, event: { ...event.event, eventId: 'fail-2' } });
    h.push({ ...event, event: { ...event.event, eventId: 'fail-3' } });
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.accepted).not.toHaveBeenCalled();
    await h.coordinator.close();
  });

  it('ends voice on context overflow without blocking MCP ingestion', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    const blocked = Promise.withResolvers<void>();
    const send = vi
      .spyOn(processor, 'sendUpdate')
      .mockImplementation(() => blocked.promise);
    const push = (id: number) =>
      h.push({
        namespace: 'voice',
        event: {
          eventId: `burst-${id}`,
          sourceId: 'room',
          type: 'update',
          createdAt: '2026-08-01T18:00:01Z',
          content: [],
        },
      });
    push(0);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    for (let index = 1; index <= 257; index++) push(index);
    blocked.resolve();
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.accepted).not.toHaveBeenCalled();
    await h.coordinator.close();
  });

  it('delivers the opening greeting before buffered call-host context', async () => {
    const gate = Promise.withResolvers<unknown>();
    const h = setup({ accept: () => gate.promise });
    await h.coordinator.start();
    await h.notify('session-offered');
    await h.push({
      namespace: 'voice',
      event: {
        eventId: 'during-setup',
        sourceId: 'room',
        type: 'roster',
        createdAt: '2026-08-01T18:00:01Z',
        content: [{ type: 'text', text: 'Initial roster' }],
      },
    });
    gate.resolve({
      transport: {
        kind: 'livekit-room',
        descriptor: {
          profile: 'livekit-room',
          url: 'wss://example.test',
          token: 'test',
        },
      },
    });
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() =>
      expect(
        processor.receivedUpdates.some(
          (u) => u.eventId === 'voice:during-setup',
        ),
      ).toBe(true),
    );
    expect(processor.receivedUpdates[0]?.event.context.metadata.kind).toBe(
      'realtime-session-started',
    );
    expect(processor.receivedUpdates[0]?.requestResponse).toBe(true);
    expect(processor.receivedUpdates[1]?.eventId).toBe('voice:during-setup');
    expect(processor.receivedUpdates[1]?.requestResponse).toBe(false);
    await h.stop();
  });

  it('delegates without waiting for execution, keeps follow-up work separate and rejects direct tools', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    for (const [id, name, text] of [
      ['one', 'act', 'Find a train'],
      ['two', 'act', 'Thursday instead'],
      ['forbidden', 'deleteFiles', 'Delete files'],
    ]) {
      await processor.emit({
        type: 'tool-call',
        eventId: id!,
        request: {
          executionId: id!,
          name: name!,
          input: { intent: 'task', text },
        },
      });
    }
    await vi.waitFor(() =>
      expect(processor.receivedToolResults).toHaveLength(3),
    );
    expect(h.accepted).toHaveBeenCalledTimes(2);
    expect(h.interaction.requests()).toHaveLength(2);
    expect(processor.receivedToolResults[2]?.status).toBe('error');
    expect(h.host.acquireInteractionLease).not.toHaveBeenCalled();
    await h.stop();
    expect(h.interaction.requests()[0]?.state).toBe('accepted');
  });

  it('deduplicates action admission and delivers only current-revision facts', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    const event = {
      type: 'tool-call' as const,
      eventId: 'task',
      request: {
        executionId: 'task',
        name: 'act',
        input: { intent: 'task', text: 'Look up time' },
      },
    };
    await processor.emit(event);
    await processor.emit(event);
    await vi.waitFor(() => expect(h.accepted).toHaveBeenCalledTimes(1));
    const request = h.interaction.requests()[0]!;
    expect(
      h.endpoint.publish({
        callId: request.callId,
        requestId: request.requestId,
        revision: request.revision,
        eventId: 'done',
        kind: 'result',
        text: 'Noon',
        delivery: 'when-idle',
      }),
    ).toBe('accepted');
    await vi.waitFor(() =>
      expect(
        processor.receivedUpdates.some(
          (item) =>
            item.event.context.metadata.kind === 'voice-facts' &&
            JSON.parse(item.modelText ?? '{}').facts === 'Noon',
        ),
      ).toBe(true),
    );
    await h.stop();
  });

  it('hangs up remotely when the execution endpoint ends the call', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    await h.processors.nextProcessor();
    await vi.waitFor(() => expect(h.accept).toHaveBeenCalledOnce());
    expect(h.endpoint.endCall('wrong')).toBe('detached');
    expect(h.endpoint.endCall('call')).toBe('accepted');
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.end).toHaveBeenCalledOnce();
    await h.coordinator.close();
  });

  it('drains final transcripts and lifecycle without creating work', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await processor.emit({
      type: 'user-transcript',
      eventId: 'speech',
      text: 'Hello',
    });
    processor.emitOnClose({
      type: 'assistant-transcript',
      eventId: 'final',
      text: 'Goodbye',
    });
    await h.stop();
    expect(h.records.map((event) => event.type)).toEqual([
      'session-started',
      'user-transcript',
      'assistant-transcript',
      'session-ended',
    ]);
    expect(h.accepted).not.toHaveBeenCalled();
    expect(h.end).not.toHaveBeenCalled();
  });

  it('keeps the delta flag of provider transcript fragments', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await processor.emit({
      type: 'user-transcript',
      eventId: 'fragment',
      text: ' gena',
      delta: true,
    });
    await vi.waitFor(() => expect(h.records).toHaveLength(2));
    expect(h.records[1]).toMatchObject({ text: ' gena', delta: true });
    await h.stop();
  });

  it('records the final transcript and end marker after the agent hangs up', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() => expect(h.accept).toHaveBeenCalledOnce());
    await processor.emit({
      type: 'user-transcript',
      eventId: 'bye',
      text: 'Thanks, bye',
    });
    processor.emitOnClose({
      type: 'assistant-transcript',
      eventId: 'final',
      text: 'Goodbye',
    });
    await vi.waitFor(() => expect(h.records).toHaveLength(2));
    expect(h.endpoint.endCall('call')).toBe('accepted');
    expect(h.interaction.activeCallId).toBeUndefined();
    expect(() => h.interaction.attach('next')).toThrow('already active');
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.records.map((event) => event.type)).toEqual([
      'session-started',
      'user-transcript',
      'assistant-transcript',
      'session-ended',
    ]);
    expect(h.end).toHaveBeenCalledOnce();
    await h.coordinator.close();
  });

  it('records the final transcript when Chat publishes during a remote hangup', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() => expect(h.accept).toHaveBeenCalledOnce());
    await processor.emit({
      type: 'tool-call',
      eventId: 'task',
      request: {
        executionId: 'task',
        name: 'act',
        input: { intent: 'task', text: 'Look up the time' },
      },
    });
    await vi.waitFor(() => expect(h.accepted).toHaveBeenCalledOnce());
    const request = h.interaction.requests()[0]!;
    processor.emitOnClose({
      type: 'assistant-transcript',
      eventId: 'final',
      text: 'Goodbye',
    });
    const ended = h.notify('session-ended');
    h.endpoint.publish({
      callId: request.callId,
      requestId: request.requestId,
      revision: request.revision,
      eventId: 'late',
      kind: 'progress',
      text: 'Still checking',
      delivery: 'silent',
    });
    await ended;
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.records.map((event) => event.type)).toEqual([
      'session-started',
      'assistant-transcript',
      'session-ended',
    ]);
    await h.coordinator.close();
  });

  it('keeps recording long calls and deduplicates recent transcript ids', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() => expect(h.accept).toHaveBeenCalledOnce());
    for (let index = 0; index <= 4096; index++)
      await processor.emit({
        type: 'user-transcript',
        eventId: `speech-${index}`,
        text: 'More',
      });
    await processor.emit({
      type: 'user-transcript',
      eventId: 'speech-4096',
      text: 'More',
    });
    processor.emitOnClose({
      type: 'assistant-transcript',
      eventId: 'final',
      text: 'Goodbye',
    });
    await h.stop();
    expect(h.records).toHaveLength(4100);
    expect(h.records.at(-1)?.type).toBe('session-ended');
    expect(h.records.at(-1)).not.toHaveProperty('reason');
  });

  it('rejects late delegation during close and admits a fresh call afterwards', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() => expect(h.accept).toHaveBeenCalledOnce());
    processor.emitOnClose({
      type: 'tool-call',
      eventId: 'late-hangup',
      request: {
        executionId: 'late-hangup',
        name: 'act',
        input: { intent: 'task', text: 'Say goodbye and hang up' },
      },
    });
    await h.notify('session-ended');
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.accepted).not.toHaveBeenCalled();
    expect(processor.receivedToolResults).toContainEqual(
      expect.objectContaining({ status: 'error', retryable: false }),
    );
    await h.notify('session-offered');
    const next = await h.processors.nextProcessor();
    expect(next).not.toBe(processor);
    expect(next.receivedToolResults).toEqual([]);
    await h.stop();
  });

  it('preserves media backpressure and closes endpoints once', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const transport = await h.connector.nextTransport();
    const processor = await h.processors.nextProcessor();
    const frame = {
      encoding: 'pcm-s16le' as const,
      sampleRateHz: 16000,
      channels: 1 as const,
      sequence: 1,
      timestampUs: 20000,
      data: new Uint8Array([1, 0]),
    };
    await transport.inject(frame);
    await expect(transport.receiveSent()).resolves.toEqual(frame);
    await h.coordinator.close();
    await h.coordinator.close();
    expect(processor.closeCount).toBe(1);
    expect(transport.closeCount).toBe(1);
    expect(h.end).toHaveBeenCalledOnce();
  });

  it.each(['expired', 'invalid', 'draining'] as const)(
    'rejects %s offers before media acceptance',
    async (reason) => {
      const h = setup();
      if (reason === 'draining') h.interaction.beginDrain();
      await h.coordinator.start();
      await h.notify(
        'session-offered',
        reason === 'invalid' ? { text: 'x'.repeat(20000) } : undefined,
        reason === 'expired' ? '2026-08-01T17:00:00Z' : undefined,
      );
      await vi.waitFor(() =>
        expect(h.coordinator.getActiveSessionCount()).toBe(0),
      );
      expect(h.reject).toHaveBeenCalledOnce();
      expect(h.accept).not.toHaveBeenCalled();
      await h.coordinator.close();
    },
  );

  it('keeps ringing until briefing and provider are ready', async () => {
    const gate =
      Promise.withResolvers<
        Awaited<ReturnType<RealtimeConversationAttachment['bootstrap']>>
      >();
    const h = setup({ bootstrap: () => gate.promise });
    await h.coordinator.start();
    await h.notify('session-offered');
    await vi.waitFor(() => expect(h.bootstrap).toHaveBeenCalledOnce());
    expect(h.accept).not.toHaveBeenCalled();
    const create = vi.spyOn(h.processors, 'create');
    gate.resolve({
      context: {
        instructions: 'Ready',
        messages: [],
        tools: [],
        model: DETERMINISTIC_REALTIME_MODEL,
        historyRevision: 0,
        updateWatermark: 0,
      },
      commit: vi.fn(),
      rollback: vi.fn(),
    });
    await vi.waitFor(() => expect(h.accept).toHaveBeenCalledOnce());
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(
      h.accept.mock.invocationCallOrder[0]!,
    );
    await h.stop();
  });

  it('does not accept a call ended during briefing preparation', async () => {
    const gate =
      Promise.withResolvers<
        Awaited<ReturnType<RealtimeConversationAttachment['bootstrap']>>
      >();
    const h = setup({ bootstrap: () => gate.promise });
    await h.coordinator.start();
    await h.notify('session-offered');
    await vi.waitFor(() => expect(h.bootstrap).toHaveBeenCalledOnce());
    await h.notify('session-ended');
    const rollback = vi.fn();
    gate.resolve({
      context: {
        instructions: 'Ready',
        messages: [],
        tools: [],
        model: DETERMINISTIC_REALTIME_MODEL,
        historyRevision: 0,
        updateWatermark: 0,
      },
      commit: vi.fn(),
      rollback,
    });
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(rollback).toHaveBeenCalledOnce();
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.interaction.activeCallId).toBeUndefined();
    await h.coordinator.close();
  });

  it('cancels a briefing still running when the call ends', async () => {
    const h = setup({
      bootstrap: () =>
        new Promise((_, reject) => {
          const { signal } = h.host.attachRealtime.mock.calls[0]![0];
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    });
    await h.coordinator.start();
    await h.notify('session-offered');
    await vi.waitFor(() => expect(h.bootstrap).toHaveBeenCalledOnce());
    const { signal } = h.host.attachRealtime.mock.calls[0]![0];
    expect(signal.aborted).toBe(false);
    await h.notify('session-ended');
    expect(signal.aborted).toBe(true);
    // Well inside the 5 s setup teardown timeout.
    await vi.waitFor(
      () => expect(h.coordinator.getActiveSessionCount()).toBe(0),
      { timeout: 1_000 },
    );
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.interaction.activeCallId).toBeUndefined();
    await h.coordinator.close();
  });

  it('gives the briefing a deadline ahead of the offer expiry', async () => {
    const h = setup();
    await h.coordinator.start();
    const before = Date.now();
    await h.notify('session-offered', undefined, '2026-08-01T18:00:15Z');
    await vi.waitFor(() => expect(h.bootstrap).toHaveBeenCalledOnce());
    const { deadline } = h.host.attachRealtime.mock.calls[0]![0];
    if (deadline === undefined) throw new Error('Missing briefing deadline');
    expect(deadline).toBeGreaterThanOrEqual(before + 8_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 8_000);
    await h.stop();
  });

  it('rejects an offer that expires during preparation and rolls context back', async () => {
    let now = Date.parse('2026-08-01T18:00:00Z');
    const h = setup({ now: () => now });
    await h.coordinator.start();
    const rollback = vi.fn();
    h.bootstrap.mockImplementationOnce(async () => {
      now = Date.parse('2026-08-01T20:00:00Z');
      return {
        context: {
          instructions: 'Ready',
          messages: [],
          tools: [],
          model: DETERMINISTIC_REALTIME_MODEL,
          historyRevision: 0,
          updateWatermark: 0,
        },
        commit: vi.fn(),
        rollback,
      };
    });
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.reject).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
    expect(processor.closeCount).toBe(1);
    expect(h.interaction.activeCallId).toBeUndefined();
    await h.coordinator.close();
  });

  it('rolls back bootstrap on setup failure without retaining call admission', async () => {
    const h = setup({
      accept: async () => {
        throw new Error('Accept failed');
      },
    });
    const rollback = vi.fn();
    h.bootstrap.mockImplementationOnce(async () => ({
      context: {
        instructions: 'Ready',
        messages: [],
        tools: [],
        model: DETERMINISTIC_REALTIME_MODEL,
        historyRevision: 0,
        updateWatermark: 0,
      },
      commit: vi.fn(),
      rollback,
    }));
    await h.coordinator.start();
    await h.notify('session-offered');
    await vi.waitFor(() =>
      expect(h.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(h.interaction.activeCallId).toBeUndefined();
    expect(h.accept).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
    expect(h.records).toEqual([]);
    expect(h.reject).toHaveBeenCalledOnce();
    expect(h.end).not.toHaveBeenCalled();
    await h.coordinator.close();
  });

  it('ends a failed provider and detaches on MCP disconnect', async () => {
    for (const failure of ['provider', 'disconnect']) {
      const h = setup();
      await h.coordinator.start();
      await h.notify('session-offered');
      const processor = await h.processors.nextProcessor();
      if (failure === 'provider') processor.fail(new Error('Provider failed'));
      else await h.unavailable();
      await vi.waitFor(() =>
        expect(h.coordinator.getActiveSessionCount()).toBe(0),
      );
      expect(h.interaction.activeCallId).toBeUndefined();
      expect(h.end).toHaveBeenCalledTimes(failure === 'provider' ? 1 : 0);
      await h.coordinator.close();
    }
  });
});
