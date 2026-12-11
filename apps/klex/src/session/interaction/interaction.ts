import { randomUUID } from 'node:crypto';

import {
  mcpCallKey,
  type ToolActivityEvent,
  type ToolActivityListener,
} from './active-tool-calls';

export type RealtimeDeliveryPolicy = 'silent' | 'when-idle' | 'interrupt';
export type RealtimeRequestState =
  | 'accepted'
  | 'active'
  | 'waiting-for-clarification'
  | 'completed'
  | 'failed'
  | 'cancellation-requested'
  | 'cancelled';

export interface RealtimeRequest {
  readonly callId: string;
  readonly requestId: string;
  readonly revision: number;
  readonly eventId: string;
  readonly intent: 'task' | 'correction' | 'cancel';
  readonly text: string;
  readonly state: RealtimeRequestState;
  readonly image?: {
    readonly data: string;
    readonly mimeType: string;
    readonly capturedAt: number;
    readonly sources: string;
  };
}

export interface RealtimeDelegation {
  readonly image?: RealtimeRequest['image'];
  readonly eventId: string;
  readonly intent: 'task' | 'correction' | 'cancel';
  readonly text: string;
  readonly requestId?: string;
  readonly revision?: number;
}

export interface RealtimeOutput {
  readonly callId: string;
  readonly requestId?: string;
  readonly revision?: number;
  readonly eventId: string;
  readonly kind:
    | 'progress'
    | 'clarification'
    | 'result'
    | 'failure'
    | 'context'
    | 'cancelled';
  readonly text: string;
  readonly delivery: RealtimeDeliveryPolicy;
}

export interface RealtimeDelivery extends RealtimeOutput {
  readonly sequence: number;
}

export type RealtimeDeliveryStatus =
  | 'accepted'
  | 'detached'
  | 'stale'
  | 'unavailable'
  | 'overflow';

export interface RealtimeAttachment {
  readonly id: string;
  readonly updates: AsyncIterable<RealtimeDelivery>;
  /**
   * Resolves once deliveries stop. The call keeps its slot until `detach`, so
   * a hangup does not let another call attach while this one still drains.
   */
  readonly closed: Promise<string>;
  readonly watermark: number;
  submit(input: RealtimeDelegation): RealtimeRequest;
  isCurrent(update: RealtimeDelivery): boolean;
  detach(reason?: string): void;
}

export interface Interaction {
  attach(callId: string): RealtimeAttachment;
  registerEndpoint(accept: (request: RealtimeRequest) => void): {
    publish(output: RealtimeOutput): RealtimeDeliveryStatus;
    endCall(callId: string): RealtimeDeliveryStatus;
    close(): void;
  };
  requests(): readonly RealtimeRequest[];
  /** The attached call while it still accepts deliveries. */
  readonly activeCallId: string | undefined;
  beginDrain(): void;
  /** Relays the default session's tool activity to voice-call observers. */
  reportToolActivity(event: ToolActivityEvent): void;
  /** Also replays the MCP calls already running to the new listener. */
  onToolActivity(listener: ToolActivityListener): () => void;
  /** Ends every relayed MCP call, for a session that closes mid-call. */
  resetToolActivity(): void;
}

interface Call {
  id: string;
  queue: RealtimeDelivery[];
  reader?: (result: IteratorResult<RealtimeDelivery>) => void;
  /**
   * Ends deliveries and resolves `closed`, but keeps the call attached so the
   * voice side can still drain and record its final observations.
   */
  stop(reason: string): void;
  /** Stops deliveries and releases the call slot. */
  close(reason: string): void;
  delivering: boolean;
  sequence: number;
  events: Map<string, RealtimeRequest>;
  outputs: Set<string>;
}

const TERMINAL = new Set<RealtimeRequestState>([
  'completed',
  'failed',
  'cancelled',
]);
const MAX_TEXT = 16_000;
const MAX_EVENTS = 4096;

class InteractionModule implements Interaction {
  private call: Call | undefined;
  private endpoint:
    | { token: symbol; accept(request: RealtimeRequest): void }
    | undefined;
  private readonly pending = new Map<string, RealtimeRequest>();
  private readonly toolActivityListeners = new Set<ToolActivityListener>();
  private readonly runningMcpCalls = new Map<
    string,
    { event: Extract<ToolActivityEvent, { namespace: string }>; count: number }
  >();
  private draining = false;

  constructor(private readonly capacity: number) {}

  get activeCallId(): string | undefined {
    return this.call?.delivering ? this.call.id : undefined;
  }

  reportToolActivity(event: ToolActivityEvent): void {
    if (event.type === 'mcp-started' || event.type === 'mcp-ended') {
      const key = mcpCallKey(event);
      const running = this.runningMcpCalls.get(key);
      if (event.type === 'mcp-started')
        this.runningMcpCalls.set(key, {
          event,
          count: (running?.count ?? 0) + 1,
        });
      else if (!running) return;
      else if (running.count > 1) running.count -= 1;
      else this.runningMcpCalls.delete(key);
    }
    for (const listener of this.toolActivityListeners)
      notifyToolActivity(listener, event);
  }

  onToolActivity(listener: ToolActivityListener): () => void {
    this.toolActivityListeners.add(listener);
    for (const { event, count } of this.runningMcpCalls.values())
      for (let index = 0; index < count; index += 1)
        notifyToolActivity(listener, event);
    return () => {
      this.toolActivityListeners.delete(listener);
    };
  }

  resetToolActivity(): void {
    const running = [...this.runningMcpCalls.values()];
    for (const { event, count } of running)
      for (let index = 0; index < count; index += 1)
        this.reportToolActivity({ ...event, type: 'mcp-ended' });
  }

  beginDrain(): void {
    this.draining = true;
  }

  requests(): readonly RealtimeRequest[] {
    return [...this.pending.values()].map((request) => ({ ...request }));
  }

  registerEndpoint(accept: (request: RealtimeRequest) => void) {
    const token = Symbol('default-session');
    this.endpoint = { token, accept };
    return {
      endCall: (callId: string): RealtimeDeliveryStatus => {
        if (this.endpoint?.token !== token) return 'stale';
        const call = this.call;
        if (call?.id !== callId || !call.delivering) return 'detached';
        call.stop('agent-ended-call');
        return 'accepted';
      },
      publish: (output: RealtimeOutput): RealtimeDeliveryStatus =>
        this.endpoint?.token === token ? this.publish(output) : 'stale',
      close: () => {
        if (this.endpoint?.token === token) this.endpoint = undefined;
      },
    };
  }

  attach(callId: string): RealtimeAttachment {
    if (this.draining) throw new Error('Realtime admission is draining');
    if (this.call) throw new Error('A realtime call is already active');
    if (!callId || callId.length > 512)
      throw new Error('Invalid call identity');
    let resolveClosed!: (reason: string) => void;
    const closed = new Promise<string>((resolve) => {
      resolveClosed = resolve;
    });
    const call: Call = {
      id: callId,
      queue: [],
      delivering: true,
      sequence: 0,
      events: new Map(),
      outputs: new Set(),
      stop: (reason) => {
        if (!call.delivering) return;
        call.delivering = false;
        call.queue.length = 0;
        call.reader?.({ done: true, value: undefined });
        call.reader = undefined;
        resolveClosed(reason);
      },
      close: (reason) => {
        call.stop(reason);
        if (this.call === call) this.call = undefined;
      },
    };
    this.call = call;
    let iterating = false;
    return {
      id: callId,
      closed,
      get watermark() {
        return call.sequence;
      },
      updates: {
        [Symbol.asyncIterator]: () => {
          if (iterating)
            throw new Error('Only one voice delivery consumer is allowed');
          iterating = true;
          return {
            next: () => {
              let update = call.queue.shift();
              while (update && !this.isCurrent(call, update))
                update = call.queue.shift();
              if (update)
                return Promise.resolve({ done: false as const, value: update });
              if (!call.delivering)
                return Promise.resolve({
                  done: true as const,
                  value: undefined,
                });
              if (call.reader)
                throw new Error('Concurrent delivery reads are not allowed');
              return new Promise<IteratorResult<RealtimeDelivery>>(
                (resolve) => {
                  call.reader = resolve;
                },
              );
            },
            return: async () => {
              call.stop('consumer-closed');
              return { done: true as const, value: undefined };
            },
          };
        },
      },
      submit: (input) => this.submit(call, input),
      isCurrent: (update) => this.isCurrent(call, update),
      detach: (reason = 'detached') => call.close(reason),
    };
  }

  private isCurrent(call: Call, output: RealtimeOutput): boolean {
    if (this.call !== call || !call.delivering || output.callId !== call.id)
      return false;
    if (!output.requestId) return true;
    const request = this.pending.get(output.requestId);
    return (
      request?.callId === call.id &&
      request.revision === output.revision &&
      (request.state !== 'cancellation-requested' ||
        output.kind === 'cancelled' ||
        output.kind === 'failure')
    );
  }

  private submit(call: Call, input: RealtimeDelegation): RealtimeRequest {
    if (this.call !== call || !call.delivering)
      throw new Error('Voice attachment is detached');
    if (
      !input.eventId ||
      input.eventId.length > 512 ||
      !input.text.trim() ||
      input.text.length > MAX_TEXT
    )
      throw new Error('Invalid delegation');
    if (
      input.image &&
      (input.image.data.length > 1_400_000 ||
        input.image.mimeType !== 'image/jpeg' ||
        input.image.sources.length > 4_000)
    )
      throw new Error('Invalid visual evidence');
    const duplicate = call.events.get(input.eventId);
    if (duplicate) return { ...duplicate };
    if (!this.endpoint) throw new Error('Default session is unavailable');
    if (call.events.size >= MAX_EVENTS)
      throw new Error('Delegation event capacity reached');
    // Task-bearing speech answers an open clarification rather than starting
    // new work. Other speech starts its own request; Chat sees the call's
    // other unfinished requests and decides whether it supersedes one.
    const named = input.requestId
      ? this.pending.get(input.requestId)
      : undefined;
    // Voice models name the live request a task extends; fold it like a
    // correction. A finished or foreign one starts new work instead.
    const previous =
      input.intent !== 'task'
        ? named
        : named && named.callId === call.id && !TERMINAL.has(named.state)
          ? named
          : [...this.pending.values()].findLast(
              (request) =>
                request.callId === call.id &&
                request.state === 'waiting-for-clarification',
            );
    // Voice models often send the revision they expect to create; only an
    // older revision can be stale.
    if (
      input.intent !== 'task' &&
      (!previous ||
        previous.callId !== call.id ||
        (previous.revision !== input.revision &&
          previous.revision + 1 !== input.revision))
    )
      throw new Error(
        'Correction or cancellation requires the current request revision',
      );
    if (previous && TERMINAL.has(previous.state))
      throw new Error('Request is already finished');
    // Work left unfinished by ended calls must not block later calls.
    if (
      !previous &&
      [...this.pending.values()].filter(
        (request) => request.callId === call.id && !TERMINAL.has(request.state),
      ).length >= this.capacity
    )
      throw new Error('Request capacity reached');
    // Retain bounded identities for queued results and stale-write fencing,
    // evicting terminal ones first, then the oldest from ended calls.
    // Evicted identities remain fail-closed: publish/isCurrent require a match.
    if (this.pending.size >= this.capacity + MAX_EVENTS) {
      const evictable = (terminalOnly: boolean) => {
        for (const [id, request] of this.pending)
          if (
            (TERMINAL.has(request.state) ||
              (!terminalOnly && request.callId !== call.id)) &&
            !call.queue.some((item) => item.requestId === id)
          )
            return id;
        return undefined;
      };
      const id = evictable(true) ?? evictable(false);
      if (id) this.pending.delete(id);
    }
    const request: RealtimeRequest = {
      callId: call.id,
      requestId: previous?.requestId ?? randomUUID(),
      revision: (previous?.revision ?? 0) + 1,
      eventId: input.eventId,
      intent: previous && input.intent === 'task' ? 'correction' : input.intent,
      text: input.text.trim(),
      ...(input.image ? { image: { ...input.image } } : {}),
      state: input.intent === 'cancel' ? 'cancellation-requested' : 'accepted',
    };
    // Install before inbox acceptance: an idle model may synchronously inspect it.
    // Revisions move to the end so newest-first bounds keep current work.
    this.pending.delete(request.requestId);
    this.pending.set(request.requestId, request);
    try {
      this.endpoint.accept({ ...request });
    } catch (error) {
      if (previous) this.pending.set(previous.requestId, previous);
      else this.pending.delete(request.requestId);
      throw error;
    }
    const { image: _image, ...receipt } = request;
    call.events.set(input.eventId, receipt);
    return { ...request };
  }

  private publish(output: RealtimeOutput): RealtimeDeliveryStatus {
    if (
      !output.eventId ||
      output.eventId.length > 512 ||
      !output.text.trim() ||
      output.text.length > MAX_TEXT
    )
      return 'unavailable';
    const call = this.call;
    const request = output.requestId
      ? this.pending.get(output.requestId)
      : undefined;
    if (
      output.requestId &&
      (!request ||
        request.callId !== output.callId ||
        request.revision !== output.revision)
    )
      return 'stale';
    if (call?.id === output.callId && call.outputs.has(output.eventId))
      return 'accepted';
    if (
      request &&
      (TERMINAL.has(request.state) ||
        (request.state === 'cancellation-requested' &&
          output.kind !== 'cancelled' &&
          output.kind !== 'failure'))
    )
      return 'stale';
    // Recorded only once the update is admitted, so an overflowed result
    // leaves the request open instead of finished but unheard.
    const record = () => {
      if (!request) return;
      const state: RealtimeRequestState =
        output.kind === 'result'
          ? 'completed'
          : output.kind === 'failure'
            ? 'failed'
            : output.kind === 'cancelled'
              ? 'cancelled'
              : output.kind === 'clarification' ||
                  request.state === 'waiting-for-clarification'
                ? 'waiting-for-clarification'
                : 'active';
      const { image: _image, ...summary } = request;
      this.pending.set(request.requestId, { ...summary, state });
    };
    if (!call || call.id !== output.callId || !call.delivering) {
      record();
      return 'detached';
    }
    if (call.outputs.size >= MAX_EVENTS) {
      call.stop('delivery-overflow');
      return 'overflow';
    }
    // Coalesce progress only; never evict a terminal update to make space.
    if (output.kind === 'progress')
      call.queue = call.queue.filter(
        (item) =>
          item.kind !== 'progress' || item.requestId !== output.requestId,
      );
    if (call.queue.length >= this.capacity) {
      call.stop('delivery-overflow');
      return 'overflow';
    }
    record();
    call.outputs.add(output.eventId);
    const delivery = { ...output, sequence: ++call.sequence };
    const reader = call.reader;
    call.reader = undefined;
    if (reader) reader({ done: false, value: delivery });
    else call.queue.push(delivery);
    return 'accepted';
  }
}

export function createInteraction(
  options: { capacity?: number } = {},
): Interaction {
  const capacity = options.capacity ?? 256;
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    throw new Error('Invalid bridge capacity');
  return new InteractionModule(capacity);
}

function notifyToolActivity(
  listener: ToolActivityListener,
  event: ToolActivityEvent,
): void {
  try {
    listener(event);
  } catch {
    // Observers must never change tool execution.
  }
}
