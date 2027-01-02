import type { ModuleLogger, RootLogger } from '@stagewise/logger';
import {
  type LiveKitRoomTransportDescriptor,
  type RealtimeMediaNotification,
  RealtimeMediaSessionContextSchema,
  type RealtimeMediaSessionOfferedNotificationParams,
} from '@stagewise/mcp-extension-realtime-media';

import type {
  Mcp,
  McpPushNotification,
  McpRealtimeMediaAvailability,
  McpRealtimeMediaNotification,
} from '@/mcp';
import type {
  AudioFrame,
  MediaTransport,
  MediaTransportConnector,
} from '@/media-transport';
import { BoundedAsyncQueue } from '@/media-transport/async-queue';
import { SessionInboxUrgency } from '@/session/inbox';
import type {
  ConversationHost,
  ExternalInteractionContext,
  InteractionModelMetadata,
  InteractionUpdateEnvelope,
  PreparedInferenceContextHandle,
  RealtimeConversationAttachment,
  ToolActivityListener,
} from '@/session/interaction';
import { REALTIME_SOURCE_ENV } from '@/session/interaction/commit-messages';
import {
  registerActivityStateProviders,
  setRealtimeSessionCount,
} from '@/telemetry-metrics';

import {
  type AmbienceSounds,
  CallAmbience,
  isCallAmbienceEnabled,
  loadAmbienceSounds,
} from './ambience';
import {
  DELEGATION_RECEIPT_NOTE,
  DELEGATION_TOOL,
  delegationSchema,
} from './delegation';
import type {
  RealtimeModelEvent,
  RealtimeModelSession,
  RealtimeModelSessionFactory,
} from './model-session';
import { createRealtimeVisionForCall, type RealtimeVision } from './vision';

export interface RealtimeSessionCoordinator {
  start(): Promise<void>;
  close(): Promise<void>;
  getActiveSessionCount(): number;
}

export interface RealtimeSessionCoordinatorDependencies {
  logging: RootLogger;
  mcp: Mcp;
  mediaTransportConnector: MediaTransportConnector<LiveKitRoomTransportDescriptor>;
  processorFactory: RealtimeModelSessionFactory;
  /** Owner of canonical history, tools, and the generation lane. */
  conversationHost: ConversationHost;
  /** Resolves provider factory and model metadata as one per-call snapshot. */
  resolveCallConfiguration?: () => {
    model: InteractionModelMetadata;
    processorFactory: RealtimeModelSessionFactory;
  };
  /** Resolves non-secret model metadata for each new call. */
  resolveModel?: () => InteractionModelMetadata;
  /** @deprecated Static model compatibility for tests/callers. */
  model?: InteractionModelMetadata;
  now?: () => number;
  /** Builds the per-call video lane; undefined disables video for that call. */
  createVision?: typeof createRealtimeVisionForCall;
  /** Default-session tool activity, rendered as call ambience. */
  onToolActivity?: (listener: ToolActivityListener) => () => void;
  /** Defaults to the `KLEX_VOICE_AMBIENCE` kill switch. */
  ambienceEnabled?: boolean;
  /** Decodes the call ambience clips; cached after the first call. */
  loadAmbienceSounds?: () => Promise<AmbienceSounds>;
}

const TEARDOWN_PHASE_TIMEOUT_MS = 5_000;
/**
 * Reserved before offer expiry for voice-provider startup and accept. A
 * briefing that runs to its deadline still leaves this much for the provider
 * handshake, which can take several seconds.
 */
const PICKUP_MARGIN_MS = 7_000;
const MAX_CONSECUTIVE_DELIVERY_FAILURES = 3;
const MAX_RECORDED_EVENT_IDS = 4096;

interface ActiveRealtimeSession {
  key: string;
  namespace: string;
  sessionId: string;
  controller: AbortController;
  acquisitionController: AbortController;
  accepted: boolean;
  endSent: boolean;
  failureReason?: string;
  endReason?: string;
  transport?: MediaTransport;
  processor?: RealtimeModelSession;
  vision?: RealtimeVision;
  ambience?: CallAmbience;
  /** `closed` of every other Klex agent's audio source still in the call. */
  peerAgents: Set<Promise<unknown>>;
  stopToolActivity?: () => void;
  lease?: RealtimeConversationAttachment;
  contextHandle?: PreparedInferenceContextHandle;
  callConfiguration?: {
    model: InteractionModelMetadata;
    processorFactory: RealtimeModelSessionFactory;
  };
  contextSettled: boolean;
  externalContext?: ExternalInteractionContext;
  contextInvalid?: boolean;
  startRecorded?: boolean;
  recordedEvents?: Set<string>;
  mcpEvents: BoundedAsyncQueue<InteractionUpdateEnvelope>;
  mcpEventIds: Set<string>;
  mcpEventCount: number;
  pendingMcpEvents: number;
  setup?: Promise<void>;
  modelEventTask?: Promise<void>;
  tasks: Promise<void>[];
  finish?: Promise<void>;
}

class RealtimeSessionCoordinatorModule implements RealtimeSessionCoordinator {
  private readonly sessions = new Map<string, ActiveRealtimeSession>();
  private started = false;
  private notificationUnsubscribe: (() => void) | undefined;
  private availabilityUnsubscribe: (() => void) | undefined;
  private pushUnsubscribe: (() => void) | undefined;
  private unregisterActivityProvider: (() => void) | undefined;

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      mcp: Mcp;
      mediaTransportConnector: MediaTransportConnector<LiveKitRoomTransportDescriptor>;
      processorFactory: RealtimeModelSessionFactory;
      conversationHost: ConversationHost;
      resolveCallConfiguration: () => {
        model: InteractionModelMetadata;
        processorFactory: RealtimeModelSessionFactory;
      };
      now: () => number;
      createVision: typeof createRealtimeVisionForCall;
      onToolActivity?: (listener: ToolActivityListener) => () => void;
      ambienceEnabled: boolean;
      loadAmbienceSounds: () => Promise<AmbienceSounds>;
    },
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      this.unregisterActivityProvider = registerActivityStateProviders({
        getRealtimeSessionCount: () => this.sessions.size,
      });
      this.pushUnsubscribe = this.deps.mcp.onPushNotification((event) =>
        this.handlePushNotification(event),
      );
      this.notificationUnsubscribe = this.deps.mcp.onRealtimeMediaNotification(
        (event) => this.handleNotification(event),
      );
      this.availabilityUnsubscribe = this.deps.mcp.onRealtimeMediaAvailability(
        (event) => this.handleAvailability(event),
      );
      this.deps.logger.info('Realtime session coordinator started');
    } catch (error) {
      this.started = false;
      try {
        this.detachLifecycleResources();
      } catch {
        // Preserve the startup error after attempting every cleanup action.
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    this.started = false;
    let cleanupError: unknown;
    try {
      this.detachLifecycleResources();
    } catch (error) {
      cleanupError = error;
    }
    if (this.sessions.size > 0) {
      await Promise.allSettled(
        [...this.sessions.values()].map((session) =>
          this.finishSession(session, { notifyRemote: session.accepted }),
        ),
      );
    }
    this.deps.logger.info('Realtime session coordinator stopped');
    if (cleanupError) throw cleanupError;
  }

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  private detachLifecycleResources(): void {
    let cleanupError: unknown;
    const cleanup = (action: (() => void) | undefined): void => {
      if (!action) return;
      try {
        action();
      } catch (error) {
        cleanupError ??= error;
      }
    };
    const pushUnsubscribe = this.pushUnsubscribe;
    this.pushUnsubscribe = undefined;
    const notificationUnsubscribe = this.notificationUnsubscribe;
    const availabilityUnsubscribe = this.availabilityUnsubscribe;
    const unregisterActivityProvider = this.unregisterActivityProvider;
    this.notificationUnsubscribe = undefined;
    this.availabilityUnsubscribe = undefined;
    this.unregisterActivityProvider = undefined;
    cleanup(pushUnsubscribe);
    cleanup(notificationUnsubscribe);
    cleanup(availabilityUnsubscribe);
    cleanup(unregisterActivityProvider);
    if (cleanupError) throw cleanupError;
  }

  private handlePushNotification(notification: McpPushNotification): void {
    if (!this.started) return;
    const sessionId = notification.event.data?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.trim()) return;
    if (
      notification.occurrence &&
      notification.occurrence.data.sessionId !== sessionId
    )
      return;
    const session = this.sessions.get(
      sessionKey(notification.namespace, sessionId),
    );
    if (
      !session ||
      session.namespace !== notification.namespace ||
      session.sessionId !== sessionId ||
      session.finish ||
      session.controller.signal.aborted
    )
      return;
    const eventId = `${notification.namespace}:${notification.event.eventId}`;
    if (session.mcpEventIds.has(eventId)) return;
    // Voice must never hold up durable MCP ingestion/acknowledgement.
    // End the voice attachment explicitly rather than silently losing events.
    if (session.pendingMcpEvents >= 256 || session.mcpEventIds.size >= 4096) {
      this.failSession(
        session,
        new Error('MCP voice context capacity exceeded'),
        'MCP voice context forwarding failed',
      );
      return;
    }
    const serialized = JSON.stringify(
      notification.occurrence ?? notification.event,
    );
    const text =
      serialized.length > 32_000
        ? `${serialized.slice(0, 32_000)}\n[Event truncated to 32000 characters]`
        : serialized;
    session.mcpEventIds.add(eventId);
    session.pendingMcpEvents++;
    void session.mcpEvents
      .push({
        sequence: ++session.mcpEventCount,
        eventId,
        requestResponse: false,
        event: {
          eventId,
          sourceEnv: notification.namespace,
          urgency: SessionInboxUrgency.Default,
          context: {
            sourceEnv: notification.namespace,
            metadata: { kind: 'call-host-mcp-event' },
            content: [{ type: 'text', text }],
          },
        },
      })
      .catch(() => undefined);
  }

  private async forwardMcpEvents(
    session: ActiveRealtimeSession,
    processor: RealtimeModelSession,
  ): Promise<void> {
    let failures = 0;
    try {
      for await (const update of session.mcpEvents) {
        session.pendingMcpEvents--;
        if (session.finish || session.controller.signal.aborted) return;
        // Passive context: a lost event is tolerable, a voice that keeps
        // refusing input is not.
        try {
          await processor.sendUpdate(update);
          failures = 0;
        } catch (error) {
          if (++failures >= MAX_CONSECUTIVE_DELIVERY_FAILURES) throw error;
          this.deps.logger.warn(
            {
              error,
              namespace: session.namespace,
              externalMediaSessionId: session.sessionId,
              eventId: update.eventId,
            },
            'Realtime MCP context delivery failed; call continues',
          );
        }
      }
    } catch (error) {
      if (!session.finish && !session.controller.signal.aborted)
        this.failSession(session, error, 'MCP voice context forwarding failed');
    }
  }

  private async handleNotification(
    event: McpRealtimeMediaNotification,
  ): Promise<void> {
    if (!this.started) return;
    const notification: RealtimeMediaNotification = event.notification;
    if (notification.method === 'io.stagewise/realtime-media/session-offered') {
      this.handleOffer(event.namespace, notification.params);
      return;
    }
    const session = this.sessions.get(
      sessionKey(event.namespace, notification.params.sessionId),
    );
    if (!session) return;
    session.endReason = notification.params.reason;
    void this.finishSession(session, { notifyRemote: false });
  }

  private handleOffer(
    namespace: string,
    offer: RealtimeMediaSessionOfferedNotificationParams,
  ): void {
    const key = sessionKey(namespace, offer.sessionId);
    if (this.sessions.has(key)) return;
    const parsedContext =
      offer.context === undefined
        ? undefined
        : RealtimeMediaSessionContextSchema.safeParse(offer.context);
    if (parsedContext?.success) freezeContext(parsedContext.data);
    const session: ActiveRealtimeSession = {
      key,
      namespace,
      sessionId: offer.sessionId,
      controller: new AbortController(),
      acquisitionController: new AbortController(),
      accepted: false,
      peerAgents: new Set(),
      endSent: false,
      contextSettled: false,
      ...(parsedContext?.success && { externalContext: parsedContext.data }),
      ...(parsedContext && !parsedContext.success && { contextInvalid: true }),
      mcpEvents: new BoundedAsyncQueue(256),
      mcpEventIds: new Set(),
      mcpEventCount: 0,
      pendingMcpEvents: 0,
      tasks: [],
    };
    this.sessions.set(key, session);
    setRealtimeSessionCount(this.sessions.size);
    session.setup = this.activateSession(session, offer).catch(
      (error: unknown) => {
        if (!session.controller.signal.aborted) {
          this.failSession(session, error, 'Realtime session setup failed');
        }
      },
    );
  }

  private async activateSession(
    session: ActiveRealtimeSession,
    offer: RealtimeMediaSessionOfferedNotificationParams,
  ): Promise<void> {
    if (Date.parse(offer.expiresAt) <= this.deps.now()) {
      await this.deps.mcp.rejectRealtimeMediaSession(
        session.namespace,
        session.sessionId,
      );
      void this.finishSession(session, { notifyRemote: false });
      return;
    }

    if (session.contextInvalid) {
      this.deps.logger.warn(
        {
          namespace: session.namespace,
          sessionId: session.sessionId,
          code: 'invalid-session-context',
        },
        'Rejecting realtime session offer: invalid context',
      );
      await this.deps.mcp.rejectRealtimeMediaSession(
        session.namespace,
        session.sessionId,
      );
      void this.finishSession(session, { notifyRemote: false });
      return;
    }

    session.callConfiguration = this.deps.resolveCallConfiguration();
    // Decoding runs alongside briefing and provider startup.
    const ambienceSounds = this.loadAmbienceSounds();

    // The session reads the deadline against the wall clock, not `deps.now`.
    const lease = await this.acquireLease(
      session,
      Date.now() +
        Date.parse(offer.expiresAt) -
        this.deps.now() -
        PICKUP_MARGIN_MS,
    );
    if (!lease) return;
    session.lease = lease;
    if (session.controller.signal.aborted) return;

    const handle = await lease.bootstrap();
    if (session.controller.signal.aborted) {
      handle.rollback();
      return;
    }
    session.contextHandle = handle;

    const processor = await (
      session.callConfiguration?.processorFactory ?? this.deps.processorFactory
    ).create({
      namespace: session.namespace,
      sessionId: session.sessionId,
      signal: session.controller.signal,
      context: handle.context,
      video: this.deps.mcp.realtimeMediaVideoNegotiated(session.namespace),
    });
    session.processor = processor;
    if (session.controller.signal.aborted) {
      await processor.close();
      return;
    }
    // Keep the call ringing while briefing and voice-provider startup run.
    // Preparation can outlive the offer; never accept an expired call.
    if (Date.parse(offer.expiresAt) <= this.deps.now()) {
      void this.finishSession(session, { notifyRemote: true });
      return;
    }
    const accepted = await this.deps.mcp.acceptRealtimeMediaSession(
      session.namespace,
      session.sessionId,
    );
    session.accepted = true;
    if (session.controller.signal.aborted) return;
    const descriptor = liveKitDescriptorFrom(accepted.transport);
    const transport = await this.deps.mediaTransportConnector.connect(
      descriptor,
      { signal: session.controller.signal },
    );
    session.transport = transport;
    if (session.controller.signal.aborted) {
      await transport.close();
      return;
    }
    this.settleContext(session, 'commit');

    const startedTimestamp = this.timestamp();
    const startedEventId = `realtime:${session.namespace}:${session.sessionId}:started`;
    lease.record({
      type: 'session-started',
      eventId: startedEventId,
      timestamp: startedTimestamp,
    });
    session.startRecorded = true;

    // Voice never waits for ambience; it attaches once its clips are decoded.
    let lastDirectWrite: Promise<unknown> = Promise.resolve();
    void ambienceSounds.then((sounds) =>
      this.startAmbience(session, transport, sounds, lastDirectWrite),
    );
    const modelEventTask = this.consumeModelEvents(session, lease, processor);
    session.modelEventTask = modelEventTask;
    session.tasks.push(
      this.discoverAudioSources(session, transport, processor),
      this.monitorLease(session, lease),
      this.pipeAudio(
        session,
        processor.audioOutput,
        (frame) => {
          if (session.ambience) return session.ambience.write(frame);
          const write = transport.audioOutput.write(frame);
          lastDirectWrite = write.catch(() => undefined);
          return write;
        },
        'Realtime audio output failed',
      ),
      this.monitorTransport(session, transport),
      this.monitorProcessor(session, processor),
    );
    const vision = this.deps.mcp.realtimeMediaVideoNegotiated(session.namespace)
      ? this.deps.createVision({
          logger: this.deps.logger,
          sources: transport.videoSources,
          input: processor.videoInput,
        })
      : undefined;
    if (vision) {
      session.vision = vision;
      session.tasks.push(vision.run());
    }
    await processor.sendUpdate({
      sequence: 0,
      eventId: startedEventId,
      modelText: handle.context.startupUserGreeting ?? 'Hi',
      event: {
        eventId: startedEventId,
        sourceEnv: REALTIME_SOURCE_ENV,
        urgency: SessionInboxUrgency.Default,
        context: {
          sourceEnv: REALTIME_SOURCE_ENV,
          metadata: {
            kind: 'realtime-session-started',
            timestamp: startedTimestamp,
          },
          content: [
            {
              type: 'text',
              text: 'Voice call connected. Participants can hear you now.',
            },
          ],
        },
      },
      requestResponse: true,
    });
    session.tasks.push(
      this.forwardMcpEvents(session, processor),
      this.forwardUpdates(session, lease, processor),
    );
    this.deps.logger.info(
      {
        namespace: session.namespace,
        externalMediaSessionId: session.sessionId,
        canonicalSessionId: 'default',
        leaseId: lease.id,
        historyRevision: handle.context.historyRevision,
        updateWatermark: handle.context.updateWatermark,
      },
      'Realtime session active',
    );
  }

  private async acquireLease(
    session: ActiveRealtimeSession,
    deadline: number,
  ): Promise<RealtimeConversationAttachment | undefined> {
    try {
      return await this.deps.conversationHost.attachRealtime!({
        mode: 'realtime',
        externalSessionId: session.sessionId,
        deadline,
        ...(session.externalContext !== undefined && {
          externalContext: session.externalContext,
        }),
        namespace: session.namespace,
        signal: session.acquisitionController.signal,
        model:
          session.callConfiguration?.model ??
          this.deps.resolveCallConfiguration().model,
      });
    } catch (error) {
      if (session.acquisitionController.signal.aborted) return undefined;
      this.deps.logger.info(
        { error, namespace: session.namespace, sessionId: session.sessionId },
        'Rejecting realtime session offer: no interaction lease available',
      );
      await this.deps.mcp
        .rejectRealtimeMediaSession(session.namespace, session.sessionId)
        .catch((rejectError: unknown) => {
          this.deps.logger.warn(
            {
              error: rejectError,
              namespace: session.namespace,
              sessionId: session.sessionId,
            },
            'Realtime session rejection failed',
          );
        });
      void this.finishSession(session, { notifyRemote: false });
      return undefined;
    }
  }

  private async forwardUpdates(
    session: ActiveRealtimeSession,
    lease: RealtimeConversationAttachment,
    processor: RealtimeModelSession,
  ): Promise<void> {
    let failures = 0;
    try {
      for await (const update of lease.updates) {
        if (session.finish || session.controller.signal.aborted) return;
        if (!lease.isCurrent(update)) continue;
        if (!processor.sendDelivery)
          throw new Error('Provider does not implement voice delivery');
        // A provider that is gone ends the call through monitorProcessor;
        // one failed delivery must not hang up a working call, but a voice
        // that keeps refusing deliveries can no longer report Chat's work.
        // A failed update is retried rather than skipped: Chat has no other
        // way to learn its result went unheard.
        const isCurrent = () =>
          !session.finish &&
          !session.controller.signal.aborted &&
          lease.isCurrent(update);
        while (isCurrent()) {
          try {
            await processor.sendDelivery(update, isCurrent);
            failures = 0;
            break;
          } catch (error) {
            if (++failures >= MAX_CONSECUTIVE_DELIVERY_FAILURES) throw error;
            this.deps.logger.warn(
              {
                error,
                namespace: session.namespace,
                externalMediaSessionId: session.sessionId,
                updateSequence: update.sequence,
                kind: update.kind,
              },
              'Realtime voice delivery failed; retrying',
            );
          }
        }
      }
    } catch (error) {
      if (!session.controller.signal.aborted)
        this.failSession(session, error, 'Realtime update forwarding failed');
    }
  }

  private async consumeModelEvents(
    session: ActiveRealtimeSession,
    lease: RealtimeConversationAttachment,
    processor: RealtimeModelSession,
  ): Promise<void> {
    try {
      for await (const event of processor.events) {
        if (session.controller.signal.aborted) return;
        await this.handleModelEvent(lease, processor, event, session);
      }
    } catch (error) {
      if (!session.controller.signal.aborted)
        this.failSession(
          session,
          error,
          'Realtime model event handling failed',
        );
    }
  }

  private async handleModelEvent(
    lease: RealtimeConversationAttachment,
    processor: RealtimeModelSession,
    event: RealtimeModelEvent,
    session?: ActiveRealtimeSession,
  ): Promise<void> {
    // Final transcripts may drain during close, but cannot authorize more work.
    if (
      session?.finish &&
      (event.type === 'tool-call' || event.type === 'invalid-tool-call')
    ) {
      await processor.sendToolResult({
        executionId:
          event.type === 'tool-call'
            ? event.request.executionId
            : event.result.executionId,
        status: 'error',
        code: 'invalid-input',
        error: 'Call ended; no new work accepted.',
        retryable: false,
      });
      return;
    }
    if (event.type === 'invalid-tool-call') {
      await processor.sendToolResult(event.result);
      return;
    }
    if (event.type !== 'tool-call' && session) {
      // Deduplicate against recent ids only: a long call must keep recording
      // instead of failing once it has produced many transcripts.
      session.recordedEvents ??= new Set();
      if (session.recordedEvents.has(event.eventId)) return;
      if (session.recordedEvents.size >= MAX_RECORDED_EVENT_IDS) {
        const oldest = session.recordedEvents.values().next().value;
        if (oldest !== undefined) session.recordedEvents.delete(oldest);
      }
      session.recordedEvents.add(event.eventId);
    }
    if (event.type === 'approximate-transcript-group') {
      lease.record({
        ...event,
        timestamp: this.timestamp(),
      });
      return;
    }
    if (event.type !== 'tool-call') {
      lease.record({
        type: event.type,
        eventId: event.eventId,
        timestamp: this.timestamp(),
        text: event.text,
        ...(event.interrupted !== undefined && {
          interrupted: event.interrupted,
        }),
        ...(event.delta && { delta: true }),
      });
      return;
    }
    let result: import('@/session/interaction').InteractionToolResult;
    try {
      if (event.request.name !== DELEGATION_TOOL.name)
        throw new Error('Execution tools are forbidden');
      const input = delegationSchema.parse(event.request.input);
      const image = session?.vision?.snapshot?.();
      const noFrame =
        '\n[No fresh visual frame is available; do not assume the default agent can see the scene.]';
      const request = lease.submit({
        ...input,
        text: image
          ? input.text
          : `${input.text.slice(0, 16_000 - noFrame.length)}${noFrame}`,
        image,
        eventId: event.eventId,
      });
      result = {
        executionId: event.request.executionId,
        status: 'success',
        output: {
          status: 'accepted',
          callId: request.callId,
          requestId: request.requestId,
          revision: request.revision,
          note: DELEGATION_RECEIPT_NOTE,
        },
      };
    } catch {
      result = {
        executionId: event.request.executionId,
        status: 'error',
        code: 'invalid-input',
        error: 'Delegation invalid or unavailable; no new work accepted.',
        retryable: true,
      };
    }
    await processor.sendToolResult(result);
  }

  private async monitorLease(
    session: ActiveRealtimeSession,
    lease: RealtimeConversationAttachment,
  ): Promise<void> {
    await lease.closed;
    if (session.controller.signal.aborted) return;
    void this.finishSession(session, { notifyRemote: session.accepted });
  }

  private async releaseLease(session: ActiveRealtimeSession): Promise<void> {
    const lease = session.lease;
    if (!lease) return;
    session.lease = undefined;
    const reason = session.failureReason ?? session.endReason;
    // An end marker without its start would describe a call Chat never saw.
    const finalEvent = session.startRecorded
      ? {
          type: 'session-ended' as const,
          eventId: `realtime:${session.namespace}:${session.sessionId}:ended`,
          timestamp: this.timestamp(),
          ...(reason !== undefined && { reason }),
        }
      : undefined;
    try {
      if (finalEvent) lease.record(finalEvent);
    } catch (error) {
      this.deps.logger.warn({ error }, 'Final voice observation unavailable');
    } finally {
      lease.detach('realtime-session-ended');
    }
  }

  private settleContext(
    session: ActiveRealtimeSession,
    outcome: 'commit' | 'rollback',
  ): void {
    if (session.contextSettled || !session.contextHandle) return;
    session.contextSettled = true;
    if (outcome === 'commit') session.contextHandle.commit();
    else session.contextHandle.rollback();
  }

  private timestamp(): string {
    return new Date(this.deps.now()).toISOString();
  }

  private async loadAmbienceSounds(): Promise<AmbienceSounds | undefined> {
    if (!this.deps.ambienceEnabled) return undefined;
    try {
      return await this.deps.loadAmbienceSounds();
    } catch (error) {
      this.deps.logger.warn({ error }, 'Call ambience unavailable');
      return undefined;
    }
  }

  private startAmbience(
    session: ActiveRealtimeSession,
    transport: MediaTransport,
    sounds: AmbienceSounds | undefined,
    pendingVoice: Promise<unknown>,
  ): void {
    // Teardown may have started while the clips were decoding.
    if (!sounds || session.finish || session.controller.signal.aborted) return;
    const ambience = new CallAmbience({
      write: (frame) => transport.audioOutput.write(frame),
      sounds,
      after: pendingVoice,
    });
    session.ambience = ambience;
    this.deps.logger.info(
      { peerAgents: session.peerAgents.size },
      'Call ambience started',
    );
    for (const closed of session.peerAgents) {
      const release = ambience.addPeerAgent();
      void closed.then(release, release);
    }
    session.stopToolActivity = this.deps.onToolActivity?.((event) =>
      ambience.handleToolActivity(event),
    );
  }

  private stopAmbience(session: ActiveRealtimeSession): void {
    session.stopToolActivity?.();
    session.stopToolActivity = undefined;
    session.ambience?.close();
  }

  private async discoverAudioSources(
    session: ActiveRealtimeSession,
    transport: MediaTransport,
    processor: RealtimeModelSession,
  ): Promise<void> {
    try {
      for await (const source of transport.audioSources) {
        if (session.finish || session.controller.signal.aborted) return;
        if (source.metadata.klexAgent) {
          const closed = source.closed;
          session.peerAgents.add(closed);
          const forget = () => session.peerAgents.delete(closed);
          void closed.then(forget, forget);
          if (session.ambience) {
            const release = session.ambience.addPeerAgent();
            void closed.then(release, release);
          }
        }
        await processor.audioInputs.attach(source);
      }
    } catch (error) {
      if (!session.controller.signal.aborted)
        this.failSession(session, error, 'Realtime media input failed');
    }
  }

  private async pipeAudio(
    session: ActiveRealtimeSession,
    readable: AsyncIterable<AudioFrame>,
    write: (frame: AudioFrame) => Promise<void>,
    failureMessage: string,
  ): Promise<void> {
    try {
      for await (const frame of readable) {
        if (session.finish || session.controller.signal.aborted) return;
        await write(frame);
      }
    } catch (error) {
      if (!session.controller.signal.aborted)
        this.failSession(session, error, failureMessage);
    }
  }

  private async monitorTransport(
    session: ActiveRealtimeSession,
    transport: MediaTransport,
  ): Promise<void> {
    const closure = await transport.closed;
    if (session.controller.signal.aborted) return;
    if (closure.type === 'failed')
      this.failSession(
        session,
        closure.error,
        'Realtime media transport failed',
      );
    else void this.finishSession(session, { notifyRemote: true });
  }

  private async monitorProcessor(
    session: ActiveRealtimeSession,
    processor: RealtimeModelSession,
  ): Promise<void> {
    const closure = await processor.closed;
    if (session.controller.signal.aborted) return;
    if (closure.type === 'failed')
      this.failSession(
        session,
        closure.error,
        'Realtime audio processor failed',
      );
    else void this.finishSession(session, { notifyRemote: true });
  }

  private failSession(
    session: ActiveRealtimeSession,
    error: unknown,
    message: string,
  ): void {
    if (session.finish) return;
    session.failureReason =
      error instanceof Error && error.message.trim()
        ? `${message}: ${error.message}`
        : message;
    const metadata = session.externalContext?.metadata;
    this.deps.logger.warn(
      {
        error,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
        namespace: session.namespace,
        externalMediaSessionId: session.sessionId,
        canonicalSessionId: 'default',
        leaseId: session.lease?.id,
        accepted: session.accepted,
        source: metadata?.source,
        callId: metadata?.callId,
      },
      message,
    );
    void this.finishSession(session, { notifyRemote: true });
  }

  private async handleAvailability(
    event: McpRealtimeMediaAvailability,
  ): Promise<void> {
    if (!this.started || event.available) return;
    await Promise.allSettled(
      [...this.sessions.values()]
        .filter((session) => session.namespace === event.namespace)
        .map((session) => this.finishSession(session, { notifyRemote: false })),
    );
  }

  private finishSession(
    session: ActiveRealtimeSession,
    options: { notifyRemote: boolean },
  ): Promise<void> {
    if (session.finish) return session.finish;
    session.mcpEvents.clear({ discardPendingWriters: true });
    session.mcpEvents.close();
    session.finish = (async () => {
      this.stopAmbience(session);
      // Also cancels a briefing still running for a call that is already gone.
      session.acquisitionController.abort('realtime-session-ended');
      if (!session.processor || !session.accepted)
        session.controller.abort('realtime-session-ended');
      const setupSettled = await waitForSettlement(
        [session.setup],
        TEARDOWN_PHASE_TIMEOUT_MS,
      );
      this.stopAmbience(session);
      const lease = session.lease;
      if (!setupSettled) {
        this.logTeardownTimeout(session, lease, 'setup');
        session.controller.abort('realtime-session-ended');
      }
      const endpointsClosed = await waitForSettlement(
        [
          session.vision?.close(),
          session.processor?.close(),
          session.transport?.close(),
        ],
        TEARDOWN_PHASE_TIMEOUT_MS,
      );
      if (!endpointsClosed) {
        this.logTeardownTimeout(session, lease, 'endpoint-close');
        session.controller.abort('realtime-session-ended');
      }
      if (endpointsClosed && session.modelEventTask) {
        const modelEventsDrained = await waitForSettlement(
          [session.modelEventTask],
          TEARDOWN_PHASE_TIMEOUT_MS,
        );
        if (!modelEventsDrained)
          this.logTeardownTimeout(session, lease, 'model-event-drain');
      }
      session.controller.abort('realtime-session-ended');
      this.settleContext(session, 'rollback');
      // Releasing closes the lease, which ends the update stream the pumps
      // iterate. External endpoint cleanup must not retain generation-lane
      // ownership indefinitely when a provider or media SDK fails to close.
      await this.releaseLease(session);
      const tasksSettled = await waitForSettlement(
        session.tasks,
        TEARDOWN_PHASE_TIMEOUT_MS,
      );
      if (!tasksSettled)
        this.logTeardownTimeout(session, lease, 'background-task-drain');
      if (options.notifyRemote && !session.endSent) {
        session.endSent = true;
        const notifyRemote = session.accepted
          ? this.deps.mcp.endRealtimeMediaSession(
              session.namespace,
              session.sessionId,
            )
          : this.deps.mcp.rejectRealtimeMediaSession(
              session.namespace,
              session.sessionId,
            );
        await notifyRemote.catch((error: unknown) => {
          this.deps.logger.warn(
            {
              error,
              namespace: session.namespace,
              sessionId: session.sessionId,
            },
            'Realtime session end request failed',
          );
        });
      }
      if (this.sessions.get(session.key) === session)
        this.sessions.delete(session.key);
      setRealtimeSessionCount(this.sessions.size);
      this.deps.logger.info(
        {
          namespace: session.namespace,
          externalMediaSessionId: session.sessionId,
          canonicalSessionId: 'default',
          leaseId: lease?.id,
          releaseReason: 'realtime-session-ended',
        },
        'Realtime session ended',
      );
    })();
    return session.finish;
  }

  private logTeardownTimeout(
    session: ActiveRealtimeSession,
    lease: RealtimeConversationAttachment | undefined,
    phase: string,
  ): void {
    this.deps.logger.warn(
      {
        namespace: session.namespace,
        externalMediaSessionId: session.sessionId,
        canonicalSessionId: 'default',
        leaseId: lease?.id,
        phase,
        timeoutMs: TEARDOWN_PHASE_TIMEOUT_MS,
      },
      'Realtime session teardown phase timed out',
    );
  }
}

export function createRealtimeSessionCoordinator(
  deps: RealtimeSessionCoordinatorDependencies,
): RealtimeSessionCoordinator {
  return new RealtimeSessionCoordinatorModule({
    logger: deps.logging.child({
      name: 'realtime-session',
      bindings: { module: 'realtime-session' },
    }),
    mcp: deps.mcp,
    mediaTransportConnector: deps.mediaTransportConnector,
    processorFactory: deps.processorFactory,
    conversationHost: deps.conversationHost,
    resolveCallConfiguration:
      deps.resolveCallConfiguration ??
      (() => {
        if (!deps.model) throw new Error('Realtime model is not configured');
        return {
          model: deps.resolveModel?.() ?? deps.model,
          processorFactory: deps.processorFactory,
        };
      }),
    now: deps.now ?? Date.now,
    createVision: deps.createVision ?? createRealtimeVisionForCall,
    ...(deps.onToolActivity && { onToolActivity: deps.onToolActivity }),
    ambienceEnabled: deps.ambienceEnabled ?? isCallAmbienceEnabled(),
    loadAmbienceSounds: deps.loadAmbienceSounds ?? loadAmbienceSounds,
  });
}

async function waitForSettlement(
  tasks: readonly (Promise<unknown> | undefined)[],
  timeoutMs: number,
): Promise<boolean> {
  const pending = tasks.filter(
    (task): task is Promise<unknown> => task !== undefined,
  );
  if (pending.length === 0) return true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(pending).then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/** Only called on schema-parsed data with bounded depth and node count. */
function freezeContext(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeContext(child);
    Object.freeze(value);
  }
}

function sessionKey(namespace: string, sessionId: string): string {
  return `${namespace}\u0000${sessionId}`;
}

function liveKitDescriptorFrom(
  transport: Awaited<
    ReturnType<Mcp['acceptRealtimeMediaSession']>
  >['transport'],
): LiveKitRoomTransportDescriptor {
  switch (transport.kind) {
    case 'livekit-room':
      return transport.descriptor;
    case 'unknown':
      throw new Error(
        `Unsupported media transport profile: ${transport.descriptor.profile}`,
      );
  }
}
