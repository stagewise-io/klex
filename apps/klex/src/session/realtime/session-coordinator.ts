import type { ModuleLogger, RootLogger } from '@stagewise/logger';
import {
  type LiveKitRoomTransportDescriptor,
  type RealtimeMediaNotification,
  RealtimeMediaSessionContextSchema,
  type RealtimeMediaSessionOfferedNotificationParams,
} from '@stagewise/mcp-extension-realtime-media';

import type {
  Mcp,
  McpRealtimeMediaAvailability,
  McpRealtimeMediaNotification,
} from '@/mcp';
import type {
  AudioFrame,
  MediaTransport,
  MediaTransportConnector,
} from '@/media-transport';
import { SessionInboxUrgency } from '@/session/inbox';
import type {
  ConversationHost,
  ExternalInteractionContext,
  InteractionLease,
  InteractionModelMetadata,
  InteractionUpdateEnvelope,
  PreparedInferenceContextHandle,
} from '@/session/interaction';
import { REALTIME_SOURCE_ENV } from '@/session/interaction/commit-messages';
import {
  registerActivityStateProviders,
  setRealtimeSessionCount,
} from '@/telemetry-metrics';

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
}

const TEARDOWN_PHASE_TIMEOUT_MS = 5_000;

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
  lease?: InteractionLease;
  contextHandle?: PreparedInferenceContextHandle;
  callConfiguration?: {
    model: InteractionModelMetadata;
    processorFactory: RealtimeModelSessionFactory;
  };
  contextSettled: boolean;
  externalContext?: ExternalInteractionContext;
  contextInvalid?: boolean;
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
    },
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      this.unregisterActivityProvider = registerActivityStateProviders({
        getRealtimeSessionCount: () => this.sessions.size,
      });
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
    const notificationUnsubscribe = this.notificationUnsubscribe;
    const availabilityUnsubscribe = this.availabilityUnsubscribe;
    const unregisterActivityProvider = this.unregisterActivityProvider;
    this.notificationUnsubscribe = undefined;
    this.availabilityUnsubscribe = undefined;
    this.unregisterActivityProvider = undefined;
    cleanup(notificationUnsubscribe);
    cleanup(availabilityUnsubscribe);
    cleanup(unregisterActivityProvider);
    if (cleanupError) throw cleanupError;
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
      endSent: false,
      contextSettled: false,
      ...(parsedContext?.success && { externalContext: parsedContext.data }),
      ...(parsedContext && !parsedContext.success && { contextInvalid: true }),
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

    const lease = await this.acquireLease(session);
    if (!lease) return;
    session.lease = lease;
    if (session.controller.signal.aborted) return;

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
    });
    session.processor = processor;
    if (session.controller.signal.aborted) {
      await Promise.allSettled([transport.close(), processor.close()]);
      return;
    }
    this.settleContext(session, 'commit');

    const startedTimestamp = this.timestamp();
    const startedEventId = `realtime:${session.namespace}:${session.sessionId}:started`;
    await lease.commit({
      type: 'session-started',
      eventId: startedEventId,
      timestamp: startedTimestamp,
    });

    const modelEventTask = this.consumeModelEvents(session, lease, processor);
    session.modelEventTask = modelEventTask;
    session.tasks.push(
      this.discoverAudioSources(session, transport, processor),
      this.monitorLease(session, lease),
      this.pipeAudio(
        session,
        processor.audioOutput,
        (frame) => transport.audioOutput.write(frame),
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
              text: 'A realtime voice call connected. Greet the user briefly to start the conversation. Speak only the greeting itself, without announcing or narrating that you are about to say hello.',
            },
          ],
        },
      },
      requestResponse: true,
    });
    session.tasks.push(this.forwardUpdates(session, lease, processor));
    this.deps.logger.info(
      {
        namespace: session.namespace,
        externalMediaSessionId: session.sessionId,
        canonicalSessionId: lease.sessionId,
        leaseId: lease.id,
        historyRevision: handle.context.historyRevision,
        updateWatermark: handle.context.updateWatermark,
      },
      'Realtime session active',
    );
  }

  private async acquireLease(
    session: ActiveRealtimeSession,
  ): Promise<InteractionLease | undefined> {
    try {
      return await this.deps.conversationHost.acquireInteractionLease({
        mode: 'realtime',
        externalSessionId: session.sessionId,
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
    lease: InteractionLease,
    processor: RealtimeModelSession,
  ): Promise<void> {
    try {
      for await (const update of lease.updates) {
        if (session.controller.signal.aborted) return;
        await this.forwardUpdate(
          lease,
          processor,
          update,
          session.controller.signal,
        );
      }
    } catch (error) {
      if (!session.controller.signal.aborted)
        this.failSession(session, error, 'Realtime update forwarding failed');
    }
  }

  private async forwardUpdate(
    lease: InteractionLease,
    processor: RealtimeModelSession,
    update: InteractionUpdateEnvelope,
    signal: AbortSignal,
  ): Promise<void> {
    // Shared awaited boundary covers all three provider adapters and replay logs.
    signal.throwIfAborted();
    const prepared = (await lease.prepareUpdate?.(update, signal)) ?? update;
    signal.throwIfAborted();
    await processor.sendUpdate(prepared);
    lease.acknowledgeUpdate(update.sequence);
    this.deps.logger.debug(
      {
        leaseId: lease.id,
        canonicalSessionId: lease.sessionId,
        updateSequence: update.sequence,
        eventId: update.eventId,
        requestResponse: update.requestResponse,
      },
      'Forwarded canonical update to realtime provider',
    );
  }

  private async consumeModelEvents(
    session: ActiveRealtimeSession,
    lease: InteractionLease,
    processor: RealtimeModelSession,
  ): Promise<void> {
    try {
      for await (const event of processor.events) {
        if (session.controller.signal.aborted) return;
        await this.handleModelEvent(lease, processor, event);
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
    lease: InteractionLease,
    processor: RealtimeModelSession,
    event: RealtimeModelEvent,
  ): Promise<void> {
    if (event.type === 'invalid-tool-call') {
      await processor.sendToolResult(event.result);
      return;
    }
    if (event.type === 'approximate-transcript-group') {
      await lease.commit({
        ...event,
        timestamp: this.timestamp(),
      });
      return;
    }
    if (event.type !== 'tool-call') {
      await lease.commit({
        type: event.type,
        eventId: event.eventId,
        timestamp: this.timestamp(),
        text: event.text,
        ...(event.interrupted !== undefined && {
          interrupted: event.interrupted,
        }),
      });
      return;
    }
    await lease.commit({
      type: 'tool-call',
      eventId: event.eventId,
      timestamp: this.timestamp(),
      request: event.request,
    });
    this.deps.logger.debug(
      {
        leaseId: lease.id,
        canonicalSessionId: lease.sessionId,
        toolExecutionId: event.request.executionId,
        toolName: event.request.name,
      },
      'Executing realtime tool call through canonical session',
    );
    const result = await lease.executeTool(event.request);
    const committed = await lease.commit({
      type: 'tool-result',
      eventId: `${event.eventId}:result`,
      timestamp: this.timestamp(),
      result,
    });
    if (committed?.contextText)
      await processor.sendUpdate({
        sequence: 0,
        eventId: `${event.eventId}:memory-context`,
        requestResponse: false,
        event: {
          eventId: `${event.eventId}:memory-context`,
          sourceEnv: REALTIME_SOURCE_ENV,
          urgency: SessionInboxUrgency.Default,
          context: {
            sourceEnv: REALTIME_SOURCE_ENV,
            metadata: { kind: 'memory-context' },
            content: [{ type: 'text', text: committed.contextText }],
          },
        },
      });
    await processor.sendToolResult(result);
  }

  private async monitorLease(
    session: ActiveRealtimeSession,
    lease: InteractionLease,
  ): Promise<void> {
    const closure = await lease.closed;
    if (session.controller.signal.aborted) return;
    if (closure.type === 'failed') {
      this.failSession(session, closure.error, 'Realtime interaction failed');
      return;
    }
    if (closure.type === 'revoked') {
      this.deps.logger.info(
        {
          namespace: session.namespace,
          externalMediaSessionId: session.sessionId,
          canonicalSessionId: lease.sessionId,
          leaseId: lease.id,
          releaseReason: closure.reason,
        },
        'Realtime interaction lease revoked',
      );
    }
    void this.finishSession(session, { notifyRemote: session.accepted });
  }

  private async releaseLease(session: ActiveRealtimeSession): Promise<void> {
    const lease = session.lease;
    if (!lease) return;
    session.lease = undefined;
    const reason = session.failureReason ?? session.endReason;
    const finalEvent =
      session.accepted || session.failureReason !== undefined
        ? {
            type: 'session-ended' as const,
            eventId: `realtime:${session.namespace}:${session.sessionId}:ended`,
            timestamp: this.timestamp(),
            ...(reason !== undefined && { reason }),
          }
        : undefined;
    await lease
      .release('realtime-session-ended', finalEvent)
      .catch((error: unknown) => {
        this.deps.logger.warn(
          {
            error,
            namespace: session.namespace,
            externalMediaSessionId: session.sessionId,
            canonicalSessionId: lease.sessionId,
            leaseId: lease.id,
            releaseReason: 'realtime-session-ended',
          },
          'Realtime interaction lease release failed',
        );
      });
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

  private async discoverAudioSources(
    session: ActiveRealtimeSession,
    transport: MediaTransport,
    processor: RealtimeModelSession,
  ): Promise<void> {
    try {
      for await (const source of transport.audioSources) {
        if (session.controller.signal.aborted) return;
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
        if (session.controller.signal.aborted) return;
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
        canonicalSessionId: session.lease?.sessionId,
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
    session.finish = (async () => {
      if (!session.lease)
        session.acquisitionController.abort('realtime-session-ended');
      if (!session.processor)
        session.controller.abort('realtime-session-ended');
      const setupSettled = await waitForSettlement(
        [session.setup],
        TEARDOWN_PHASE_TIMEOUT_MS,
      );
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
          canonicalSessionId: lease?.sessionId,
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
    lease: InteractionLease | undefined,
    phase: string,
  ): void {
    this.deps.logger.warn(
      {
        namespace: session.namespace,
        externalMediaSessionId: session.sessionId,
        canonicalSessionId: lease?.sessionId,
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
