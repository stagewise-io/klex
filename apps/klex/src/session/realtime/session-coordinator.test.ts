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
  type ToolActivityEvent,
  type ToolActivityListener,
} from '@/session/interaction';

import type { AmbienceSounds } from './ambience';
import { createRealtimeSessionCoordinator } from './session-coordinator';
import {
  createDeterministicEchoProcessorFactory,
  createDeterministicMediaTransportConnector,
  DETERMINISTIC_REALTIME_MODEL,
} from './test-support';

const sounds: AmbienceSounds = {
  roomTone: new Int16Array(4_800).fill(1_000),
  typing: [new Int16Array(48_000).fill(10_000)],
  writing: [new Int16Array(480)],
  strike: [new Int16Array(480)],
  click: [new Int16Array(480)],
};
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
    ambienceEnabled?: boolean;
    loadAmbienceSounds?: () => Promise<AmbienceSounds>;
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
    attachRealtime: vi.fn(
      async ({ externalSessionId }: InteractionLeaseRequest) => {
        // Model separate conversation hosts, each with single-call admission.
        const owner =
          externalSessionId === 'call' ? interaction : createInteraction();
        const attachment = owner.attach(externalSessionId);
        const recording = guardRecording(attachment, (event) => {
          records.push(event);
        });
        return {
          ...attachment,
          bootstrap,
          record: recording.record,
          detach: recording.detach,
        };
      },
    ),
  };
  const connector = createDeterministicMediaTransportConnector();
  const processors = createDeterministicEchoProcessorFactory();
  const vision = {
    run: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  const createVision = vi.fn(() => vision);
  const toolActivityListeners = new Set<ToolActivityListener>();
  const coordinator = createRealtimeSessionCoordinator({
    createVision,
    ambienceEnabled: options.ambienceEnabled ?? false,
    loadAmbienceSounds: options.loadAmbienceSounds ?? (async () => sounds),
    onToolActivity: (listener) => {
      toolActivityListeners.add(listener);
      return () => toolActivityListeners.delete(listener);
    },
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
    sessionId = 'call',
  ) =>
    notification!({
      namespace: 'voice',
      notification: {
        jsonrpc: '2.0',
        method: `io.stagewise/realtime-media/${method}`,
        params: {
          sessionId,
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
    toolActivityListeners,
    reportToolActivity: (event: ToolActivityEvent) => {
      for (const listener of toolActivityListeners) listener(event);
    },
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
  it('types into the outgoing audio while an MCP call runs and stops listening when the call ends', async () => {
    const h = setup({ ambienceEnabled: true });
    await h.coordinator.start();
    await h.notify('session-offered');
    await h.processors.nextProcessor();
    const transport = await h.connector.nextTransport();
    await vi.waitFor(() => expect(h.toolActivityListeners.size).toBe(1));

    h.reportToolActivity({
      type: 'mcp-started',
      toolCallId: 'tool',
      namespace: 'linear',
      name: 'list_issues',
    });
    const frame = await transport.receiveSent();

    expect(frame).toMatchObject({ sampleRateHz: 48_000, channels: 1 });
    const view = new DataView(frame.data.buffer, frame.data.byteOffset);
    const samples = Array.from({ length: frame.data.byteLength / 2 }, (_, i) =>
      view.getInt16(i * 2, true),
    );
    expect(samples.some((sample) => sample !== 0)).toBe(true);
    await h.stop();
    expect(h.toolActivityListeners.size).toBe(0);
  });

  it('never holds call audio back while ambience clips are still decoding', async () => {
    const h = setup({
      ambienceEnabled: true,
      loadAmbienceSounds: () => new Promise<AmbienceSounds>(() => undefined),
    });
    await h.coordinator.start();
    await h.notify('session-offered');
    const transport = await h.connector.nextTransport();
    await h.processors.nextProcessor();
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
    expect(h.toolActivityListeners.size).toBe(0);
    await h.stop();
  });

  it('keeps late-attached ambience muted for an agent that joined while clips decoded', async () => {
    let resolveSounds!: (value: AmbienceSounds) => void;
    const h = setup({
      ambienceEnabled: true,
      loadAmbienceSounds: () =>
        new Promise<AmbienceSounds>((resolve) => {
          resolveSounds = resolve;
        }),
    });
    await h.coordinator.start();
    await h.notify('session-offered');
    const transport = await h.connector.nextTransport();
    const processor = await h.processors.nextProcessor();
    await transport.addSource('peer', {
      participantId: 'other-bot',
      trackId: 'peer',
      klexAgent: true,
    });
    await vi.waitFor(() =>
      expect(processor.attachedSources.map((source) => source.id)).toContain(
        'peer',
      ),
    );

    resolveSounds(sounds);
    await vi.waitFor(() => expect(h.toolActivityListeners.size).toBe(1));
    h.reportToolActivity({
      type: 'mcp-started',
      toolCallId: 'tool',
      namespace: 'linear',
      name: 'list_issues',
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const marker = {
      encoding: 'pcm-s16le' as const,
      sampleRateHz: 16000,
      channels: 1 as const,
      sequence: 7,
      timestampUs: 0,
      data: new Uint8Array([7, 0]),
    };
    await transport.inject(marker);

    let loudest = 0;
    for (;;) {
      const sent = await transport.receiveSent();
      if (sent.sequence === 7 && sent.sampleRateHz === 16000) break;
      const view = new DataView(sent.data.buffer, sent.data.byteOffset);
      for (let index = 0; index < sent.data.byteLength / 2; index += 1)
        loudest = Math.max(loudest, Math.abs(view.getInt16(index * 2, true)));
    }
    expect(loudest).toBeLessThan(100);
    await h.stop();
  }, 10_000);

  it('keeps the call working without ambience when its sounds cannot load', async () => {
    const h = setup({
      ambienceEnabled: true,
      loadAmbienceSounds: async () => {
        throw new Error('ffmpeg missing');
      },
    });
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

    expect(h.toolActivityListeners.size).toBe(0);
    await h.stop();
  });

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

  it('isolates passive events between simultaneous calls on the same server without blocking ingestion', async () => {
    const h = setup();
    await h.coordinator.start();
    await h.notify('session-offered');
    const processor = await h.processors.nextProcessor();
    await h.notify('session-offered', undefined, undefined, 'second');
    const second = await h.processors.nextProcessor();
    expect(h.coordinator.getActiveSessionCount()).toBe(2);
    const event = (
      namespace: string,
      eventId: string,
      sessionId = 'call',
    ): McpPushNotification => ({
      namespace,
      event: {
        eventId,
        sourceId: 'another-channel',
        type: 'participant.changed',
        createdAt: '2026-08-01T18:00:01Z',
        content: [{ type: 'text', text: 'Maya joined' }],
        data: { participants: ['Maya'], sessionId },
      },
    });
    await h.push(event('other-server', 'ignore'));
    const unscoped = event('voice', 'unscoped');
    await h.push({ ...unscoped, event: { ...unscoped.event, data: {} } });
    await h.push(event('voice', 'unknown', 'other'));
    await h.push({
      ...event('voice', 'conflict'),
      occurrence: {
        eventId: 'conflict',
        name: 'room.updated',
        timestamp: '2026-08-01T18:00:02Z',
        data: { sessionId: 'second' },
      },
    });
    await h.push(event('voice', 'participant'));
    await h.push(event('voice', 'participant'));
    await h.push({
      ...event('voice', 'semantic'),
      occurrence: {
        eventId: 'semantic',
        name: 'room.updated',
        timestamp: '2026-08-01T18:00:02Z',
        data: { title: 'Planning', sessionId: 'call' },
      },
    });
    await h.push(event('voice', 'second-only', 'second'));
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
    await vi.waitFor(() =>
      expect(
        second.receivedUpdates
          .filter((u) => u.event.sourceEnv === 'voice')
          .map((u) => u.eventId),
      ).toEqual(['voice:second-only']),
    );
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
    await h.notify('session-ended', undefined, undefined, 'second');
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
        data: { sessionId: 'call' },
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
          data: { sessionId: 'call' },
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
        data: { sessionId: 'call' },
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
