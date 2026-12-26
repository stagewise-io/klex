import type { JSONSchema7, JSONValue } from '@ai-sdk/provider';
import { type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import WebSocket, { type RawData } from 'ws';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { ResolvedGeminiLiveConfig } from '@/config';
import type {
  AudioFrame,
  AudioSource,
  RealtimeEndpointClosure,
} from '@/media-transport';
import { BoundedAsyncQueue } from '@/media-transport/async-queue';
import { createPcmAudioMixer } from '@/media-transport/pcm-audio-mixer';
import { createPcmAudioPlayoutBuffer } from '@/media-transport/pcm-audio-playout-buffer';
import { createPcmResampler } from '@/media-transport/pcm-resampler';
import { googleInputSchema } from '@/provider-registry/google-input-schema';
import { recallAnswerText } from '@/session/chat/extensions/memory/recall';
import {
  type InteractionToolResult,
  type InteractionUpdateEnvelope,
  type PreparedInferenceContext,
  type RealtimeDelivery,
  renderInteractionUpdateText,
} from '@/session/interaction';
import { headText } from '@/shared-utilities/text';

import { monitorRealtimeAudio } from '../audio-telemetry';
import { DELEGATION_TOOL, deliveryEnvelope } from '../delegation';
import type {
  RealtimeModelEvent,
  RealtimeModelSession,
  RealtimeModelSessionFactory,
} from '../model-session';
import voiceSystemPrompt from '../system-prompt.md';
import { toGeminiContentTurns, toUserTextTurns } from './conversation-items';
import type {
  GeminiRealtimeWebSocket,
  GeminiRealtimeWebSocketConnector,
} from './gemini-live-session';
import { type GeminiLiveThinking, geminiLiveThinking } from './thinking';
import { GeminiLiveVideoInput } from './video-input';

/** Budget for reattaching to one interaction after its connection drops. */
export interface GeminiLiveInteractionsReconnectPolicy {
  /** Connection attempts per outage before the call fails. */
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  /**
   * Wall-clock budget for one outage. Duplex 1 ends a detached interaction
   * after its 60 s `session_idle_timeout`, so this stays below that.
   */
  readonly graceMs: number;
}

const OPEN = 1;
const CLOSED = 3;
const FRAME_BYTES = 960 * 2;
/**
 * Duplex 1 streams continuous output, silence included, ahead of real time
 * and sends no `output.interrupted`, so a barge-in is only heard once the
 * audio already queued here has played. Google asks for about 250 ms of
 * client buffering: the queue here (at most 160 ms) plus the lead handed to
 * LiveKit's publish queue (60 ms) and the one frame in flight stay within it.
 * Silence above target is dropped, so latency falls back after a burst or a
 * stalled sink instead of ratcheting up.
 */
export const GEMINI_LIVE_INTERACTIONS_OUTPUT_PLAYOUT = {
  targetBufferMs: 100,
  maxBufferMs: 160,
  trimSilenceHeadroomMs: 20,
  padSilenceBelowMs: 60,
  underrunBackoff: { stepMs: 40, maxMs: 40, decayAfterMs: 300_000 },
  leadMs: 60,
} as const;
/** Bytes per millisecond of 24 kHz PCM16 output. */
const OUTPUT_BYTES_PER_MS = 48;
/**
 * Output waiting for the playout buffer while the socket is paused. Only
 * reached when the sink stops pulling; the oldest audio is dropped past it.
 */
const MAX_PENDING_OUTPUT_MS = 1_000;
/**
 * Longest the socket stays paused for a full playout buffer. Past it the sink
 * is stalled, so reading resumes to keep tool calls and transcripts moving.
 */
const MAX_INTAKE_PAUSE_MS = 2_000;
const STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_POLICY: GeminiLiveInteractionsReconnectPolicy = {
  maxAttempts: 5,
  initialDelayMs: 250,
  maxDelayMs: 4_000,
  graceMs: 45_000,
};
/**
 * Duplex 1 stalls and then times out without an unbroken 16 kHz stream, so
 * pauses, mute and tool execution are filled with 100 ms of silence.
 * See https://ai.google.dev/gemini-api/docs/live-api/duplex.
 */
const KEEPALIVE_CHECK_MS = 100;
const KEEPALIVE_AFTER_MS = 200;
const SILENCE_100_MS = Buffer.alloc(3_200).toString('base64');
/** One second of 20 ms input frames. */
const MAX_BUFFERED_AUDIO_CHUNKS = 50;
const MAX_PENDING_CONTEXT = 32;
const MAX_PENDING_CONTEXT_CHARS = 16_000;
const MAX_SEEN_CALLS = 4_096;
/** How long a detached `interaction.complete` may take before it is abandoned. */
const DETACHED_COMPLETE_TIMEOUT_MS = 5_000;
const DETACHED_RELEASE_TIMEOUT_MS = 1_000;
const DETACHED_COMPLETE_ATTEMPTS = 3;
const DETACHED_COMPLETE_RETRY_MS = 500;
const CANONICAL_BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Gateway refusals that a replacement connection would get too. */
const GATEWAY_TERMINAL_CLOSE_CODES = new Set([4400, 4402, 4403, 4503]);
/** Provider closes that reject the request rather than drop the connection. */
const FATAL_CLOSE_CODES = new Set([1002, 1003, 1007, 1008]);

const tracer = trace.getTracer('klex');

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface Outage {
  readonly startedAt: number;
  attempts: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

type WireEvent = Record<string, unknown> & { readonly event_type: string };

/**
 * Realtime session on Google's Live Interactions WebSocket, for models that
 * do not serve `BidiGenerateContent` (`gemini-live-duplex-1`).
 *
 * These models take no mid-session text input, so session updates, delegated
 * results and video notes are held and attached to the next `function_result`.
 * The delegation receipt tells the model to check status through `act`, which
 * is where they surface.
 */
export class GeminiLiveInteractionsSession implements RealtimeModelSession {
  private readonly outputPlayout = createPcmAudioPlayoutBuffer({
    ...GEMINI_LIVE_INTERACTIONS_OUTPUT_PLAYOUT,
    onEvent: (event) => {
      if (event.type !== 'frame') return;
      const depthMs = event.bufferedDurationMs + this.pendingOutputMs;
      if (depthMs > this.maxOutputDepthMs) this.maxOutputDepthMs = depthMs;
    },
  });
  private readonly eventQueue = new BoundedAsyncQueue<RealtimeModelEvent>(32);
  private readonly closure = deferred<RealtimeEndpointClosure>();
  private readonly ready = deferred<void>();
  private readonly inputMixer = createPcmAudioMixer();
  private readonly inputResampler = createPcmResampler('48-to-16');
  private readonly outputResampler = createPcmResampler('24-to-48');
  private readonly inputTask: Promise<void>;
  private readonly thinking: GeminiLiveThinking;
  private readonly functionNames = new Map<string, string>();
  private readonly seenCalls = new Set<string>();
  private readonly delivered = new Set<string>();
  private readonly transcripts = new Map<
    string,
    { source: 'user' | 'model'; text: string }
  >();
  private pendingContext: string[] = [];
  private pendingResults: object[] = [];
  private socket: GeminiRealtimeWebSocket | undefined;
  private connectionToken = 0;
  private connectionCount = 0;
  private connectionReady = false;
  private interactionId: string | undefined;
  private reconnectRequested = false;
  private outage: Outage | undefined;
  private attemptTimer: ReturnType<typeof setTimeout> | undefined;
  private keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  private lastAudioSentAt = 0;
  private audioBacklog: string[] = [];
  private droppedAudioChunks = 0;
  private lastProviderError: string | undefined;
  private outputBuffer = new Uint8Array(0);
  private pendingOutput: Uint8Array[] = [];
  private pendingOutputMs = 0;
  private outputPumping = false;
  private pausedSocket: GeminiRealtimeWebSocket | undefined;
  private releasingSocket: GeminiRealtimeWebSocket | undefined;
  private pausedAt = 0;
  private pauseTimer: ReturnType<typeof setTimeout> | undefined;
  private intakeStalled = false;
  private outputPauses = 0;
  private outputPausedMs = 0;
  private droppedOutputMs = 0;
  private maxOutputDepthMs = 0;
  private sequence = 0;
  private timestampUs = 0;
  private generation = 0;
  private settled = false;
  private readySettled = false;
  private readonly startupTimer: ReturnType<typeof setTimeout>;

  readonly audioInputs = {
    attach: (source: AudioSource) => this.attachSource(source),
  };
  readonly audioOutput = this.outputPlayout.audioOutput;
  readonly videoInput: GeminiLiveVideoInput | undefined;
  readonly events = this.eventQueue;
  readonly closed = this.closure.promise;

  constructor(
    private readonly connect: () => GeminiRealtimeWebSocket,
    private readonly signal: AbortSignal,
    private readonly startupTimeoutMs: number,
    private readonly logger: ModuleLogger,
    private readonly context: PreparedInferenceContext | undefined,
    private readonly config: ResolvedGeminiLiveConfig,
    private readonly span: Span,
    private readonly reconnectPolicy: GeminiLiveInteractionsReconnectPolicy = DEFAULT_RECONNECT_POLICY,
    video = false,
  ) {
    this.thinking = geminiLiveThinking(config.modelId, config.thinkingLevel);
    if (this.thinking.adjustment !== undefined)
      logger.warn(
        { modelId: config.modelId, thinkingLevel: config.thinkingLevel },
        `Gemini live thinkingLevel adjusted: ${this.thinking.adjustment}`,
      );
    if (this.thinking.thinkingLevel !== undefined)
      span.setAttribute(
        'gemini_live.thinking_level',
        this.thinking.thinkingLevel,
      );
    this.videoInput = video
      ? new GeminiLiveVideoInput({
          sendFrame: (message) => this.sendLive(message),
          sendDescription: (text) => this.queueContext(text),
          isModelSpeaking: () => false,
          isResponseOwed: () => false,
          frameMessage: (frame) => ({
            event_type: 'input.video.append',
            mime_type: frame.mimeType,
            data: Buffer.from(frame.data).toString('base64'),
          }),
        })
      : undefined;
    monitorRealtimeAudio({
      provider: 'gemini',
      mixer: this.inputMixer,
      playout: {
        stats: () => {
          const stats = this.outputPlayout.stats();
          return {
            ...stats,
            bufferedDurationMs: stats.bufferedDurationMs + this.pendingOutputMs,
          };
        },
      },
      until: this.closed,
    });
    this.startupTimer = setTimeout(
      () => this.fail(new Error('Gemini live setup timed out')),
      startupTimeoutMs,
    );
    signal.addEventListener('abort', this.handleAbort, { once: true });
    this.inputTask = this.consumeMixedInput();
    void this.inputTask.catch((error: unknown) => this.fail(error));
    if (signal.aborted) this.handleAbort();
    else this.openConnection();
  }

  waitUntilReady(): Promise<void> {
    return this.ready.promise;
  }

  async sendUpdate(update: InteractionUpdateEnvelope): Promise<void> {
    if (this.settled) return;
    this.queueContext(
      update.modelText ?? renderInteractionUpdateText(update.event),
    );
  }

  async sendDelivery(
    update: RealtimeDelivery,
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    if (!isCurrent() || this.delivered.has(update.eventId)) return;
    this.delivered.add(update.eventId);
    await this.sendUpdate(deliveryEnvelope(update));
  }

  async sendToolResult(result: InteractionToolResult): Promise<void> {
    if (this.settled) return;
    const updates = this.pendingContext.splice(0);
    const payload =
      result.status === 'success'
        ? {
            result:
              recallAnswerText(result.toolName, result.output) ??
              result.output ??
              {},
          }
        : {
            error: result.error ?? 'Tool execution failed',
            ...(result.code !== undefined && { code: result.code }),
          };
    const message = {
      event_type: 'function_result',
      call_id: result.executionId,
      name:
        this.functionNames.get(result.executionId) ??
        result.toolName ??
        DELEGATION_TOOL.name,
      is_error: result.status !== 'success',
      result: {
        ...payload,
        ...(updates.length > 0 && { updates }),
      },
    };
    if (!this.sendLive(message)) this.pendingResults.push(message);
  }

  async close(): Promise<void> {
    this.settle({ type: 'closed', reason: 'local-close' });
  }

  private queueContext(text: string): void {
    const trimmed = text.trim();
    if (this.settled || !trimmed) return;
    this.pendingContext.push(headText(trimmed, MAX_PENDING_CONTEXT_CHARS));
    let chars = this.pendingContext.reduce(
      (total, entry) => total + entry.length,
      0,
    );
    while (
      this.pendingContext.length > 0 &&
      (this.pendingContext.length > MAX_PENDING_CONTEXT ||
        chars > MAX_PENDING_CONTEXT_CHARS)
    )
      chars -= this.pendingContext.shift()!.length;
  }

  /**
   * Opens a connection stamped with a fresh token; the socket contract has no
   * listener removal, so handlers of a replaced connection check it.
   */
  private openConnection(): void {
    if (this.settled) return;
    const token = ++this.connectionToken;
    this.connectionReady = false;
    this.connectionCount += 1;
    if (this.outage)
      this.attemptTimer = setTimeout(
        () =>
          this.handleConnectionLoss(
            token,
            new Error('Gemini live reconnect setup timed out'),
          ),
        this.startupTimeoutMs,
      );
    let socket: GeminiRealtimeWebSocket;
    try {
      socket = this.connect();
    } catch (error) {
      this.handleConnectionLoss(token, error);
      return;
    }
    this.socket = socket;
    socket.on('open', () => this.handleOpen(token));
    socket.on('message', (data: RawData) => this.handleMessage(token, data));
    socket.on('error', (error: Error) =>
      this.handleConnectionLoss(token, error),
    );
    socket.on('close', (code: number, reason: Buffer) =>
      this.handleClose(token, code, reason.toString()),
    );
  }

  private handleOpen(token: number): void {
    if (token !== this.connectionToken || this.settled) return;
    this.span.addEvent('gemini_live.socket_opened', {
      'gemini_live.connection': this.connectionCount,
      'gemini_live.resuming': this.interactionId !== undefined,
    });
    if (this.interactionId !== undefined) {
      // The Klex Cloud gateway routes by model and strips it before Google.
      this.sendOn(token, {
        event_type: 'interaction.connect',
        id: this.interactionId,
        model: this.modelName(),
      });
      return;
    }
    this.sendOn(token, this.createMessage());
  }

  private createMessage(): object {
    const seed = this.seedText();
    return {
      event_type: 'interaction.create',
      model: this.modelName(),
      // Required by Live Interactions; long-term resumption is unsupported.
      store: false,
      system_instruction: this.context?.instructions ?? voiceSystemPrompt,
      tools: [DELEGATION_TOOL].map((tool) => ({
        type: 'function',
        name: tool.name,
        ...(tool.description !== undefined && {
          description: tool.description,
        }),
        parameters: googleInputSchema(tool.inputSchema as JSONSchema7),
      })),
      generation_config: {
        ...(this.thinking.thinkingLevel !== undefined && {
          thinking_level: this.thinking.thinkingLevel.toLowerCase(),
        }),
        ...(this.config.voiceId !== undefined && {
          speech_config: [{ voice: this.config.voiceId }],
        }),
      },
      ...(seed !== undefined && { input: seed, input_mode: 'silent' }),
    };
  }

  /** Earlier turns as one silent create-time input, the only seeding allowed. */
  private seedText(): string | undefined {
    const turns = toGeminiContentTurns(this.context?.messages ?? []);
    const texts = turns.flatMap((turn) => {
      const [rendered] = toUserTextTurns([turn]);
      const text = (rendered?.parts ?? [])
        .map((part) => part.text ?? '')
        .join('\n')
        .trim();
      if (!text) return [];
      return [
        turn.role === 'user' && !text.startsWith('[Tool result]')
          ? `[User]:\n${text}`
          : text,
      ];
    });
    return texts.length > 0
      ? `Conversation so far:\n\n${texts.join('\n\n')}`
      : undefined;
  }

  private modelName(): string {
    return this.config.modelId.replace(/^(?:models|google)\//i, '');
  }

  private handleMessage(token: number, raw: RawData): void {
    if (token !== this.connectionToken || this.settled) return;
    let event: WireEvent;
    try {
      const parsed: unknown = JSON.parse(raw.toString());
      if (!isRecord(parsed) || typeof parsed.event_type !== 'string')
        throw new Error('missing event_type');
      event = parsed as WireEvent;
    } catch {
      this.fail(
        new Error('Gemini live sent an invalid Live Interactions event'),
      );
      return;
    }
    switch (event.event_type) {
      case 'interaction.created': {
        const id =
          stringField(event, 'interaction_id') ??
          stringField(event, 'id') ??
          (isRecord(event.interaction)
            ? stringField(event.interaction, 'id')
            : undefined);
        if (id === undefined) {
          this.fail(
            new Error('Gemini live created an interaction without an id'),
          );
          return;
        }
        this.interactionId = id;
        this.handleReady(token);
        break;
      }
      case 'interaction.connected':
        this.handleReady(token);
        break;
      case 'interaction.status_update':
        this.handleStatus(stringField(event, 'status'));
        break;
      case 'interaction.requires_reconnection':
        this.reconnectRequested = true;
        this.span.addEvent('gemini_live.reconnect_requested', {
          'gemini_live.connection': this.connectionCount,
        });
        break;
      case 'interaction.completed':
        this.settle({ type: 'closed', reason: 'remote-complete' });
        return;
      case 'interaction.cancelled':
        this.settle({ type: 'closed', reason: 'remote-cancel' });
        return;
      case 'output.audio.append':
        this.handleAudio(stringField(event, 'data'));
        break;
      case 'output.interrupted':
        this.interrupt();
        break;
      case 'output.transcript.start': {
        const id = stringField(event, 'transcript_id');
        if (id !== undefined)
          this.transcripts.set(id, { source: source(event), text: '' });
        break;
      }
      case 'output.transcript.delta': {
        if (event.transcription_type === 'interim') break;
        const id = stringField(event, 'transcript_id');
        const text = stringField(event, 'text');
        if (id === undefined || !text) break;
        const entry = this.transcripts.get(id) ?? {
          source: source(event),
          text: '',
        };
        entry.text += text;
        this.transcripts.set(id, entry);
        break;
      }
      case 'output.transcript.stop': {
        const id = stringField(event, 'transcript_id');
        if (id === undefined) break;
        const entry = this.transcripts.get(id);
        this.transcripts.delete(id);
        if (entry) this.emitTranscript(entry.source, entry.text);
        break;
      }
      case 'function_call':
        this.handleFunctionCall(event);
        break;
      case 'error':
        this.handleProviderError(event.error);
        break;
      default:
        // step.*, usage_update, media.* and audio start/stop markers.
        break;
    }
  }

  private handleReady(token: number): void {
    if (token !== this.connectionToken || this.connectionReady) return;
    this.connectionReady = true;
    clearTimeout(this.attemptTimer);
    this.attemptTimer = undefined;
    if (this.outage) {
      clearTimeout(this.outage.retryTimer);
      this.span.addEvent('gemini_live.reconnected', {
        'gemini_live.connection': this.connectionCount,
        'gemini_live.reconnect_attempts': this.outage.attempts,
      });
      this.outage = undefined;
    }
    this.reconnectRequested = false;
    this.lastProviderError = undefined;
    for (const message of this.pendingResults.splice(0))
      if (!this.sendLive(message)) return;
    const backlog = this.audioBacklog.splice(0);
    for (const data of backlog) if (!this.sendAudio(data)) return;
    if (this.droppedAudioChunks > 0) {
      this.logger.warn(
        { droppedAudioChunks: this.droppedAudioChunks },
        'Gemini live dropped buffered input audio',
      );
      this.droppedAudioChunks = 0;
    }
    this.videoInput?.connectionReady();
    this.startKeepalive();
    this.resolveReady();
  }

  private handleStatus(status: string | undefined): void {
    switch (status) {
      case 'idle':
        this.videoInput?.modelIdle();
        break;
      case 'failed':
        this.fail(
          new Error(
            `Gemini live interaction failed${this.lastProviderError ? `: ${this.lastProviderError}` : ''}`,
          ),
        );
        break;
      case 'completed':
        this.settle({ type: 'closed', reason: 'remote-complete' });
        break;
      case 'cancelled':
        this.settle({ type: 'closed', reason: 'remote-cancel' });
        break;
    }
  }

  private handleAudio(data: string | undefined): void {
    let decoded: Uint8Array;
    try {
      // Buffer.from skips invalid characters instead of rejecting them.
      if (data === undefined || !CANONICAL_BASE64.test(data))
        throw new Error('invalid base64');
      decoded = Uint8Array.from(Buffer.from(data, 'base64'));
      if (decoded.byteLength === 0 || decoded.byteLength % 2 !== 0)
        throw new Error('invalid PCM16');
    } catch {
      this.fail(new Error('Gemini live audio delta contains invalid PCM16'));
      return;
    }
    this.pendingOutput.push(decoded);
    this.pendingOutputMs += decoded.byteLength / OUTPUT_BYTES_PER_MS;
    while (
      this.pendingOutputMs > MAX_PENDING_OUTPUT_MS &&
      this.pendingOutput.length > 1
    ) {
      const dropped = this.pendingOutput.shift() as Uint8Array;
      const droppedMs = dropped.byteLength / OUTPUT_BYTES_PER_MS;
      this.pendingOutputMs -= droppedMs;
      this.droppedOutputMs += droppedMs;
    }
    if (this.outputPumping) this.pauseIntake();
    else void this.pumpOutput();
  }

  /** Moves received audio into the playout buffer at the pace it drains. */
  private async pumpOutput(): Promise<void> {
    this.outputPumping = true;
    try {
      while (!this.settled) {
        const data = this.pendingOutput.shift();
        if (data === undefined) break;
        this.pendingOutputMs -= data.byteLength / OUTPUT_BYTES_PER_MS;
        await this.emitAudio(data, this.generation);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.outputPumping = false;
      this.intakeStalled = false;
      this.resumeIntake();
    }
  }

  /**
   * The playout buffer is full: stop reading so Google's lead stays on its
   * side of the connection instead of queueing here as stale audio.
   */
  private pauseIntake(): void {
    const socket = this.socket;
    if (this.pausedSocket || this.intakeStalled || !socket?.pause) return;
    socket.pause();
    this.pausedSocket = socket;
    this.pausedAt = Date.now();
    this.outputPauses += 1;
    this.pauseTimer = setTimeout(() => {
      this.intakeStalled = true;
      this.logger.warn(
        { pausedMs: MAX_INTAKE_PAUSE_MS },
        'Gemini live output sink stalled; resuming intake',
      );
      this.resumeIntake();
    }, MAX_INTAKE_PAUSE_MS);
  }

  private resumeIntake(): void {
    const socket = this.pausedSocket;
    if (socket === undefined) return;
    clearTimeout(this.pauseTimer);
    this.pauseTimer = undefined;
    this.pausedSocket = undefined;
    this.outputPausedMs += Date.now() - this.pausedAt;
    socket.resume?.();
  }

  private handleFunctionCall(event: WireEvent): void {
    const callId = stringField(event, 'call_id');
    const name = stringField(event, 'name');
    if (callId === undefined || name === undefined) {
      this.logger.warn('Gemini live function call without call_id or name');
      return;
    }
    if (this.seenCalls.has(callId)) return;
    if (this.seenCalls.size >= MAX_SEEN_CALLS) {
      this.fail(new Error('Delegation capacity exceeded'));
      return;
    }
    this.seenCalls.add(callId);
    this.functionNames.set(callId, name);
    void this.eventQueue.push({
      type: 'tool-call',
      eventId: callId,
      request: {
        executionId: callId,
        name,
        input: functionArguments(event.arguments),
      },
    });
  }

  /** Fatal before setup; afterwards Google closes the socket if it must. */
  private handleProviderError(error: unknown): void {
    const message =
      (isRecord(error)
        ? (stringField(error, 'message') ?? stringField(error, 'code'))
        : undefined) ?? 'Unknown error';
    this.lastProviderError = message;
    this.span.addEvent('gemini_live.provider_error', {
      'error.message': message,
    });
    this.logger.warn(
      { error, connection: this.connectionCount },
      'Gemini live provider error received',
    );
    if (!this.readySettled)
      this.fail(new Error(`Gemini live provider error: ${message}`));
  }

  private handleClose(token: number, code: number, reason: string): void {
    if (this.settled) return;
    const detail = reason || this.lastProviderError;
    if (GATEWAY_TERMINAL_CLOSE_CODES.has(code)) {
      this.fail(
        new Error(
          `Gemini live gateway closed the session (code ${code}${detail ? `: ${detail}` : ''})`,
        ),
      );
      return;
    }
    if (token !== this.connectionToken) return;
    this.span.addEvent('gemini_live.socket_closed', {
      'gemini_live.close_code': code,
      'gemini_live.connection': this.connectionCount,
      ...(reason && { 'gemini_live.close_reason': reason }),
    });
    this.handleConnectionLoss(
      token,
      new Error(
        `Gemini live connection closed unexpectedly (code ${code}${detail ? `: ${detail}` : ''})`,
      ),
      code,
    );
  }

  /** Closes a dropped socket, remembering it until it has finished closing. */
  private releaseSocket(socket: GeminiRealtimeWebSocket | undefined): void {
    if (!socket) return;
    const closed = socket.readyState === CLOSED;
    closeSocket(socket);
    if (closed) return;
    this.releasingSocket = socket;
    socket.on('close', () => {
      if (this.releasingSocket === socket) this.releasingSocket = undefined;
    });
  }

  private handleConnectionLoss(
    token: number,
    error: unknown,
    closeCode?: number,
  ): void {
    if (this.settled || token !== this.connectionToken) return;
    // Retire the token so the dropped socket's remaining events are ignored.
    this.connectionToken += 1;
    this.connectionReady = false;
    this.videoInput?.connectionLost();
    clearTimeout(this.attemptTimer);
    this.attemptTimer = undefined;
    this.resumeIntake();
    this.releaseSocket(this.socket);
    this.socket = undefined;
    const reattachable =
      this.interactionId !== undefined &&
      (this.reconnectRequested ||
        closeCode === undefined ||
        (!FATAL_CLOSE_CODES.has(closeCode) && closeCode < 4_000));
    if (!reattachable) {
      this.fail(error);
      return;
    }
    const now = Date.now();
    this.outage ??= { startedAt: now, attempts: 0 };
    const outage = this.outage;
    outage.attempts += 1;
    if (
      outage.attempts > this.reconnectPolicy.maxAttempts ||
      now - outage.startedAt > this.reconnectPolicy.graceMs
    ) {
      this.fail(
        new Error(
          `Gemini live reconnect failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
    const delay =
      this.reconnectRequested && outage.attempts === 1
        ? 0
        : Math.min(
            this.reconnectPolicy.maxDelayMs,
            this.reconnectPolicy.initialDelayMs * 2 ** (outage.attempts - 1),
          );
    this.span.addEvent('gemini_live.reconnect_scheduled', {
      'gemini_live.reconnect_attempt': outage.attempts,
      'gemini_live.reconnect_delay_ms': delay,
    });
    outage.retryTimer = setTimeout(() => this.openConnection(), delay);
  }

  private async attachSource(source: AudioSource): Promise<void> {
    await this.ready.promise;
    if (this.settled) throw new Error('Gemini live session is closed');
    await this.inputMixer.audioInputs.attach(source);
  }

  private async consumeMixedInput(): Promise<void> {
    for await (const frame of this.inputMixer.audioOutput) {
      if (this.settled) return;
      this.writeAudio(frame);
    }
  }

  private writeAudio(frame: AudioFrame): void {
    if (
      frame.encoding !== 'pcm-s16le' ||
      frame.sampleRateHz !== 48_000 ||
      frame.channels !== 1
    )
      throw new Error('Gemini live input requires 48 kHz mono PCM16');
    if (frame.data.byteLength === 0 || frame.data.byteLength % 2 !== 0)
      throw new Error('Gemini live input requires complete PCM16 samples');
    const data = Buffer.from(this.inputResampler.process(frame.data)).toString(
      'base64',
    );
    if (this.sendAudio(data)) return;
    this.audioBacklog.push(data);
    if (this.audioBacklog.length > MAX_BUFFERED_AUDIO_CHUNKS) {
      this.audioBacklog.shift();
      this.droppedAudioChunks += 1;
    }
  }

  private sendAudio(data: string): boolean {
    if (!this.sendLive({ event_type: 'input.audio.append', data }))
      return false;
    this.lastAudioSentAt = Date.now();
    return true;
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer !== undefined) return;
    this.keepaliveTimer = setInterval(() => {
      if (
        this.connectionReady &&
        Date.now() - this.lastAudioSentAt >= KEEPALIVE_AFTER_MS
      )
        this.sendAudio(SILENCE_100_MS);
    }, KEEPALIVE_CHECK_MS);
  }

  private emitTranscript(speaker: 'user' | 'model', text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    void this.eventQueue.push({
      type: speaker === 'user' ? 'user-transcript' : 'assistant-transcript',
      eventId: `gemini-${speaker === 'user' ? 'user' : 'asst'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      text: trimmed,
    });
  }

  private async emitAudio(data: Uint8Array, generation: number): Promise<void> {
    if (generation !== this.generation || this.settled) return;
    const converted = this.outputResampler.process(data);
    const combined = new Uint8Array(
      this.outputBuffer.length + converted.length,
    );
    combined.set(this.outputBuffer);
    combined.set(converted, this.outputBuffer.length);
    let offset = 0;
    while (combined.length - offset >= FRAME_BYTES) {
      if (generation !== this.generation || this.settled) return;
      const frameData = combined.slice(offset, offset + FRAME_BYTES);
      try {
        await this.outputPlayout.write({
          encoding: 'pcm-s16le',
          sampleRateHz: 48_000,
          channels: 1,
          sequence: this.sequence++,
          timestampUs: this.timestampUs,
          data: frameData,
        });
      } catch (error) {
        if (this.settled) return;
        throw error;
      }
      this.timestampUs += 20_000;
      offset += FRAME_BYTES;
    }
    if (generation === this.generation)
      this.outputBuffer = combined.slice(offset);
  }

  private interrupt(): void {
    this.generation += 1;
    this.outputBuffer = new Uint8Array(0);
    this.outputResampler.reset();
    this.pendingOutput = [];
    this.pendingOutputMs = 0;
    this.outputPlayout.reset();
  }

  private readonly handleAbort = (): void =>
    this.settle({ type: 'closed', reason: 'aborted' });

  private sendLive(event: object): boolean {
    if (!this.connectionReady) return false;
    return this.sendOn(this.connectionToken, event);
  }

  private sendOn(token: number, event: object): boolean {
    if (token !== this.connectionToken || this.settled) return false;
    const socket = this.socket;
    if (socket?.readyState !== OPEN) return false;
    socket.send(JSON.stringify(event));
    return true;
  }

  /**
   * A pending reconnect may still hold the interaction, which would refuse a
   * second `interaction.connect`, so completion waits for it to close.
   */
  private completeAfterRelease(
    socket: GeminiRealtimeWebSocket | undefined,
  ): void {
    if (!socket) {
      this.completeDetached();
      return;
    }
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      clearTimeout(timer);
      this.completeDetached();
    };
    const timer = setTimeout(start, DETACHED_RELEASE_TIMEOUT_MS);
    socket.on('close', start);
  }

  /**
   * Completes an interaction that has no ready connection, such as during a
   * reconnect outage, on a short-lived connection of its own.
   */
  private completeDetached(attempt = 1): void {
    const id = this.interactionId;
    if (id === undefined) return;
    let socket: GeminiRealtimeWebSocket;
    try {
      socket = this.connect();
    } catch (error) {
      this.logger.warn({ error }, 'Gemini live could not complete interaction');
      return;
    }
    const timer = setTimeout(
      () => closeSocket(socket),
      DETACHED_COMPLETE_TIMEOUT_MS,
    );
    let connected = false;
    let ended = false;
    // Google keeps an interaction claimed briefly after its connection closes
    // and refuses another attach meanwhile, so a refused attach is retried.
    const finish = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      closeSocket(socket);
      if (connected) return;
      if (attempt < DETACHED_COMPLETE_ATTEMPTS)
        setTimeout(
          () => this.completeDetached(attempt + 1),
          DETACHED_COMPLETE_RETRY_MS,
        ).unref?.();
      else
        this.logger.warn(
          { attempts: attempt },
          'Gemini live could not complete interaction',
        );
    };
    const send = (event: object) => {
      if (socket.readyState === OPEN) socket.send(JSON.stringify(event));
    };
    socket.on('open', () =>
      send({ event_type: 'interaction.connect', id, model: this.modelName() }),
    );
    socket.on('message', (raw: RawData) => {
      let type: unknown;
      try {
        type = (JSON.parse(raw.toString()) as { event_type?: unknown })
          .event_type;
      } catch {
        return;
      }
      if (type === 'interaction.connected') {
        connected = true;
        send({ event_type: 'interaction.complete' });
      } else if (
        type === 'interaction.completed' ||
        type === 'interaction.cancelled' ||
        type === 'error'
      )
        finish();
    });
    socket.on('error', finish);
    socket.on('close', finish);
  }

  private recordOutputSummary(): void {
    const stats = this.outputPlayout.stats();
    const summary = {
      max_depth_ms: Math.round(this.maxOutputDepthMs),
      intake_pauses: this.outputPauses,
      intake_paused_ms: this.outputPausedMs,
      dropped_ms: Math.round(this.droppedOutputMs),
      trimmed_silence_ms: stats.trimmedSilenceCount * 20,
      underruns: stats.underrunCount,
    };
    this.logger.info({ output: summary }, 'Gemini live output playout summary');
    for (const [key, value] of Object.entries(summary))
      this.span.setAttribute(`gemini_live.output.${key}`, value);
  }

  private resolveReady(): void {
    if (this.readySettled) return;
    this.readySettled = true;
    clearTimeout(this.startupTimer);
    this.ready.resolve();
  }

  private fail(error: unknown): void {
    this.logger.warn({ error }, 'Gemini live processor failed');
    this.settle({ type: 'failed', error });
  }

  private settle(closure: RealtimeEndpointClosure): void {
    if (this.settled) return;
    // Ends billing now: otherwise Google runs Duplex 1 until its idle timeout
    // and the Klex Cloud gateway bills an estimated tail.
    const completeDetached =
      (closure.type === 'failed' || !closure.reason?.startsWith('remote-')) &&
      !this.sendLive({ event_type: 'interaction.complete' });
    this.settled = true;
    clearTimeout(this.startupTimer);
    clearTimeout(this.attemptTimer);
    clearTimeout(this.outage?.retryTimer);
    clearInterval(this.keepaliveTimer);
    this.outage = undefined;
    this.audioBacklog = [];
    this.pendingContext = [];
    this.pendingResults = [];
    this.videoInput?.close();
    void Promise.allSettled([this.inputMixer.close(), this.inputTask]);
    this.signal.removeEventListener('abort', this.handleAbort);
    if (!this.readySettled) {
      this.readySettled = true;
      this.ready.reject(
        closure.type === 'failed'
          ? closure.error
          : new Error('Gemini live setup cancelled'),
      );
    }
    this.pendingOutput = [];
    this.pendingOutputMs = 0;
    this.resumeIntake();
    void this.outputPlayout.close(
      closure.type === 'failed' ? { error: closure.error } : {},
    );
    this.recordOutputSummary();
    this.eventQueue.close(
      closure.type === 'failed' ? closure.error : undefined,
    );
    const socket = this.socket;
    closeSocket(socket);
    this.socket = undefined;
    if (completeDetached)
      this.completeAfterRelease(socket ?? this.releasingSocket);
    this.span.setAttribute('gemini_live.connections', this.connectionCount);
    if (closure.type === 'failed') {
      this.span.recordException(
        closure.error instanceof Error ? closure.error : String(closure.error),
      );
      this.span.setStatus({
        code: SpanStatusCode.ERROR,
        message:
          closure.error instanceof Error
            ? closure.error.message
            : String(closure.error),
      });
    } else {
      if (closure.reason !== undefined)
        this.span.setAttribute('gemini_live.close_reason', closure.reason);
      this.span.setStatus({ code: SpanStatusCode.OK });
    }
    this.span.end();
    this.closure.resolve(closure);
  }
}

export class GeminiLiveInteractionsSessionFactory
  implements RealtimeModelSessionFactory
{
  constructor(
    private readonly config: ResolvedGeminiLiveConfig,
    private readonly connect: GeminiRealtimeWebSocketConnector,
    private readonly startupTimeoutMs: number,
    private readonly logger: ModuleLogger,
    private readonly reconnectPolicy: GeminiLiveInteractionsReconnectPolicy = DEFAULT_RECONNECT_POLICY,
    private readonly video = false,
  ) {}

  async create(options: {
    namespace?: string;
    sessionId?: string;
    signal: AbortSignal;
    context?: PreparedInferenceContext;
  }): Promise<RealtimeModelSession> {
    if (options.signal.aborted) throw options.signal.reason;
    const endpoint = new URL(this.config.websocketUrl);
    const span = tracer.startSpan('gemini_live.session', {
      attributes: {
        ...(options.sessionId !== undefined && {
          'gemini_live.external_media_session_id': options.sessionId,
        }),
        ...(options.namespace !== undefined && {
          'gemini_live.namespace': options.namespace,
        }),
        'gemini_live.model': this.config.modelId,
        'gemini_live.api': 'live-interactions',
        'server.address': endpoint.hostname,
        'server.port': endpoint.port,
        'url.path': endpoint.pathname,
        'url.scheme': endpoint.protocol.slice(0, -1),
      },
    });
    let spanTransferred = false;
    try {
      const session = new GeminiLiveInteractionsSession(
        () =>
          this.connect(
            this.config.websocketUrl,
            this.config.headers ? { headers: { ...this.config.headers } } : {},
          ),
        options.signal,
        this.startupTimeoutMs,
        this.logger,
        options.context,
        this.config,
        span,
        this.reconnectPolicy,
        this.video,
      );
      spanTransferred = true;
      await session.waitUntilReady();
      return session;
    } catch (error) {
      if (!spanTransferred) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error),
        });
        span.end();
      }
      throw error;
    }
  }
}

export function createGeminiLiveInteractionsProcessorFactory(options: {
  logging: RootLogger;
  config: ResolvedGeminiLiveConfig;
  connect?: GeminiRealtimeWebSocketConnector;
  startupTimeoutMs?: number;
  reconnectPolicy?: Partial<GeminiLiveInteractionsReconnectPolicy>;
  /** Enables the video lane; only for models that accept image input. */
  video?: boolean;
}): RealtimeModelSessionFactory {
  return new GeminiLiveInteractionsSessionFactory(
    options.config,
    options.connect ??
      ((url, socketOptions) => new WebSocket(url, socketOptions)),
    options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
    options.logging.child({
      name: 'gemini-live',
      bindings: { module: 'gemini-live' },
    }),
    { ...DEFAULT_RECONNECT_POLICY, ...options.reconnectPolicy },
    options.video ?? false,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function source(event: WireEvent): 'user' | 'model' {
  return event.source === 'user' ? 'user' : 'model';
}

function functionArguments(value: unknown): JSONValue {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as JSONValue;
    } catch {
      return value;
    }
  }
  return (value ?? {}) as JSONValue;
}

function closeSocket(socket: GeminiRealtimeWebSocket | undefined): void {
  if (!socket) return;
  try {
    if (socket.readyState === OPEN) socket.close();
    else socket.terminate();
  } catch {
    // A socket that fails to close is already unusable.
  }
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
