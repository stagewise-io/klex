import type { ClientRequest, IncomingMessage } from 'node:http';

import { type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import WebSocket, { type ClientOptions, type RawData } from 'ws';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import {
  openAILiveSessionsUrl,
  openAILiveWebSocketUrl,
  type ResolvedOpenAILiveConfig,
} from '@/config';
import {
  type AudioFrame,
  type AudioSource,
  createPcmAudioMixer,
  createPcmAudioPlayoutBuffer,
  createPcmResampler,
  type RealtimeEndpointClosure,
} from '@/media-transport';
import { BoundedAsyncQueue } from '@/media-transport/async-queue';
import {
  type InteractionToolResult,
  type InteractionUpdateEnvelope,
  type PreparedInferenceContext,
  type RealtimeDelivery,
  renderInteractionUpdateText,
} from '@/session/interaction';
import { headText } from '@/shared-utilities/text';

import { monitorRealtimeAudio } from '../audio-telemetry';
import { DELEGATION_TOOL } from '../delegation';
import type {
  EncodedImageFrame,
  RealtimeModelEvent,
  RealtimeModelSession,
  RealtimeModelSessionFactory,
  RealtimeVideoInput,
} from '../model-session';
import { createGPTLiveProtocolState } from './gpt-live';
import {
  buildGPTLiveSessionConfig,
  type GPTLiveSessionConfig,
  truncateToTokenBudget,
} from './session-config';
import { createGPTLiveTranscriptGrouper } from './transcript-groups';
import {
  GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE,
  type GPTLiveMediaChannel,
  GPTLiveWebRTCConnection,
  type GPTLiveWebRTCOptions,
} from './webrtc-connection';
import {
  GPT_LIVE_MAX_AUDIO_DELTA_BYTES,
  type GPTLiveServerEvent,
  parseLiveEventJson,
  parseLiveServerEvent,
  providerErrorLogView,
} from './wire-events';

export interface GPTLiveWebSocket {
  readonly readyState: number;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: RawData) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  on(
    event: 'unexpected-response',
    listener: (request: ClientRequest, response: IncomingMessage) => void,
  ): this;
  send(data: string): void;
  close(): void;
  terminate(): void;
  /** Present when audio, and video if negotiated, travel on RTP tracks. */
  readonly media?: GPTLiveMediaChannel;
}

export type GPTLiveWebSocketConnector = (
  url: string,
  options: ClientOptions,
) => GPTLiveWebSocket;

export type GPTLiveWebRTCConnector = (
  options: GPTLiveWebRTCOptions,
) => GPTLiveWebSocket;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

const tracer = trace.getTracer('klex');

const OPEN = 1;
const INPUT_SAMPLE_RATE_HZ = 48_000;
const OUTPUT_FRAME_BYTES = 480 * 2;
const OUTPUT_FRAME_DURATION_MS = 20;
const STARTUP_TIMEOUT_MS = 10_000;
// WebRTC startup adds ICE gathering, the offer POST and up to 5 s for media to
// connect, which must expire before the session's own startup deadline.
const WEBRTC_STARTUP_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 2_000;
const FINALIZATION_TIMEOUT_MS = 2_000;
const EVENT_DRAIN_TIMEOUT_MS = 2_000;
const OUTPUT_DRAIN_TIMEOUT_MS = 2_000;
// GPT-Live streams clocked audio, silence included, in 100 ms deltas, so the
// queue swings by 100 ms between deltas and never drains on its own. The target
// must stay above one delta or every late delta underruns. Trimming silence
// above target plus headroom caps the standing depth between turns; 260 ms
// leaves 160 ms of margin for a late delta after the trim. Its clock runs up to
// about 0.2% slow, so padding silence below 80 ms keeps that margin from
// draining into a mid-speech underrun. A higher threshold pads on ordinary
// delta jitter and ratchets latency up to the trim cap. Because the pad keeps
// the queue near 80–180 ms, it is the pad, not the target, that decides how
// late a delta may be. Some sessions see deltas 200–350 ms late about once a
// minute, so an underrun deepens the pad and trim thresholds by 120 ms,
// rebuilt from silence in the next pause, until five clean minutes pass. A
// second step cut few more gaps in replayed sessions but held the queue near
// 330 ms. The 60 ms sink lead keeps LiveKit's native queue playing through
// event-loop stalls.
export const GPT_LIVE_OUTPUT_PLAYOUT = {
  targetBufferMs: 140,
  maxBufferMs: 1_000,
  trimSilenceHeadroomMs: 120,
  padSilenceBelowMs: 80,
  underrunBackoff: { stepMs: 120, maxMs: 120, decayAfterMs: 300_000 },
  leadMs: 60,
} as const;
const MAX_REPLAYED_UPDATES = 256;
const MAX_PENDING_OUTPUT_BYTES = 480_000;
// GPT-Live rejects thinking appends above 500 provider tokens; leave headroom
// for provider-side framing.
const MAX_THINKING_TOKENS = 450;
const DEFAULT_VOICE = 'marin';
// The composite vision lane samples at most once a second and only on change.
const VIDEO_MAX_FPS = 1;
// A replacement connection only gets the last frame back if it is this fresh.
const VIDEO_RESEND_MAX_AGE_MS = 30_000;
// Klex Cloud gateway closes that a replacement session cannot fix: invalid
// request, out of credits, policy rejection and no upstream target. Drains
// (1001) and upstream drops (4502) stay recoverable.
const TERMINAL_CLOSE_CODES = new Set([4400, 4402, 4403, 4503]);

// Client errors on the upgrade (bad token, out of credits, forbidden) repeat
// on a replacement; timeouts and rate limits may not.
function isTerminalHandshakeStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}
const DEFAULT_FRONTEND_INSTRUCTIONS =
  'Use native client delegation for internal thinking and actions.';

class GPTLiveSession implements RealtimeModelSession {
  private readonly outputPlayout = createPcmAudioPlayoutBuffer(
    GPT_LIVE_OUTPUT_PLAYOUT,
  );
  private readonly eventQueue = new BoundedAsyncQueue<RealtimeModelEvent>(32);
  private readonly closure = deferred<RealtimeEndpointClosure>();
  private readonly ready = deferred<void>();
  private readonly inputMixer = createPcmAudioMixer();
  private readonly inputResampler = createPcmResampler('48-to-24');
  private outputResampler = createPcmResampler('24-to-48');
  private protocolState = createGPTLiveProtocolState();
  private readonly transcriptGrouper = createGPTLiveTranscriptGrouper();
  private readonly delegationResponses = new Map<string, string>();
  private readonly clientDelegations = new Set<string>();
  private readonly requestDelegations = new Map<string, string>();
  private readonly liveTranscript: Array<{
    eventId: string;
    text: string;
    startMs: number;
    endMs: number;
  }> = [];
  private delegatedThrough = -1;
  private readonly pendingAppends = new Map<
    string,
    {
      resolve(): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly calls = new Map<
    string,
    { responseId: string; resultSent: boolean }
  >();
  private readonly completedResponses = new Set<string>();
  private readonly failedResponses = new Set<string>();
  private readonly continuedResponses = new Set<string>();
  private readonly delegationStartedAt = new Map<string, number>();
  private readonly inputTask: Promise<void>;
  private startupTimer: ReturnType<typeof setTimeout>;
  private outputBuffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private outputWork = Promise.resolve();
  private pendingOutputBytes = 0;
  private eventWork = Promise.resolve();
  private finalTranscriptEvents: RealtimeModelEvent[] = [];
  private sequence = 0;
  private timestampUs = 0;
  private settled = false;
  private acceptingUpdates = true;
  private replacementAttempt = 0;
  private connectionGeneration = 0;
  private socketReady = false;
  private reconnectReady: Deferred<void> | undefined;
  private readonly replayedUpdates: Array<{
    readonly item: Record<string, unknown>;
    readonly thinking: Record<string, unknown> | undefined;
    readonly requestResponse: boolean;
  }> = [];
  private recoverySafe = true;
  private providerSessionId: string | undefined;
  private usageSeconds = 0;
  private contextWindowRatio: number | undefined;
  private finalUsageConfirmed = false;
  private readySettled = false;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private videoNote: string | undefined;
  private latestVideo:
    | { frame: EncodedImageFrame; receivedAt: number }
    | undefined;
  private videoNotes = 0;

  readonly audioInputs = {
    attach: (source: AudioSource) => this.attachSource(source),
  };
  readonly audioOutput = this.outputPlayout.audioOutput;
  readonly events = this.eventQueue;
  readonly closed = this.closure.promise;
  readonly videoInput: RealtimeVideoInput | undefined;

  constructor(
    private socket: GPTLiveWebSocket,
    private readonly reconnect: () => GPTLiveWebSocket,
    private readonly sessionConfig: GPTLiveSessionConfig,
    private readonly signal: AbortSignal,
    private readonly startupTimeoutMs: number,
    private readonly logger: ModuleLogger,
    private readonly span: Span,
    video = false,
  ) {
    this.videoInput = video
      ? {
          maxFps: VIDEO_MAX_FPS,
          write: async (frame) => this.writeVideo(frame),
          clear: () => {
            this.latestVideo = undefined;
            this.videoNote = undefined;
          },
          describe: async (text) => this.describeVideo(text),
        }
      : undefined;
    this.bindSocket(socket);
    signal.addEventListener('abort', this.handleAbort, { once: true });
    this.startupTimer = this.readinessTimer('setup');
    this.inputTask = this.consumeMixedInput();
    void this.inputTask.catch((error: unknown) => this.fail(error));
    monitorRealtimeAudio({
      provider: 'gpt-live',
      mixer: this.inputMixer,
      playout: this.outputPlayout,
      logger: this.logger,
      span: this.span,
      until: this.closed,
    });
    if (signal.aborted) this.handleAbort();
  }

  waitUntilReady(): Promise<void> {
    return this.ready.promise;
  }

  async sendUpdate(update: InteractionUpdateEnvelope): Promise<void> {
    await this.ready.promise;
    if (!this.acceptingUpdates)
      throw new Error('GPT-Live session is no longer accepting updates');
    // Startup is seeded as a provider-local user hello, not commentary.
    if (update.event.context.metadata.kind === 'realtime-session-started')
      return;
    await this.sendDelivery({
      callId: '',
      eventId: update.eventId,
      sequence: update.sequence,
      kind: 'context',
      text: update.requestResponse
        ? (update.modelText ?? renderInteractionUpdateText(update.event))
        : truncateToTokenBudget(
            update.modelText ?? renderInteractionUpdateText(update.event),
            MAX_THINKING_TOKENS,
          ),
      delivery: update.requestResponse ? 'when-idle' : 'silent',
    });
  }

  async sendDelivery(
    update: RealtimeDelivery,
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    await this.ready.promise;
    if (!this.acceptingUpdates) throw new Error('GPT-Live session is closed');
    if (!isCurrent()) return;
    // Native appends cannot yet be replayed safely into a replacement session.
    this.recoverySafe = false;
    // Native client mode leaves speech scheduling/interruption to the provider.
    let remaining = update.text;
    let index = 0;
    while (remaining) {
      if (!isCurrent()) return;
      const content = truncateToTokenBudget(remaining, 480);
      if (!content) throw new Error('Unable to fit live append');
      const eventId = `${update.eventId}:${index++}`;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingAppends.delete(eventId);
          reject(new Error('Live append acknowledgement timeout'));
        }, 5_000);
        this.pendingAppends.set(eventId, { resolve, reject, timer });
        try {
          this.send({
            type:
              update.delivery === 'silent'
                ? 'session.thinking.append'
                : 'session.commentary.append',
            event_id: eventId,
            delegation_id: update.requestId
              ? (this.requestDelegations.get(update.requestId) ?? null)
              : null,
            content,
          });
        } catch (error) {
          clearTimeout(timer);
          this.pendingAppends.delete(eventId);
          reject(error);
        }
      });
      remaining = remaining.slice(content.length);
    }
  }

  async sendToolResult(result: InteractionToolResult): Promise<void> {
    await this.ready.promise;
    if (this.clientDelegations.has(result.executionId)) {
      if (
        result.status === 'success' &&
        typeof result.output === 'object' &&
        result.output !== null &&
        'requestId' in result.output &&
        typeof result.output.requestId === 'string'
      )
        this.requestDelegations.set(
          result.output.requestId,
          result.executionId,
        );
      this.send({
        type: 'session.thinking.append',
        event_id: `${result.executionId}:accepted`,
        delegation_id: result.executionId,
        content:
          result.status === 'success'
            ? 'The default agent accepted the request. Work is not complete; status checks and changes go through delegation.'
            : 'The default agent could not accept the request. Ask for clarification.',
      });
      return;
    }
    throw new Error('Unexpected execution tool in client delegation mode');
  }

  async close(): Promise<void> {
    if (this.settled || !this.acceptingUpdates)
      return this.closed.then(() => undefined);
    this.acceptingUpdates = false;
    const deadline = Date.now() + FINALIZATION_TIMEOUT_MS;
    while (
      [...this.calls.values()].some((call) => !call.resultSent) &&
      Date.now() < deadline
    )
      await delay(10);
    if ([...this.calls.values()].some((call) => !call.resultSent)) {
      this.fail(new Error('GPT-Live tool finalization timed out'));
      await this.closed;
      return;
    }
    if (this.socket.readyState === OPEN) {
      this.send({ type: 'session.close' });
      this.closeTimer ??= setTimeout(
        () => this.fail(new Error('GPT-Live close confirmation timed out')),
        CLOSE_TIMEOUT_MS,
      );
    } else {
      this.finish({ type: 'closed', reason: 'closed-before-ready' });
    }
    await this.closed;
  }

  private bindSocket(socket: GPTLiveWebSocket): void {
    const ifCurrent = (action: () => void): void => {
      if (this.socket === socket) action();
    };
    socket.on('open', () => ifCurrent(this.handleOpen));
    socket.on('message', (data) => ifCurrent(() => this.handleMessage(data)));
    socket.on('error', (error) => ifCurrent(() => this.handleError(error)));
    socket.on('close', (code, reason) =>
      ifCurrent(() => this.handleSocketClose(code, reason)),
    );
    socket.on('unexpected-response', (request, response) =>
      ifCurrent(() => this.handleUnexpectedResponse(socket, request, response)),
    );
    socket.media?.onAudio((pcm) => ifCurrent(() => this.handleMediaAudio(pcm)));
  }

  private readonly handleOpen = (): void => {
    if (this.settled) return;
    this.span.addEvent('gpt_live.socket_opened', {
      'gpt_live.replacement_attempt': this.replacementAttempt,
    });
    this.send({ type: 'session.start', session: this.sessionConfig });
  };

  private readonly handleMessage = (data: RawData): void => {
    if (this.settled) return;
    let event: GPTLiveServerEvent;
    try {
      const raw = parseLiveEventJson(data.toString());
      const providerError = providerErrorLogView(raw);
      if (providerError !== undefined)
        this.logger.warn(
          { providerSessionId: this.providerSessionId, providerError },
          'GPT-Live provider error event received',
        );
      event = parseLiveServerEvent(raw);
      this.protocolState.apply(event);
    } catch (error) {
      this.fail(error);
      return;
    }

    switch (event.type) {
      case 'session-started':
        this.providerSessionId = event.sessionId;
        this.span.addEvent('gpt_live.session_started', {
          'gpt_live.provider_session_id': event.sessionId,
          'gpt_live.replacement_attempt': this.replacementAttempt,
        });
        this.span.setAttribute('gpt_live.provider_session_id', event.sessionId);
        this.logger.info(
          {
            providerSessionId: event.sessionId,
            replacementAttempt: this.replacementAttempt,
          },
          'GPT-Live session started',
        );
        this.markReady();
        break;
      case 'session-closed':
        this.usageSeconds = event.usageSeconds;
        this.finalUsageConfirmed = true;
        this.logger.info(
          {
            providerSessionId: event.sessionId,
            usageSeconds: event.usageSeconds,
            closeReason: event.reason,
            finalUsageConfirmed: true,
          },
          'GPT-Live session closed',
        );
        this.finish({ type: 'closed', reason: event.reason });
        break;
      case 'provider-error':
        this.fail(
          new Error(
            `GPT-Live provider error ${event.error.code}: ${event.error.message}`,
          ),
        );
        break;
      case 'output-audio-delta':
        this.recoverySafe = false;
        this.handleOutputAudio(event.delta);
        break;
      case 'transcript-delta':
        this.recoverySafe = false;
        if (
          event.speaker === 'user' &&
          !this.liveTranscript.some((item) => item.eventId === event.eventId)
        ) {
          this.liveTranscript.push({
            eventId: event.eventId,
            text: event.delta,
            startMs: event.startMs,
            endMs: event.endMs,
          });
          this.liveTranscript.sort((a, b) => a.startMs - b.startMs);
          while (
            this.liveTranscript.length > 128 ||
            this.liveTranscript.reduce(
              (sum, item) => sum + item.text.length,
              0,
            ) > 32_000
          )
            this.liveTranscript.shift();
        }
        try {
          for (const group of this.transcriptGrouper.add(event))
            this.emitEvent({ type: 'approximate-transcript-group', ...group });
        } catch (error) {
          this.fail(error);
        }
        break;
      case 'append-accepted': {
        const pending = this.pendingAppends.get(event.clientEventId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAppends.delete(event.clientEventId);
          pending.resolve();
        }
        break;
      }
      case 'client-delegation': {
        this.recoverySafe = false;
        if (this.clientDelegations.has(event.delegationId)) break;
        if (this.clientDelegations.size >= 4096) {
          this.fail(new Error('Delegation capacity exceeded'));
          break;
        }
        this.clientDelegations.add(event.delegationId);
        const previous = this.delegatedThrough;
        this.delegatedThrough = Math.max(previous, event.offsetMs);
        const task = new Promise<void>((resolve) => setTimeout(resolve, 300))
          .then(() => {
            if (this.settled) return;
            const text = this.liveTranscript
              .filter(
                (item) =>
                  item.endMs > previous && item.startMs <= event.offsetMs,
              )
              .map((item) => item.text)
              .join('')
              .trim();
            if (!text) {
              this.send({
                type: 'session.commentary.append',
                event_id: `${event.eventId}:missing`,
                delegation_id: event.delegationId,
                content: 'I could not capture the request. Please repeat it.',
              });
              return;
            }
            this.emitEvent({
              type: 'tool-call',
              eventId: event.eventId,
              request: {
                executionId: event.delegationId,
                name: DELEGATION_TOOL.name,
                input: { intent: 'task', text },
              },
            });
          })
          .catch((error: unknown) => this.fail(error));
        this.eventWork = Promise.all([this.eventWork, task]).then(
          () => undefined,
        );
        break;
      }
      case 'delegation-created':
        this.recoverySafe = false;
        this.delegationResponses.set(event.delegationId, event.responseId);
        this.delegationStartedAt.set(event.delegationId, Date.now());
        break;
      case 'response-started':
        this.recoverySafe = false;
        this.delegationResponses.set(event.delegationId, event.responseId);
        break;
      case 'response-function-call':
        this.fail(
          new Error('Responses execution events are forbidden in client mode'),
        );
        break;
      case 'response-terminal': {
        this.recoverySafe = false;
        if (event.status === 'completed')
          this.completedResponses.add(event.responseId);
        else this.failedResponses.add(event.responseId);
        const startedAt = this.delegationStartedAt.get(event.delegationId);
        this.logger.info(
          {
            providerSessionId: this.providerSessionId,
            delegationId: event.delegationId,
            responseId: event.responseId,
            delegationLatencyMs:
              startedAt === undefined ? undefined : Date.now() - startedAt,
            backendInputTokens: event.inputTokens,
            backendOutputTokens: event.outputTokens,
            status: event.status,
          },
          'GPT-Live delegated response completed',
        );
        break;
      }
      case 'response-error': {
        this.recoverySafe = false;
        const responseId = this.delegationResponses.get(event.delegationId);
        if (responseId !== undefined) this.failedResponses.add(responseId);
        this.logger.warn(
          {
            providerSessionId: this.providerSessionId,
            delegationId: event.delegationId,
            responseId,
            errorCode: event.code,
            errorMessage: event.message,
          },
          'GPT-Live delegated response failed',
        );
        break;
      }
      case 'usage-updated':
        this.usageSeconds = event.usageSeconds;
        this.contextWindowRatio = event.contextWindowRatio;
        this.logger.debug(
          {
            providerSessionId: this.providerSessionId,
            usageSeconds: this.usageSeconds,
            contextWindowRatio: this.contextWindowRatio,
          },
          'GPT-Live usage updated',
        );
        break;
      default:
        break;
    }
  };

  private readonly handleUnexpectedResponse = (
    socket: GPTLiveWebSocket,
    _request: ClientRequest,
    response: IncomingMessage,
  ): void => {
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    const maxCapturedBytes = 16_384;
    response.on('data', (chunk: Buffer | string) => {
      if (capturedBytes >= maxCapturedBytes) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxCapturedBytes - capturedBytes;
      chunks.push(buffer.subarray(0, remaining));
      capturedBytes += Math.min(buffer.length, remaining);
    });
    response.once('end', () => {
      if (this.settled || this.socket !== socket) return;
      const body = Buffer.concat(chunks).toString('utf8');
      const status = [response.statusCode, response.statusMessage]
        .filter(Boolean)
        .join(' ');
      const error = new Error(
        `GPT-Live handshake rejected: ${status}${body ? ` — ${body}` : ''}`,
      );
      this.span.addEvent('gpt_live.handshake_rejected', {
        'error.message': error.message,
        'gpt_live.replacement_attempt': this.replacementAttempt,
        'http.response.status_code': response.statusCode ?? 0,
        'http.response.body': body,
        'server.request_id': response.headers['x-request-id'] ?? '',
      });
      if (isTerminalHandshakeStatus(response.statusCode)) {
        this.fail(error);
        return;
      }
      this.handleError(error);
      this.handleSocketClose();
    });
    response.once('error', (error) => {
      if (this.socket === socket) this.handleError(error);
    });
  };

  private readonly handleError = (error: Error): void => {
    if (this.settled) return;
    this.span.recordException(error);
    this.span.addEvent('gpt_live.socket_error', {
      'error.type': error.name,
      'error.message': error.message,
      'gpt_live.replacement_attempt': this.replacementAttempt,
    });
    this.logger.warn({ error }, 'GPT-Live socket error');
  };

  private readonly handleSocketClose = (
    code?: number,
    reason?: Buffer,
  ): void => {
    if (this.settled) return;
    this.socketReady = false;
    const closeReason = reason?.toString('utf8').slice(0, 120) ?? '';
    this.span.addEvent('gpt_live.socket_closed', {
      'gpt_live.provider_session_id': this.providerSessionId ?? '',
      'gpt_live.replacement_attempt': this.replacementAttempt,
      'websocket.close_code': code ?? 0,
      'websocket.close_reason': closeReason,
    });
    const failure = this.socket.media?.failure;
    if (
      code !== undefined &&
      (TERMINAL_CLOSE_CODES.has(code) ||
        code === GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE)
    ) {
      this.fail(
        failure ??
          new Error(
            `GPT-Live session closed by the server: ${closeReason || 'no reason'} (${code})`,
          ),
      );
      return;
    }
    const hasAmbiguousWork = [...this.calls.values()].some(
      (call) => !call.resultSent,
    );
    if (
      this.acceptingUpdates &&
      this.replacementAttempt === 0 &&
      !hasAmbiguousWork &&
      this.recoverySafe
    ) {
      this.replacementAttempt = 1;
      this.logger.warn(
        {
          providerSessionId: this.providerSessionId,
          replacementAttempt: this.replacementAttempt,
        },
        'GPT-Live connection lost; opening replacement',
      );
      this.connectionGeneration += 1;
      this.outputBuffer = new Uint8Array(0);
      this.outputPlayout.reset();
      this.outputResampler = createPcmResampler('24-to-48');
      this.protocolState = createGPTLiveProtocolState();
      this.delegationResponses.clear();
      this.delegationStartedAt.clear();
      this.completedResponses.clear();
      this.failedResponses.clear();
      this.continuedResponses.clear();
      this.reconnectReady = deferred<void>();
      void this.reconnectReady.promise.catch(() => undefined);
      clearTimeout(this.startupTimer);
      this.startupTimer = this.readinessTimer('replacement setup');
      try {
        this.socket = this.reconnect();
        this.bindSocket(this.socket);
        return;
      } catch (error) {
        this.fail(error);
        return;
      }
    }
    this.fail(
      failure ??
        new Error(
          hasAmbiguousWork
            ? 'GPT-Live socket closed during delegated work'
            : this.recoverySafe
              ? 'GPT-Live socket closed without session.closed'
              : 'GPT-Live recovery replay limit exceeded',
        ),
    );
  };

  private readonly handleAbort = (): void => {
    if (!this.settled)
      void this.close().catch((error: unknown) => this.fail(error));
  };

  private async attachSource(source: AudioSource): Promise<void> {
    await this.ready.promise;
    if (this.settled) throw new Error('GPT-Live session is closed');
    await this.inputMixer.audioInputs.attach(source);
  }

  private async consumeMixedInput(): Promise<void> {
    for await (const frame of this.inputMixer.audioOutput) {
      if (this.settled) return;
      if (
        frame.encoding !== 'pcm-s16le' ||
        frame.sampleRateHz !== INPUT_SAMPLE_RATE_HZ ||
        frame.channels !== 1
      )
        throw new Error('GPT-Live input requires 48 kHz mono PCM16');
      if (frame.data.byteLength === 0 || frame.data.byteLength % 2 !== 0)
        throw new Error('GPT-Live input requires complete PCM16 samples');
      const media = this.socket.media;
      if (media) {
        if (!this.socketReady) continue;
        this.recoverySafe = false;
        media.sendAudio(frame.data);
        continue;
      }
      const audio = this.inputResampler.process(frame.data);
      if (!this.socketReady) continue;
      this.recoverySafe = false;
      this.send({
        type: 'session.input_audio.append',
        audio: Buffer.from(audio).toString('base64'),
      });
    }
  }

  private handleOutputAudio(delta: string): void {
    let chunk: Uint8Array;
    try {
      chunk = Buffer.from(delta, 'base64');
      if (
        chunk.byteLength === 0 ||
        chunk.byteLength % 2 !== 0 ||
        chunk.byteLength > GPT_LIVE_MAX_AUDIO_DELTA_BYTES
      )
        throw new Error('GPT-Live audio delta exceeds its PCM16 bounds');
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.pendingOutputBytes + chunk.byteLength > MAX_PENDING_OUTPUT_BYTES) {
      this.fail(new Error('GPT-Live pending output audio limit exceeded'));
      return;
    }
    this.pendingOutputBytes += chunk.byteLength;
    const generation = this.connectionGeneration;
    this.outputWork = this.outputWork
      .then(() => this.emitOutputAudio(chunk, generation))
      .catch((error: unknown) => this.fail(error))
      .finally(() => {
        this.pendingOutputBytes -= chunk.byteLength;
      });
  }

  /** Decoded RTP audio is already 48 kHz, so it skips the resampler. */
  private handleMediaAudio(pcm: Uint8Array): void {
    if (this.settled || pcm.byteLength === 0 || pcm.byteLength % 2 !== 0)
      return;
    if (this.pendingOutputBytes + pcm.byteLength > MAX_PENDING_OUTPUT_BYTES) {
      this.fail(new Error('GPT-Live pending output audio limit exceeded'));
      return;
    }
    this.recoverySafe = false;
    this.pendingOutputBytes += pcm.byteLength;
    const generation = this.connectionGeneration;
    this.outputWork = this.outputWork
      .then(async () => {
        if (generation !== this.connectionGeneration) return;
        const frame: AudioFrame = {
          encoding: 'pcm-s16le',
          sampleRateHz: INPUT_SAMPLE_RATE_HZ,
          channels: 1,
          sequence: this.sequence++,
          timestampUs: this.timestampUs,
          data: pcm,
        };
        this.timestampUs += Math.round(
          (pcm.byteLength / 2 / INPUT_SAMPLE_RATE_HZ) * 1_000_000,
        );
        await this.outputPlayout.write(frame);
      })
      .catch((error: unknown) => this.fail(error))
      .finally(() => {
        this.pendingOutputBytes -= pcm.byteLength;
      });
  }

  private writeVideo(frame: EncodedImageFrame): void {
    if (this.settled) return;
    if (frame.mimeType !== 'image/jpeg' || frame.data.byteLength === 0)
      throw new Error('GPT-Live video input requires non-empty JPEG');
    this.latestVideo = { frame, receivedAt: Date.now() };
    if (this.socketReady) this.socket.media?.sendVideo(frame);
  }

  /** Source notes go in as silent thinking so they never prompt speech. */
  private describeVideo(text: string): void {
    const content = truncateToTokenBudget(text.trim(), MAX_THINKING_TOKENS);
    if (!content || this.settled) return;
    this.videoNote = content;
    if (this.socketReady) this.sendVideoNote();
  }

  private sendVideoNote(): void {
    const content = this.videoNote;
    if (!content || !this.acceptingUpdates) return;
    this.recoverySafe = false;
    this.send({
      type: 'session.thinking.append',
      event_id: `video-note:${this.videoNotes++}`,
      delegation_id: null,
      content,
    });
  }

  private async emitOutputAudio(
    chunk: Uint8Array,
    generation: number,
  ): Promise<void> {
    if (generation !== this.connectionGeneration) return;
    this.outputBuffer = concat(this.outputBuffer, chunk);
    while (this.outputBuffer.byteLength >= OUTPUT_FRAME_BYTES) {
      if (generation !== this.connectionGeneration) return;
      const providerFrame = this.outputBuffer.slice(0, OUTPUT_FRAME_BYTES);
      this.outputBuffer = this.outputBuffer.slice(OUTPUT_FRAME_BYTES);
      const frame: AudioFrame = {
        encoding: 'pcm-s16le',
        sampleRateHz: INPUT_SAMPLE_RATE_HZ,
        channels: 1,
        sequence: this.sequence++,
        timestampUs: this.timestampUs,
        data: this.outputResampler.process(providerFrame),
      };
      this.timestampUs += OUTPUT_FRAME_DURATION_MS * 1_000;
      await this.outputPlayout.write(frame);
    }
  }

  private emitEvent(event: RealtimeModelEvent): void {
    this.eventWork = this.eventWork
      .then(() => this.eventQueue.push(event))
      .catch((error: unknown) => this.fail(error));
  }

  private send(event: Record<string, unknown>): void {
    if (this.settled) throw new Error('GPT-Live session is closed');
    if (this.socket.readyState !== OPEN)
      throw new Error('GPT-Live socket is not open');
    this.socket.send(JSON.stringify(event));
  }

  private markReady(): void {
    this.socketReady = true;
    clearTimeout(this.startupTimer);
    const latest = this.latestVideo;
    if (latest && Date.now() - latest.receivedAt <= VIDEO_RESEND_MAX_AGE_MS)
      this.socket.media?.sendVideo(latest.frame);
    this.sendVideoNote();
    if (this.reconnectReady !== undefined) {
      this.replayUpdates();
      this.reconnectReady.resolve();
      this.reconnectReady = undefined;
    }
    if (this.readySettled) return;
    this.readySettled = true;
    this.ready.resolve();
  }

  private replayUpdates(): void {
    let requestResponse = false;
    for (const update of this.replayedUpdates) {
      this.send(update.item);
      if (update.thinking !== undefined) this.send(update.thinking);
      requestResponse = requestResponse || update.requestResponse;
    }
    if (requestResponse)
      throw new Error('Legacy Responses replay is forbidden');
  }

  private readinessTimer(phase: string): ReturnType<typeof setTimeout> {
    return setTimeout(
      () => this.fail(new Error(`GPT-Live ${phase} timed out`)),
      this.startupTimeoutMs,
    );
  }

  private fail(error: unknown): void {
    this.logger.error(
      {
        error,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
        providerSessionId: this.providerSessionId,
      },
      'GPT-Live session failed',
    );
    this.finish({ type: 'failed', error });
  }

  private finish(closure: RealtimeEndpointClosure): void {
    if (this.settled) return;
    this.settled = true;
    for (const pending of this.pendingAppends.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new Error('GPT-Live disconnected before append acknowledgement'),
      );
    }
    this.pendingAppends.clear();
    this.span.setAttribute('gpt_live.closure_type', closure.type);
    if (closure.type === 'failed') {
      const error = closure.error;
      this.span.recordException(error instanceof Error ? error : String(error));
      this.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
    } else {
      this.span.setAttribute('gpt_live.close_reason', closure.reason ?? '');
      this.span.setStatus({ code: SpanStatusCode.OK });
    }
    if (!this.finalUsageConfirmed)
      this.logger.warn(
        {
          providerSessionId: this.providerSessionId,
          usageSeconds: this.usageSeconds,
          contextWindowRatio: this.contextWindowRatio,
          finalUsageConfirmed: false,
          closeReason:
            closure.type === 'closed' ? closure.reason : 'session-failed',
        },
        'GPT-Live session ended without confirmed final usage',
      );
    clearTimeout(this.startupTimer);
    if (this.closeTimer !== undefined) clearTimeout(this.closeTimer);
    this.reconnectReady?.reject(
      closure.type === 'failed'
        ? closure.error
        : new Error('GPT-Live session closed during recovery'),
    );
    this.reconnectReady = undefined;
    this.signal.removeEventListener('abort', this.handleAbort);
    this.finalTranscriptEvents = this.transcriptGrouper
      .flush()
      .map((group) => ({ type: 'approximate-transcript-group', ...group }));
    if (!this.readySettled) {
      this.readySettled = true;
      if (closure.type === 'failed') this.ready.reject(closure.error);
      else
        this.ready.reject(
          new Error(`GPT-Live session closed: ${closure.reason}`),
        );
    }
    if (this.socket.readyState === OPEN) this.socket.close();
    else this.socket.terminate();
    void this.finalize(closure);
  }

  private async finalize(closure: RealtimeEndpointClosure): Promise<void> {
    await Promise.allSettled([this.inputMixer.close(), this.inputTask]);
    await this.finalizeOutput(closure);
    await Promise.race([this.eventWork, delay(EVENT_DRAIN_TIMEOUT_MS)]);
    for (const event of this.finalTranscriptEvents)
      this.eventQueue.pushTerminal(event);
    this.finalTranscriptEvents = [];
    this.eventQueue.close(
      closure.type === 'failed' ? closure.error : undefined,
    );
    this.closure.resolve(closure);
    this.span.end();
  }

  private async finalizeOutput(
    closure: RealtimeEndpointClosure,
  ): Promise<void> {
    const drain = async (): Promise<void> => {
      await this.outputWork;
      if (closure.type !== 'closed' || this.outputBuffer.byteLength === 0)
        return;
      const padding = new Uint8Array(
        OUTPUT_FRAME_BYTES - this.outputBuffer.byteLength,
      );
      await this.emitOutputAudio(padding, this.connectionGeneration);
    };
    await Promise.race([
      drain().catch(() => undefined),
      delay(OUTPUT_DRAIN_TIMEOUT_MS),
    ]);
    const gracefulClose = this.outputPlayout.close({
      drain: closure.type === 'closed',
      error: closure.type === 'failed' ? closure.error : undefined,
    });
    const closed = await Promise.race([
      gracefulClose.then(() => true),
      delay(OUTPUT_DRAIN_TIMEOUT_MS).then(() => false),
    ]);
    if (!closed) await this.outputPlayout.close();
  }
}

class GPTLiveSessionFactory implements RealtimeModelSessionFactory {
  constructor(
    private readonly config: ResolvedOpenAILiveConfig,
    private readonly connect: GPTLiveWebSocketConnector,
    private readonly connectWebRTC: GPTLiveWebRTCConnector,
    private readonly videoCapable: boolean,
    private readonly startupTimeoutMs: number,
    private readonly frontendInstructions: string,
    private readonly voice: string,
    private readonly logger: ModuleLogger,
  ) {}

  async create(options: {
    namespace: string;
    sessionId: string;
    signal: AbortSignal;
    context?: PreparedInferenceContext;
    video?: boolean;
  }): Promise<RealtimeModelSession> {
    // Negotiating video bills the whole session at the video rate, so the
    // WebRTC path is used only when the call can carry video.
    if (!this.videoCapable || options.video !== true)
      return this.createSession(options, false);
    let lastConnection: GPTLiveWebSocket | undefined;
    try {
      return await this.createSession(options, true, (connection) => {
        lastConnection = connection;
      });
    } catch (error) {
      if (options.signal.aborted || !lastConnection?.media?.unreachable)
        throw error;
      this.logger.warn(
        { error, namespace: options.namespace, sessionId: options.sessionId },
        'GPT-Live media unreachable; continuing audio-only over WebSocket',
      );
      return this.createSession(options, false);
    }
  }

  private async createSession(
    options: {
      namespace: string;
      sessionId: string;
      signal: AbortSignal;
      context?: PreparedInferenceContext;
    },
    video: boolean,
    onConnection?: (connection: GPTLiveWebSocket) => void,
  ): Promise<RealtimeModelSession> {
    const endpoint = new URL(
      video
        ? openAILiveSessionsUrl(this.config.baseUrl)
        : openAILiveWebSocketUrl(this.config.baseUrl),
    );
    const span = tracer.startSpan('gpt_live.session', {
      attributes: {
        'gpt_live.external_media_session_id': options.sessionId,
        'gpt_live.namespace': options.namespace,
        'gpt_live.model': this.config.modelId,
        'gpt_live.transport': video ? 'webrtc' : 'websocket',
        'server.address': endpoint.hostname,
        'server.port': endpoint.port,
        'url.path': endpoint.pathname,
        'url.scheme': endpoint.protocol.slice(0, -1),
      },
    });
    let spanTransferred = false;
    try {
      if (options.context === undefined)
        throw new Error('GPT-Live requires prepared inference context');
      const prepared = buildGPTLiveSessionConfig(options.context, {
        modelId: this.config.modelId,
        frontendInstructions: this.frontendInstructions,
        voice: this.voice,
        speechEagerness: this.config.speechEagerness,
      });
      const reconnect = video
        ? () => {
            const connection = this.connectWebRTC({
              url: endpoint.toString(),
              apiKey: this.config.apiKey,
              video: true,
              logger: this.logger,
            });
            onConnection?.(connection);
            return connection;
          }
        : () =>
            this.connect(endpoint.toString(), {
              headers: {
                Authorization: `Bearer ${this.config.apiKey}`,
              },
            });
      const socket = reconnect();
      const session = new GPTLiveSession(
        socket,
        reconnect,
        prepared.session,
        options.signal,
        video
          ? Math.max(this.startupTimeoutMs, WEBRTC_STARTUP_TIMEOUT_MS)
          : this.startupTimeoutMs,
        this.logger,
        span,
        video,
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

export function createGPTLiveProcessorFactory(options: {
  logging: RootLogger;
  config: ResolvedOpenAILiveConfig;
  connect?: GPTLiveWebSocketConnector;
  connectWebRTC?: GPTLiveWebRTCConnector;
  /**
   * True when the model accepts video. Sessions then use WebRTC whenever
   * the call can carry video, unless `config.video` is false.
   */
  video?: boolean;
  startupTimeoutMs?: number;
  frontendInstructions?: string;
  voice?: string;
}): RealtimeModelSessionFactory {
  return new GPTLiveSessionFactory(
    options.config,
    options.connect ??
      ((url, socketOptions) => new WebSocket(url, socketOptions)),
    options.connectWebRTC ??
      ((webRTCOptions) => new GPTLiveWebRTCConnection(webRTCOptions)),
    options.video === true && options.config.video !== false,
    options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
    options.frontendInstructions ?? DEFAULT_FRONTEND_INSTRUCTIONS,
    options.voice ?? options.config.voiceId ?? DEFAULT_VOICE,
    options.logging.child({
      name: 'gpt-live',
      bindings: { module: 'gpt-live' },
    }),
  );
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = new Uint8Array(left.byteLength + right.byteLength);
  result.set(left);
  result.set(right, left.byteLength);
  return result;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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
