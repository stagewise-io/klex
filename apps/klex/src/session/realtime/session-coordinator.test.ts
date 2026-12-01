import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';
import type {
  RealtimeMediaClientAcceptResult,
  RealtimeMediaNotification,
  RealtimeMediaSessionContext,
} from '@stagewise/mcp-extension-realtime-media';

import type {
  Mcp,
  McpRealtimeMediaAvailabilityListener,
  McpRealtimeMediaNotificationListener,
} from '@/mcp';
import type { AudioFrame } from '@/media-transport';
import { SessionInboxUrgency } from '@/session/inbox';
import type {
  InteractionUpdateEnvelope,
  PreparedInferenceContextHandle,
} from '@/session/interaction';
import { SessionHostDrainingError } from '@/session/session-host';
import * as telemetryMetrics from '@/telemetry-metrics';
import {
  getRealtimeSessionCount,
  setTelemetryActivityEnabled,
} from '@/telemetry-metrics';

import {
  createRealtimeSessionCoordinator,
  type RealtimeSessionCoordinatorDependencies,
} from './session-coordinator';
import {
  createDeterministicConversationHost,
  createDeterministicEchoProcessorFactory,
  createDeterministicMediaTransportConnector,
  DETERMINISTIC_REALTIME_MODEL,
  type DeterministicConversationHost,
  type DeterministicInteractionLease,
} from './test-support';

const logger = {
  debug: () => undefined,
  error: () => undefined,
  info: () => undefined,
  warn: vi.fn(),
};
const logging = {
  child: () => logger,
} as unknown as RootLogger;

const descriptor = {
  profile: 'livekit-room' as const,
  url: 'wss://livekit.example.test',
  token: 'secret',
};

function frame(sequence: number): AudioFrame {
  return {
    encoding: 'pcm-s16le',
    sampleRateHz: 16_000,
    channels: 1,
    sequence,
    timestampUs: sequence * 20_000,
    data: Uint8Array.from([sequence, 0]),
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createMcpHarness(options?: {
  accept?: () => Promise<RealtimeMediaClientAcceptResult>;
  throwOnAvailabilitySubscription?: boolean;
  video?: boolean;
}) {
  const notificationListeners = new Set<McpRealtimeMediaNotificationListener>();
  const availabilityListeners = new Set<McpRealtimeMediaAvailabilityListener>();
  const notificationUnsubscribe = vi.fn(() => {
    notificationListeners.clear();
  });
  const availabilityUnsubscribe = vi.fn(() => {
    availabilityListeners.clear();
  });
  const acceptRealtimeMediaSession = vi.fn(
    options?.accept ??
      (async () => ({
        transport: { kind: 'livekit-room', descriptor },
      })),
  );
  const rejectRealtimeMediaSession = vi.fn(async () => undefined);
  const endRealtimeMediaSession = vi.fn(async () => undefined);
  const mcp = {
    onRealtimeMediaNotification(
      listener: McpRealtimeMediaNotificationListener,
    ) {
      notificationListeners.add(listener);
      return notificationUnsubscribe;
    },
    onRealtimeMediaAvailability(
      listener: McpRealtimeMediaAvailabilityListener,
    ) {
      if (options?.throwOnAvailabilitySubscription)
        throw new Error('availability subscription failed');
      availabilityListeners.add(listener);
      return availabilityUnsubscribe;
    },
    acceptRealtimeMediaSession,
    rejectRealtimeMediaSession,
    endRealtimeMediaSession,
    realtimeMediaVideoNegotiated: () => options?.video ?? true,
  } as unknown as Mcp;
  return {
    mcp,
    acceptRealtimeMediaSession,
    rejectRealtimeMediaSession,
    endRealtimeMediaSession,
    notificationUnsubscribe,
    availabilityUnsubscribe,
    async notify(notification: RealtimeMediaNotification) {
      await Promise.all(
        [...notificationListeners].map((listener) =>
          listener({ namespace: 'voice', notification }),
        ),
      );
    },
    async setAvailable(available: boolean) {
      await Promise.all(
        [...availabilityListeners].map((listener) =>
          listener({ namespace: 'voice', available }),
        ),
      );
    },
  };
}

function update(sequence: number): InteractionUpdateEnvelope {
  return {
    sequence,
    eventId: `update-${sequence}`,
    event: {
      eventId: `update-${sequence}`,
      sourceEnv: 'telegram',
      urgency: SessionInboxUrgency.Default,
      context: {
        sourceEnv: 'telegram',
        metadata: {},
        content: [{ type: 'text', text: 'Anna: are we live?' }],
      },
    },
    requestResponse: true,
  };
}

function offered(
  sessionId = 'session-1',
  expiresAt = '2026-08-01T19:00:00.000Z',
  context?: RealtimeMediaSessionContext,
): RealtimeMediaNotification {
  return {
    jsonrpc: '2.0',
    method: 'io.stagewise/realtime-media/session-offered',
    params: { sessionId, expiresAt, ...(context !== undefined && { context }) },
  };
}

function ended(sessionId = 'session-1'): RealtimeMediaNotification {
  return {
    jsonrpc: '2.0',
    method: 'io.stagewise/realtime-media/session-ended',
    params: { sessionId, reason: 'remote-end' },
  };
}

function setup(options?: {
  mcp?: ReturnType<typeof createMcpHarness>;
  host?: DeterministicConversationHost;
  now?: () => number;
  createVision?: RealtimeSessionCoordinatorDependencies['createVision'];
}) {
  const mcpHarness = options?.mcp ?? createMcpHarness();
  const connector = createDeterministicMediaTransportConnector();
  const processorFactory = createDeterministicEchoProcessorFactory();
  const host = options?.host ?? createDeterministicConversationHost();
  const coordinator = createRealtimeSessionCoordinator({
    logging,
    mcp: mcpHarness.mcp,
    mediaTransportConnector: connector,
    processorFactory,
    conversationHost: host,
    model: DETERMINISTIC_REALTIME_MODEL,
    now: options?.now ?? (() => Date.parse('2026-08-01T18:00:00.000Z')),
    createVision: options?.createVision,
  });
  return { coordinator, connector, mcpHarness, processorFactory, host };
}

describe('realtime session coordinator', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setTelemetryActivityEnabled(false);
  });

  it('snapshots the first offer before async setup and ignores duplicate context', async () => {
    const { coordinator, mcpHarness, host, processorFactory } = setup();
    const context = {
      text: 'original facts',
      metadata: { nested: { value: 'original' } },
    };
    await coordinator.start();
    await mcpHarness.notify(offered('session-1', undefined, context));
    context.text = 'mutated';
    context.metadata.nested.value = 'mutated';
    await mcpHarness.notify(
      offered('session-1', undefined, { text: 'replacement' }),
    );
    const processor = await processorFactory.nextProcessor();
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]?.externalContext).toEqual({
      text: 'original facts',
      metadata: { nested: { value: 'original' } },
    });
    expect(
      Object.isFrozen(host.requests[0]?.externalContext?.metadata?.nested),
    ).toBe(true);
    expect(processor.context.messages.at(-1)?.content).toContain(
      'original facts',
    );
    expect(processor.context.instructions).not.toContain('original facts');
    await coordinator.close();
  });

  it('rejects invalid context before acquiring a lease or creating media/model', async () => {
    const { coordinator, mcpHarness, host, connector, processorFactory } =
      setup();
    const create = vi.spyOn(processorFactory, 'create');
    await coordinator.start();
    await mcpHarness.notify(
      offered('session-1', undefined, {
        text: 'private-invalid-payload'.repeat(300),
      }),
    );
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(mcpHarness.rejectRealtimeMediaSession).toHaveBeenCalledWith(
      'voice',
      'session-1',
    );
    expect(host.requests).toEqual([]);
    expect(mcpHarness.acceptRealtimeMediaSession).not.toHaveBeenCalled();
    expect(connector.descriptors).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    await coordinator.close();
  });

  it('does not retain an activity provider when closed before start', async () => {
    const { coordinator } = setup();
    setTelemetryActivityEnabled(true);
    expect(getRealtimeSessionCount()).toBe(0);
    await coordinator.close();
    expect(getRealtimeSessionCount()).toBe(0);
  });

  it('registers one activity provider across repeated starts and removes it once', async () => {
    const originalRegister = telemetryMetrics.registerActivityStateProviders;
    const unregister = vi.fn();
    const register = vi
      .spyOn(telemetryMetrics, 'registerActivityStateProviders')
      .mockImplementation((providers) => {
        const actualUnregister = originalRegister(providers);
        return () => {
          unregister();
          actualUnregister();
        };
      });
    const { coordinator } = setup();
    setTelemetryActivityEnabled(true);
    await coordinator.start();
    await coordinator.start();
    expect(register).toHaveBeenCalledOnce();
    expect(getRealtimeSessionCount()).toBe(0);
    await coordinator.close();
    await coordinator.close();
    expect(unregister).toHaveBeenCalledOnce();
    expect(getRealtimeSessionCount()).toBe(0);
  });

  it('cleans up partial subscriptions and activity state when start fails', async () => {
    const originalRegister = telemetryMetrics.registerActivityStateProviders;
    const unregister = vi.fn();
    vi.spyOn(
      telemetryMetrics,
      'registerActivityStateProviders',
    ).mockImplementation((providers) => {
      const actualUnregister = originalRegister(providers);
      return () => {
        unregister();
        actualUnregister();
      };
    });
    const mcpHarness = createMcpHarness({
      throwOnAvailabilitySubscription: true,
    });
    const { coordinator } = setup({ mcp: mcpHarness });
    setTelemetryActivityEnabled(true);
    await expect(coordinator.start()).rejects.toThrow(
      'availability subscription failed',
    );
    expect(mcpHarness.notificationUnsubscribe).toHaveBeenCalledOnce();
    expect(unregister).toHaveBeenCalledOnce();
    expect(getRealtimeSessionCount()).toBe(0);
    await coordinator.close();
  });

  it('ends an accepted session when its transport profile is unsupported', async () => {
    const mcpHarness = createMcpHarness({
      accept: async () => ({
        transport: {
          kind: 'unknown',
          descriptor: { ...descriptor, profile: 'unsupported' },
        },
      }),
    });
    const connector = createDeterministicMediaTransportConnector();
    const coordinator = createRealtimeSessionCoordinator({
      logging,
      mcp: mcpHarness.mcp,
      mediaTransportConnector: connector,
      processorFactory: createDeterministicEchoProcessorFactory(),
      conversationHost: createDeterministicConversationHost(),
      model: DETERMINISTIC_REALTIME_MODEL,
      now: () => Date.parse('2026-08-01T18:00:00.000Z'),
    });
    await coordinator.start();
    await mcpHarness.notify(offered());
    await vi.waitFor(() => {
      expect(mcpHarness.endRealtimeMediaSession).toHaveBeenCalledOnce();
      expect(coordinator.getActiveSessionCount()).toBe(0);
    });
    expect(connector.descriptors).toEqual([]);
    await coordinator.close();
  });

  it('accepts an offer, drains final model events, and handles remote end once', async () => {
    const { coordinator, connector, mcpHarness, processorFactory, host } =
      setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const transport = await connector.nextTransport();
    const processor = await processorFactory.nextProcessor();
    const lease = await host.nextLease();

    await transport.inject(frame(1));
    await transport.inject(frame(2));
    await expect(transport.receiveSent()).resolves.toEqual(frame(1));
    await expect(transport.receiveSent()).resolves.toEqual(frame(2));
    processor.emitOnClose({
      type: 'approximate-transcript-group',
      eventId: 'final-group',
      speaker: 'assistant',
      text: 'final words',
      startMs: 10,
      endMs: 20,
    });

    await mcpHarness.notify(ended());
    await mcpHarness.notify(ended());
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(mcpHarness.acceptRealtimeMediaSession).toHaveBeenCalledOnce();
    expect(mcpHarness.endRealtimeMediaSession).not.toHaveBeenCalled();
    expect(transport.closeCount).toBe(1);
    expect(processor.closeCount).toBe(1);
    expect(processor.signalAbortedAtClose).toBe(false);
    expect(lease.commits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'approximate-transcript-group',
          eventId: 'final-group',
          text: 'final words',
        }),
      ]),
    );
    await coordinator.close();
  });

  it('runs the per-call vision lane and closes it with the call', async () => {
    let stopRun!: () => void;
    const vision = {
      run: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            stopRun = resolve;
          }),
      ),
      close: vi.fn(async () => stopRun()),
    };
    const createVision = vi.fn(() => vision);
    const { coordinator, mcpHarness, connector, processorFactory } = setup({
      createVision,
    });
    await coordinator.start();
    await mcpHarness.notify(offered());
    const transport = await connector.nextTransport();
    const processor = await processorFactory.nextProcessor();
    await vi.waitFor(() => expect(vision.run).toHaveBeenCalledOnce());
    expect(transport.videoSources).toBeDefined();
    expect(processor.videoInput).toBeDefined();
    expect(createVision).toHaveBeenCalledWith({
      logger: expect.anything(),
      sources: transport.videoSources,
      input: processor.videoInput,
    });
    await mcpHarness.notify(ended());
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(vision.close).toHaveBeenCalledOnce();
    await coordinator.close();
  });

  it('leaves video off when the server did not advertise it', async () => {
    const createVision = vi.fn();
    const { coordinator, mcpHarness, processorFactory } = setup({
      mcp: createMcpHarness({ video: false }),
      createVision,
    });
    await coordinator.start();
    await mcpHarness.notify(offered());
    await processorFactory.nextProcessor();
    await mcpHarness.notify(ended());
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(createVision).not.toHaveBeenCalled();
    await coordinator.close();
  });

  it('rejects expired offers and ignores duplicate active offers', async () => {
    const pendingAccept = deferred<RealtimeMediaClientAcceptResult>();
    const mcpHarness = createMcpHarness({
      accept: () => pendingAccept.promise,
    });
    const { coordinator } = setup({ mcp: mcpHarness });
    await coordinator.start();

    await mcpHarness.notify(offered('expired', '2026-08-01T17:00:00.000Z'));
    await vi.waitFor(() =>
      expect(mcpHarness.rejectRealtimeMediaSession).toHaveBeenCalledWith(
        'voice',
        'expired',
      ),
    );
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));

    await mcpHarness.notify(offered());
    await mcpHarness.notify(offered());
    expect(mcpHarness.acceptRealtimeMediaSession).toHaveBeenCalledTimes(1);
    await mcpHarness.notify(ended());
    pendingAccept.resolve({
      transport: { kind: 'livekit-room', descriptor },
    });
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    await coordinator.close();
  });

  it('does not connect when remote end races acceptance', async () => {
    const pendingAccept = deferred<RealtimeMediaClientAcceptResult>();
    const mcpHarness = createMcpHarness({
      accept: () => pendingAccept.promise,
    });
    const { coordinator, connector } = setup({ mcp: mcpHarness });
    await coordinator.start();
    await mcpHarness.notify(offered());
    await mcpHarness.notify(ended());
    pendingAccept.resolve({
      transport: { kind: 'livekit-room', descriptor },
    });

    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(connector.descriptors).toEqual([]);
    expect(mcpHarness.endRealtimeMediaSession).not.toHaveBeenCalled();
    await coordinator.close();
  });

  it('ends the MCP session on media closure and transport failure', async () => {
    const first = setup();
    await first.coordinator.start();
    await first.mcpHarness.notify(offered());
    const closedTransport = await first.connector.nextTransport();
    closedTransport.remoteClose('participant-left');
    await vi.waitFor(() =>
      expect(first.mcpHarness.endRealtimeMediaSession).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() =>
      expect(first.coordinator.getActiveSessionCount()).toBe(0),
    );
    await first.coordinator.close();

    const second = setup();
    await second.coordinator.start();
    await second.mcpHarness.notify(offered());
    const failedTransport = await second.connector.nextTransport();
    failedTransport.fail(new Error('network failed'));
    await vi.waitFor(() =>
      expect(second.mcpHarness.endRealtimeMediaSession).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() =>
      expect(second.coordinator.getActiveSessionCount()).toBe(0),
    );
    expect(failedTransport.closeCount).toBe(1);
    await second.coordinator.close();
  });

  it('ends the MCP session on processor failure', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const processor = await processorFactory.nextProcessor();
    const lease = await host.nextLease();
    await vi.waitFor(() => expect(processor.receivedUpdates).toHaveLength(1));
    processor.fail(new Error('model failed'));

    await vi.waitFor(() =>
      expect(mcpHarness.endRealtimeMediaSession).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(processor.closeCount).toBe(1);
    expect(lease.commits.at(-1)).toMatchObject({
      type: 'session-ended',
      reason: expect.stringContaining(': model failed'),
    });
    await coordinator.close();
  });

  it('logs the failure with its call identifiers and still ends the MCP session', async () => {
    logger.warn.mockClear();
    const { coordinator, mcpHarness, processorFactory } = setup();
    await coordinator.start();
    await mcpHarness.notify(
      offered('session-1', undefined, {
        metadata: { source: 'phone', callId: 'call-42' },
      }),
    );
    const processor = await processorFactory.nextProcessor();
    await vi.waitFor(() => expect(processor.receivedUpdates).toHaveLength(1));
    processor.fail(new TypeError('unexpected provider event'));

    await vi.waitFor(() =>
      expect(mcpHarness.endRealtimeMediaSession).toHaveBeenCalledOnce(),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        errorName: 'TypeError',
        errorMessage: 'unexpected provider event',
        errorStack: expect.stringContaining('TypeError'),
        externalMediaSessionId: 'session-1',
        accepted: true,
        source: 'phone',
        callId: 'call-42',
      }),
      expect.any(String),
    );
    await coordinator.close();
  });

  it('preserves outbound backpressure until sent frames are consumed', async () => {
    const { coordinator, connector, mcpHarness } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const transport = await connector.nextTransport();

    await transport.inject(frame(1));
    await transport.inject(frame(2));
    const thirdInput = transport.inject(frame(3));
    const settled = vi.fn();
    void thirdInput.then(settled, settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    await expect(transport.receiveSent()).resolves.toEqual(frame(1));
    await expect(transport.receiveSent()).resolves.toEqual(frame(2));
    await expect(thirdInput).resolves.toBeUndefined();
    await expect(transport.receiveSent()).resolves.toEqual(frame(3));
    await mcpHarness.notify(ended());
    await coordinator.close();
  });

  it('cleans up without ending remotely on MCP disconnect', async () => {
    const { coordinator, connector, mcpHarness, processorFactory } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const transport = await connector.nextTransport();
    const processor = await processorFactory.nextProcessor();

    await mcpHarness.setAvailable(false);
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(mcpHarness.endRealtimeMediaSession).not.toHaveBeenCalled();
    expect(transport.closeCount).toBe(1);
    expect(processor.closeCount).toBe(1);
    await coordinator.close();
  });

  it('rejects the offer once without retrying while the host drains', async () => {
    const host = createDeterministicConversationHost();
    host.rejectAcquisitions(new SessionHostDrainingError());
    const { coordinator, mcpHarness } = setup({ host });
    await coordinator.start();
    await mcpHarness.notify(offered());

    await vi.waitFor(() =>
      expect(mcpHarness.rejectRealtimeMediaSession).toHaveBeenCalledWith(
        'voice',
        'session-1',
      ),
    );
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(mcpHarness.acceptRealtimeMediaSession).not.toHaveBeenCalled();
    expect(mcpHarness.rejectRealtimeMediaSession).toHaveBeenCalledOnce();
    expect(host.requests).toHaveLength(1);
    await coordinator.close();
  });

  it('rejects the offer when no interaction lease is available', async () => {
    const host = createDeterministicConversationHost();
    host.rejectAcquisitions(new Error('chat generation in progress'));
    const { coordinator, connector, mcpHarness } = setup({ host });
    await coordinator.start();
    await mcpHarness.notify(offered());

    await vi.waitFor(() =>
      expect(mcpHarness.rejectRealtimeMediaSession).toHaveBeenCalledWith(
        'voice',
        'session-1',
      ),
    );
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(mcpHarness.acceptRealtimeMediaSession).not.toHaveBeenCalled();
    expect(connector.descriptors).toEqual([]);
    expect(host.requests).toEqual([
      expect.objectContaining({
        mode: 'realtime',
        namespace: 'voice',
        externalSessionId: 'session-1',
        model: DETERMINISTIC_REALTIME_MODEL,
      }),
    ]);
    await coordinator.close();
  });

  it('models acquisition aborts in the deterministic host', async () => {
    const host = createDeterministicConversationHost();
    const controller = new AbortController();
    controller.abort(new Error('offer withdrawn'));

    await expect(
      host.acquireInteractionLease({
        mode: 'realtime',
        externalSessionId: 'session-1',
        namespace: 'voice',
        signal: controller.signal,
        model: DETERMINISTIC_REALTIME_MODEL,
      }),
    ).rejects.toThrow('offer withdrawn');
  });

  it('models default-session revocation without releasing the lease', async () => {
    const { coordinator, mcpHarness, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();

    host.revokeLeases('default-session-closed');

    await expect(lease.closed).resolves.toEqual({
      type: 'revoked',
      reason: 'default-session-closed',
    });
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(lease.releaseCount).toBe(0);
    await coordinator.close();
  });

  it('commits the session lifecycle and releases the lease exactly once', async () => {
    const { coordinator, mcpHarness, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();

    await vi.waitFor(() =>
      expect(lease.commits.map((commit) => commit.type)).toEqual([
        'session-started',
      ]),
    );
    expect(lease.contextCommits).toBe(1);

    await mcpHarness.notify(ended());
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(lease.commits.map((commit) => commit.type)).toEqual([
      'session-started',
      'session-ended',
    ]);
    expect(lease.releaseCount).toBe(1);
    expect(lease.contextRollbacks).toBe(0);
    expect(lease.commits.at(-1)).toMatchObject({
      type: 'session-ended',
      reason: 'remote-end',
    });
    expect(host.requests[0]?.signal.aborted).toBe(false);

    await coordinator.close();
    expect(lease.releaseCount).toBe(1);
  });

  it('awaits projection before provider delivery and preserves update ordering and acknowledgement', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const processor = await processorFactory.nextProcessor();
    await vi.waitFor(() => expect(processor.receivedUpdates).toHaveLength(1));
    const gate = deferred<void>();
    vi.spyOn(lease, 'prepareUpdate').mockImplementation(async (entry) => {
      if (entry.sequence === 4) await gate.promise;
      return {
        ...entry,
        event: {
          ...entry.event,
          context: {
            ...entry.event.context,
            metadata: {
              inputEventRef: 'abcdefgh',
              data: { message: 'compact' },
            },
          },
        },
      };
    });
    lease.publish({ ...update(4), requestResponse: false });
    lease.publish(update(5));
    await vi.waitFor(() =>
      expect(lease.prepareUpdate).toHaveBeenCalledTimes(1),
    );
    expect(processor.receivedUpdates).toHaveLength(1);
    expect(lease.acknowledged).toEqual([]);
    gate.resolve();
    await vi.waitFor(() => expect(lease.acknowledged).toEqual([4, 5]));
    expect(
      processor.receivedUpdates.slice(1).map((entry) => entry.sequence),
    ).toEqual([4, 5]);
    expect(processor.receivedUpdates[1]).toMatchObject({
      requestResponse: false,
      event: { context: { metadata: { inputEventRef: 'abcdefgh' } } },
    });
    await coordinator.close();
  });

  it('forwards inbox updates to the model and acknowledges them', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const processor = await processorFactory.nextProcessor();

    expect(lease.publish(update(4))).toBe(true);
    await vi.waitFor(() => {
      expect(processor.receivedUpdates.map((entry) => entry.eventId)).toEqual([
        'realtime:voice:session-1:started',
        'update-4',
      ]);
      expect(lease.acknowledged).toEqual([4]);
    });

    await mcpHarness.notify(ended());
    await coordinator.close();
  });

  it('finishes sending the greeting before forwarding queued inbox updates', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    const greetingSent = deferred<void>();
    const acquireLease = host.acquireInteractionLease.bind(host);
    vi.spyOn(host, 'acquireInteractionLease').mockImplementation(
      async (request) => {
        const lease = (await acquireLease(
          request,
        )) as DeterministicInteractionLease;
        lease.publish(update(4));
        lease.publish(update(5));
        return lease;
      },
    );
    const createProcessor = processorFactory.create.bind(processorFactory);
    vi.spyOn(processorFactory, 'create').mockImplementation(async (options) => {
      const processor = await createProcessor(options);
      const sendUpdate = processor.sendUpdate.bind(processor);
      vi.spyOn(processor, 'sendUpdate').mockImplementation(async (entry) => {
        await sendUpdate(entry);
        if (entry.sequence === 0) await greetingSent.promise;
      });
      return processor;
    });

    try {
      await coordinator.start();
      await mcpHarness.notify(offered());
      const lease = await host.nextLease();
      const processor = await processorFactory.nextProcessor();

      await vi.waitFor(() => expect(processor.receivedUpdates).toHaveLength(1));
      expect(processor.receivedUpdates[0]).toMatchObject({
        eventId: 'realtime:voice:session-1:started',
        requestResponse: true,
      });
      expect(lease.getPendingUpdateCount()).toBe(2);
      expect(lease.acknowledged).toEqual([]);

      greetingSent.resolve(undefined);
      await vi.waitFor(() => {
        expect(processor.receivedUpdates.map((entry) => entry.eventId)).toEqual(
          ['realtime:voice:session-1:started', 'update-4', 'update-5'],
        );
        expect(lease.acknowledged).toEqual([4, 5]);
      });
    } finally {
      greetingSent.resolve(undefined);
      await coordinator.close();
    }
  });

  it('requests a greeting when the session activates without acknowledging an inbox update', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const processor = await processorFactory.nextProcessor();
    await vi.waitFor(() =>
      expect(processor.receivedUpdates).toEqual([
        {
          sequence: 0,
          eventId: 'realtime:voice:session-1:started',
          event: {
            eventId: 'realtime:voice:session-1:started',
            sourceEnv: 'realtime-voice',
            urgency: SessionInboxUrgency.Default,
            context: {
              sourceEnv: 'realtime-voice',
              metadata: {
                kind: 'realtime-session-started',
                timestamp: lease.commits[0]?.timestamp,
              },
              content: [
                {
                  type: 'text',
                  text: 'A realtime voice call connected. Greet the user briefly to start the conversation. Speak only the greeting itself, without announcing or narrating that you are about to say hello.',
                },
              ],
            },
          },
          requestResponse: true,
        },
      ]),
    );
    expect(lease.acknowledged).toEqual([]);
    await coordinator.close();
  });

  it('records processor startup failures and ends the accepted call', async () => {
    const { coordinator, mcpHarness, processorFactory, host, connector } =
      setup();
    vi.spyOn(processorFactory, 'create').mockRejectedValue(
      new Error('model unavailable'),
    );
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const transport = await connector.nextTransport();
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(lease.commits).toEqual([
      expect.objectContaining({
        type: 'session-ended',
        reason: 'Realtime session setup failed: model unavailable',
      }),
    ]);
    expect(lease.contextRollbacks).toBe(1);
    expect(lease.releaseCount).toBe(1);
    expect(transport.closeCount).toBe(1);
    expect(mcpHarness.endRealtimeMediaSession).toHaveBeenCalledWith(
      'voice',
      'session-1',
    );
    expect(mcpHarness.rejectRealtimeMediaSession).not.toHaveBeenCalled();
    await coordinator.close();
  });

  it.each([new Error('accept failed'), new Error(''), 'unknown failure'])(
    'rejects unaccepted calls and records setup failures: %s',
    async (error) => {
      const mcpHarness = createMcpHarness({
        accept: async () => {
          throw error;
        },
      });
      const { coordinator, host } = setup({ mcp: mcpHarness });
      await coordinator.start();
      await mcpHarness.notify(offered());
      const lease = await host.nextLease();
      await vi.waitFor(() =>
        expect(coordinator.getActiveSessionCount()).toBe(0),
      );
      expect(lease.commits).toEqual([
        expect.objectContaining({
          type: 'session-ended',
          reason:
            error instanceof Error && error.message
              ? 'Realtime session setup failed: accept failed'
              : 'Realtime session setup failed',
        }),
      ]);
      expect(
        mcpHarness.rejectRealtimeMediaSession,
      ).toHaveBeenCalledExactlyOnceWith('voice', 'session-1');
      expect(mcpHarness.endRealtimeMediaSession).not.toHaveBeenCalled();
      await coordinator.close();
    },
  );

  it('delivers separately rendered memory context before the recall answer', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    host.setToolHandler((request) => ({
      executionId: request.executionId,
      status: 'success',
      toolName: 'recallFromMemory',
      output: { answer: 'Ada owns deployment.', entities: ['Ada'], skills: [] },
    }));
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const processor = await processorFactory.nextProcessor();
    await vi.waitFor(() =>
      expect(processor.receivedUpdates.length).toBeGreaterThan(0),
    );
    const commit = lease.commit.bind(lease);
    vi.spyOn(lease, 'commit').mockImplementation(async (event) => {
      await commit(event);
      return event.type === 'tool-result'
        ? { contextText: 'memory Ada\nfacts\n¦Owner' }
        : undefined;
    });
    const order: string[] = [];
    const sendUpdate = processor.sendUpdate.bind(processor);
    vi.spyOn(processor, 'sendUpdate').mockImplementation(async (update) => {
      order.push('context');
      await sendUpdate(update);
    });
    const sendResult = processor.sendToolResult.bind(processor);
    vi.spyOn(processor, 'sendToolResult').mockImplementation(async (result) => {
      order.push('answer');
      await sendResult(result);
    });
    await processor.emit({
      type: 'tool-call',
      eventId: 'recall-call',
      request: {
        executionId: 'recall-1',
        name: 'recallFromMemory',
        input: { question: 'Owner?' },
      },
    });
    await vi.waitFor(() => expect(order).toEqual(['context', 'answer']));
    expect(processor.receivedUpdates.at(-1)).toMatchObject({
      requestResponse: false,
      event: {
        context: {
          content: [{ type: 'text', text: 'memory Ada\nfacts\n¦Owner' }],
        },
      },
    });
    expect(lease.commits.at(-1)).toMatchObject({
      type: 'tool-result',
      result: { output: { entities: ['Ada'] } },
    });
    await mcpHarness.notify(ended());
    await coordinator.close();
  });

  it('runs model tool calls through the lease and returns the result', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    host.setToolHandler((request) => ({
      executionId: request.executionId,
      status: 'success',
      output: { echoed: request.name },
    }));
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const processor = await processorFactory.nextProcessor();

    await processor.emit({
      type: 'tool-call',
      eventId: 'call-1',
      request: {
        executionId: 'exec-1',
        name: 'send_message',
        input: { text: 'hi' },
      },
    });

    await vi.waitFor(() => {
      expect(lease.toolRequests.map((request) => request.executionId)).toEqual([
        'exec-1',
      ]);
      expect(processor.receivedToolResults).toEqual([
        {
          executionId: 'exec-1',
          status: 'success',
          output: { echoed: 'send_message' },
        },
      ]);
    });
    expect(lease.commits.map((commit) => commit.type)).toEqual([
      'session-started',
      'tool-call',
      'tool-result',
    ]);

    await mcpHarness.notify(ended());
    await coordinator.close();
  });

  it('returns invalid tool calls without committing fabricated tool activity', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const processor = await processorFactory.nextProcessor();

    await processor.emit({
      type: 'invalid-tool-call',
      eventId: 'invalid-call-1',
      result: {
        executionId: 'exec-invalid',
        status: 'error',
        code: 'invalid-input',
        error: 'invalid JSON',
        retryable: false,
      },
    });

    await vi.waitFor(() =>
      expect(processor.receivedToolResults).toHaveLength(1),
    );
    expect(lease.commits.map((commit) => commit.type)).toEqual([
      'session-started',
    ]);
    expect(lease.toolRequests).toEqual([]);

    await mcpHarness.notify(ended());
    await coordinator.close();
  });

  it('commits transcripts emitted by the model session', async () => {
    const { coordinator, mcpHarness, processorFactory, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const processor = await processorFactory.nextProcessor();

    await processor.emit({
      type: 'user-transcript',
      eventId: 'user-1',
      text: 'Are we live?',
    });
    await processor.emit({
      type: 'assistant-transcript',
      eventId: 'assistant-1',
      text: 'We are.',
      interrupted: true,
    });

    await vi.waitFor(() =>
      expect(lease.commits).toEqual([
        expect.objectContaining({ type: 'session-started' }),
        expect.objectContaining({
          type: 'user-transcript',
          eventId: 'user-1',
          text: 'Are we live?',
        }),
        expect.objectContaining({
          type: 'assistant-transcript',
          eventId: 'assistant-1',
          text: 'We are.',
          interrupted: true,
        }),
      ]),
    );

    await mcpHarness.notify(ended());
    await coordinator.close();
  });

  it('ends the media session when the lease is revoked', async () => {
    const { coordinator, mcpHarness, processorFactory, connector, host } =
      setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();
    const transport = await connector.nextTransport();
    const processor = await processorFactory.nextProcessor();

    lease.revoke('default-session-terminated');

    await vi.waitFor(() =>
      expect(mcpHarness.endRealtimeMediaSession).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(transport.closeCount).toBe(1);
    expect(processor.closeCount).toBe(1);
    await coordinator.close();
  });

  it('releases the lease on setup failure before context preparation', async () => {
    const mcpHarness = createMcpHarness({
      accept: async () => ({
        transport: {
          kind: 'unknown',
          descriptor: { ...descriptor, profile: 'unsupported' },
        },
      }),
    });
    const { coordinator, host } = setup({ mcp: mcpHarness });
    await coordinator.start();
    await mcpHarness.notify(offered());
    const lease = await host.nextLease();

    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));
    expect(lease.releaseCount).toBe(1);
    await expect(lease.closed).resolves.toEqual({
      type: 'released',
      reason: 'realtime-session-ended',
    });
    await coordinator.close();
  });

  it('rolls back context that finishes bootstrapping after teardown', async () => {
    vi.useFakeTimers();
    const pendingBootstrap = deferred<PreparedInferenceContextHandle>();
    const bootstrapStarted = deferred<void>();
    let preparedHandle: PreparedInferenceContextHandle | undefined;
    const host = createDeterministicConversationHost();
    const acquireLease = host.acquireInteractionLease.bind(host);
    vi.spyOn(host, 'acquireInteractionLease').mockImplementation(
      async (request) => {
        const lease = await acquireLease(request);
        preparedHandle = await lease.bootstrap();
        vi.spyOn(lease, 'bootstrap').mockImplementation(() => {
          bootstrapStarted.resolve(undefined);
          return pendingBootstrap.promise;
        });
        return lease;
      },
    );
    const { coordinator, mcpHarness } = setup({ host });
    try {
      await coordinator.start();
      await mcpHarness.notify(offered());
      const lease = await host.nextLease();
      await bootstrapStarted.promise;

      await mcpHarness.notify(ended());
      const closing = coordinator.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;
      expect(lease.releaseCount).toBe(1);
      expect(lease.contextRollbacks).toBe(0);

      if (!preparedHandle) throw new Error('Expected prepared context handle');
      pendingBootstrap.resolve(preparedHandle);
      await vi.waitFor(() => expect(lease.contextRollbacks).toBe(1));
    } finally {
      vi.useRealTimers();
      await coordinator.close();
    }
  });

  it('bounds teardown while accepted-session setup is stuck', async () => {
    vi.useFakeTimers();
    const pendingAccept = deferred<RealtimeMediaClientAcceptResult>();
    const mcpHarness = createMcpHarness({
      accept: () => pendingAccept.promise,
    });
    const { coordinator, host } = setup({ mcp: mcpHarness });
    try {
      await coordinator.start();
      await mcpHarness.notify(offered());
      const lease = await host.nextLease();
      await vi.waitFor(() =>
        expect(mcpHarness.acceptRealtimeMediaSession).toHaveBeenCalledOnce(),
      );

      await mcpHarness.notify(ended());
      const closing = coordinator.close();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(lease.releaseCount).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await closing;

      expect(lease.releaseCount).toBe(1);
      expect(coordinator.getActiveSessionCount()).toBe(0);
    } finally {
      pendingAccept.resolve({
        transport: { kind: 'livekit-room', descriptor },
      });
      await Promise.resolve();
      vi.useRealTimers();
    }
  });

  it('acquires a fresh lease for a session offered after the previous one ended', async () => {
    const { coordinator, mcpHarness, host } = setup();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const first = await host.nextLease();
    await mcpHarness.notify(ended());
    await vi.waitFor(() => expect(coordinator.getActiveSessionCount()).toBe(0));

    await mcpHarness.notify(offered('session-2'));
    const second = await host.nextLease();
    expect(second.id).not.toBe(first.id);
    await vi.waitFor(() => expect(second.commits).toHaveLength(1));

    await coordinator.close();
    expect(first.releaseCount).toBe(1);
    expect(second.releaseCount).toBe(1);
  });

  it('closes active sessions and itself idempotently', async () => {
    const { coordinator, connector, mcpHarness, processorFactory } = setup();
    await coordinator.start();
    await coordinator.start();
    await mcpHarness.notify(offered());
    const transport = await connector.nextTransport();
    const processor = await processorFactory.nextProcessor();

    await coordinator.close();
    await coordinator.close();
    expect(mcpHarness.endRealtimeMediaSession).toHaveBeenCalledOnce();
    expect(transport.closeCount).toBe(1);
    expect(processor.closeCount).toBe(1);
    expect(coordinator.getActiveSessionCount()).toBe(0);
  });
});
