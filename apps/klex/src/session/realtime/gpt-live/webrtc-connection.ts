import { EventEmitter } from 'node:events';

import type OpusScript from 'opusscript';
import type {
  MediaStreamTrack,
  RTCDataChannel,
  RTCPeerConnection,
} from 'werift';

import type { ModuleLogger } from '@stagewise/logger';

import type { EncodedImageFrame } from '../model-session';
import {
  createFfmpegH264Encoder,
  type H264Encoder,
  type H264EncoderFactory,
} from './h264-encoder';

/**
 * Media channel of a GPT-Live connection that carries audio on RTP tracks
 * instead of JSON events. Audio is 48 kHz mono PCM16 in both directions.
 */
export interface GPTLiveMediaChannel {
  sendAudio(pcm: Uint8Array): void;
  onAudio(listener: (pcm: Uint8Array) => void): void;
  /** Keeps only the newest frame while one is being encoded. */
  sendVideo(frame: EncodedImageFrame): void;
  /** Why the connection failed, worded for the person on the call. */
  readonly failure: Error | undefined;
  /**
   * True when the session was created but media never connected, which is
   * what blocked UDP looks like. Audio can still run over the WebSocket.
   */
  readonly unreachable: boolean;
}

export interface GPTLiveWebRTCOptions {
  /** `POST` endpoint, `{baseUrl}/live/sessions`. */
  readonly url: string;
  readonly apiKey: string;
  /**
   * Adds a send-only H.264 transceiver. Negotiating video bills the whole
   * session at the video rate, shared or not.
   */
  readonly video: boolean;
  readonly logger: ModuleLogger;
  readonly fetch?: typeof fetch;
  readonly encoderFactory?: H264EncoderFactory;
  /** Peer connection options for tests; production uses host candidates. */
  readonly peerConnectionConfig?: Record<string, unknown>;
  /** How long media may take to connect after the answer. */
  readonly connectTimeoutMs?: number;
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const SAMPLE_RATE_HZ = 48_000;
const OPUS_FRAME_SAMPLES = 960;
const OPUS_FRAME_BYTES = OPUS_FRAME_SAMPLES * 2;
const OPUS_FRAME_MS = 20;
const OPUS_PAYLOAD_TYPE = 111;
const MAX_QUEUED_EVENTS = 256;
const MAX_ERROR_BODY_BYTES = 16_384;
const ICE_GATHERING_TIMEOUT_MS = 2_000;
const MEDIA_CONNECT_TIMEOUT_MS = 5_000;
// Klex Cloud closes a WebRTC session whose caller audio stops reaching OpenAI
// for 20 s, so silence fills any gap in the mixed input on the RTP clock.
const SILENCE_FILL_AFTER_MS = 100;
const SILENCE_FILL_INTERVAL_MS = 20;
// A stalled event loop resumes the silence clock instead of bursting.
const SILENCE_MAX_CATCH_UP_FRAMES = 10;
const MAX_REASON_CHARACTERS = 300;
/** Media never connected; the session does not retry WebRTC after this. */
export const GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE = 4900;
const H264_PROFILE =
  'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f';

/**
 * Maps a rejected session `POST` to the close codes the session already
 * treats as terminal for the WebSocket path. Timeouts, rate limits and
 * server errors, including a failed Klex Cloud sideband attach (502), close
 * with 1011, which allows one replacement.
 */
export function webRTCRejectionCloseCode(status: number): number {
  if (status === 402) return 4402;
  if (status === 403) return 4403;
  if (status >= 400 && status < 500 && status !== 408 && status !== 429)
    return 4400;
  return 1011;
}

/** States a rejected session `POST` the way the caller should hear about it. */
export function webRTCRejectionMessage(status: number, body: string): string {
  const detail = errorDetail(body);
  const suffix = detail ? `: ${detail}` : '';
  switch (status) {
    case 400:
      return `GPT-Live rejected the call setup as invalid (400)${suffix}`;
    case 401:
      return `GPT-Live rejected the API key or gateway token (401)${suffix}`;
    case 402:
      return `Out of Klex Cloud credits; GPT-Live cannot start the call (402)${suffix}`;
    case 403:
      return `GPT-Live call setup is not allowed for this model or account (403)${suffix}`;
    case 429:
      return `GPT-Live is rate limited; try the call again shortly (429)${suffix}`;
    case 502:
      return `Klex Cloud could not attach to the GPT-Live session (502)${suffix}`;
    default:
      return `GPT-Live call setup failed (${status})${suffix}`;
  }
}

function errorDetail(body: string): string {
  let detail = body.trim();
  try {
    const parsed = JSON.parse(detail) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const message =
      typeof parsed.error === 'string'
        ? parsed.error
        : (parsed.error?.message ?? parsed.message);
    if (typeof message === 'string') detail = message.trim();
  } catch {
    // Not JSON; keep the text.
  }
  return detail.length > MAX_REASON_CHARACTERS
    ? `${detail.slice(0, MAX_REASON_CHARACTERS - 1)}…`
    : detail;
}

/**
 * GPT-Live over WebRTC behind the WebSocket surface `GPTLiveSession` uses.
 * `open` fires at once; the session's `session.start` becomes the `POST`
 * body, because on WebRTC the HTTP request starts the session. Other events
 * wait for the `oai-events` data channel.
 */
export class GPTLiveWebRTCConnection
  extends EventEmitter
  implements GPTLiveMediaChannel
{
  readyState = CONNECTING;
  readonly media: GPTLiveMediaChannel = this;
  private readonly abort = new AbortController();
  private readonly queued: string[] = [];
  private readonly audioListeners: Array<(pcm: Uint8Array) => void> = [];
  private peer: RTCPeerConnection | undefined;
  private channel: RTCDataChannel | undefined;
  private audioTrack: MediaStreamTrack | undefined;
  private videoTrack: MediaStreamTrack | undefined;
  private encoder: OpusScript | undefined;
  private decoder: OpusScript | undefined;
  private rtp: typeof import('werift') | undefined;
  private inputBuffer: Uint8Array = new Uint8Array(0);
  private lastInputAt = 0;
  private silenceCursor: number | undefined;
  private remoteApplied = false;
  private silenceTimer: ReturnType<typeof setInterval> | undefined;
  private mediaUnreachable = false;
  private audioSequence = Math.floor(Math.random() * 0x10000);
  private audioTimestamp = Math.floor(Math.random() * 0x1_0000_0000);
  private lastReceivedSequence: number | undefined;
  private videoEncoder: H264Encoder | undefined;
  private videoPacketizer:
    | {
        packetize(
          data: Buffer,
          timestamp: number,
        ): import('werift').RtpPacket[];
      }
    | undefined;
  private videoParameterSets: readonly Buffer[] | undefined;
  private pendingVideo: EncodedImageFrame | undefined;
  private encodingVideo = false;
  private videoFailed = false;
  private nextVideoSequence = 0;
  private readonly videoClockStart = performance.now();
  private started = false;
  private closeEmitted = false;
  private answered = false;
  private connected = false;
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  failure: Error | undefined;

  get unreachable(): boolean {
    return this.mediaUnreachable;
  }

  constructor(private readonly options: GPTLiveWebRTCOptions) {
    super();
    setImmediate(() => {
      if (this.readyState !== CONNECTING) return;
      this.readyState = OPEN;
      this.emit('open');
    });
  }

  send(data: string): void {
    if (this.readyState !== OPEN) throw new Error('GPT-Live WebRTC is closed');
    if (!this.started) {
      const event = JSON.parse(data) as { type?: unknown; session?: unknown };
      if (event.type !== 'session.start')
        throw new Error('GPT-Live WebRTC must start with session.start');
      this.started = true;
      void this.start(event.session).catch((error: unknown) =>
        this.failConnection(
          error instanceof Error ? error : new Error(String(error)),
          1011,
        ),
      );
      return;
    }
    const channel = this.channel;
    if (channel?.readyState === 'open') {
      channel.send(data);
      return;
    }
    if (this.queued.length >= MAX_QUEUED_EVENTS)
      throw new Error('GPT-Live WebRTC event queue is full');
    this.queued.push(data);
  }

  close(): void {
    this.shutdown(1000, 'client close');
  }

  terminate(): void {
    this.shutdown(1006, 'client terminate');
  }

  sendAudio(pcm: Uint8Array): void {
    const encoder = this.encoder;
    if (!encoder || this.readyState !== OPEN) return;
    this.lastInputAt = performance.now();
    this.silenceCursor = undefined;
    let buffer =
      this.inputBuffer.byteLength === 0 ? pcm : concat(this.inputBuffer, pcm);
    while (buffer.byteLength >= OPUS_FRAME_BYTES) {
      const frame = Buffer.from(buffer.subarray(0, OPUS_FRAME_BYTES));
      buffer = buffer.subarray(OPUS_FRAME_BYTES);
      this.writeOpus(encoder.encode(frame, OPUS_FRAME_SAMPLES));
    }
    this.inputBuffer = buffer.byteLength === 0 ? new Uint8Array(0) : buffer;
  }

  private writeOpus(payload: Buffer): void {
    const track = this.audioTrack;
    const rtp = this.rtp;
    if (!track || !rtp) return;
    track.writeRtp(
      new rtp.RtpPacket(
        new rtp.RtpHeader({
          payloadType: OPUS_PAYLOAD_TYPE,
          sequenceNumber: this.audioSequence,
          timestamp: this.audioTimestamp,
        }),
        payload,
      ),
    );
    this.audioSequence = (this.audioSequence + 1) & 0xffff;
    this.audioTimestamp = (this.audioTimestamp + OPUS_FRAME_SAMPLES) >>> 0;
  }

  private startSilenceFill(): void {
    if (this.silenceTimer) return;
    const silence = Buffer.alloc(OPUS_FRAME_BYTES);
    this.lastInputAt = performance.now();
    this.silenceTimer = setInterval(() => {
      const encoder = this.encoder;
      if (!encoder || this.readyState !== OPEN) return;
      const now = performance.now();
      if (now - this.lastInputAt < SILENCE_FILL_AFTER_MS) return;
      // The gap since the last input frame is filled too, so RTP time keeps
      // pace with wall time.
      let cursor = this.silenceCursor ?? this.lastInputAt;
      if (now - cursor > SILENCE_MAX_CATCH_UP_FRAMES * OPUS_FRAME_MS) {
        // Skipped frames still advance RTP time, leaving a gap the receiver
        // conceals instead of a clock that lags wall time.
        const skipped = Math.floor(
          (now - OPUS_FRAME_MS - cursor) / OPUS_FRAME_MS,
        );
        this.audioTimestamp =
          (this.audioTimestamp + skipped * OPUS_FRAME_SAMPLES) >>> 0;
        cursor += skipped * OPUS_FRAME_MS;
      }
      while (cursor + OPUS_FRAME_MS <= now) {
        // Opus frames depend on encoder state, so each one is encoded fresh.
        this.writeOpus(encoder.encode(silence, OPUS_FRAME_SAMPLES));
        cursor += OPUS_FRAME_MS;
      }
      this.silenceCursor = cursor;
    }, SILENCE_FILL_INTERVAL_MS);
  }

  onAudio(listener: (pcm: Uint8Array) => void): void {
    this.audioListeners.push(listener);
  }

  sendVideo(frame: EncodedImageFrame): void {
    if (!this.options.video || this.videoFailed || this.readyState !== OPEN)
      return;
    this.pendingVideo = frame;
    if (!this.encodingVideo) void this.pumpVideo();
  }

  private async start(session: unknown): Promise<void> {
    const [rtp, { default: Opus }] = await Promise.all([
      import('werift'),
      import('opusscript'),
    ]);
    if (this.readyState !== OPEN) return;
    this.rtp = rtp;
    this.encoder = new Opus(SAMPLE_RATE_HZ, 1, Opus.Application.VOIP, {
      wasm: false,
    });
    this.decoder = new Opus(SAMPLE_RATE_HZ, 1, Opus.Application.VOIP, {
      wasm: false,
    });
    const peer = new rtp.RTCPeerConnection({
      ...this.options.peerConnectionConfig,
      codecs: {
        audio: [
          new rtp.RTCRtpCodecParameters({
            mimeType: 'audio/opus',
            clockRate: SAMPLE_RATE_HZ,
            channels: 2,
          }),
        ],
        video: [
          new rtp.RTCRtpCodecParameters({
            mimeType: 'video/H264',
            clockRate: 90_000,
            rtcpFeedback: [
              { type: 'nack' },
              { type: 'nack', parameter: 'pli' },
            ],
            parameters: H264_PROFILE,
          }),
        ],
      },
    });
    this.peer = peer;
    peer.connectionStateChange.subscribe((state) => {
      if (state === 'connected') {
        this.connected = true;
        clearTimeout(this.connectTimer);
        this.startSilenceFill();
        return;
      }
      if (state !== 'failed' && state !== 'closed') return;
      if (!this.connected && this.answered) this.failUnreachable();
      else
        this.failConnection(
          new Error(`GPT-Live media connection ${state}`),
          1006,
        );
    });

    const audioTrack = new rtp.MediaStreamTrack({ kind: 'audio' });
    this.audioTrack = audioTrack;
    const audio = peer.addTransceiver(audioTrack, { direction: 'sendrecv' });
    audio.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((packet) =>
        this.handleAudioPacket(packet.header.sequenceNumber, packet.payload),
      );
    });
    if (this.options.video) {
      const videoTrack = new rtp.MediaStreamTrack({ kind: 'video' });
      this.videoTrack = videoTrack;
      peer.addTransceiver(videoTrack, { direction: 'sendonly' });
    }

    const channel = peer.createDataChannel('oai-events');
    this.channel = channel;
    channel.onopen = () => {
      for (const data of this.queued.splice(0)) channel.send(data);
    };
    channel.onmessage = (event) => {
      if (this.readyState !== OPEN) return;
      const data = event.data;
      if (typeof data === 'string') this.emit('message', Buffer.from(data));
      else if (Buffer.isBuffer(data)) this.emit('message', data);
      else if (data instanceof ArrayBuffer)
        this.emit('message', Buffer.from(data));
    };
    channel.onclose = () =>
      this.failConnection(
        new Error('GPT-Live WebRTC data channel closed'),
        1006,
      );

    await peer.setLocalDescription(await peer.createOffer());
    await waitForIceGathering(peer);
    const offer = peer.localDescription?.sdp;
    if (!offer) throw new Error('GPT-Live WebRTC offer is missing');
    if (this.readyState !== OPEN) return;

    const response = await (this.options.fetch ?? fetch)(this.options.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        session: webRTCSession(session),
        transport: { type: 'webrtc', sdp: offer },
      }),
      signal: this.abort.signal,
    });
    if (!response.ok) {
      const body = (await response.text().catch(() => '')).slice(
        0,
        MAX_ERROR_BODY_BYTES,
      );
      const status = [response.status, response.statusText]
        .filter(Boolean)
        .join(' ');
      this.options.logger.warn(
        { status, body: body.slice(0, 2_000) },
        'GPT-Live WebRTC session creation rejected',
      );
      this.failConnection(
        new Error(webRTCRejectionMessage(response.status, body)),
        webRTCRejectionCloseCode(response.status),
      );
      return;
    }
    const answer = (await response.json()) as {
      transport?: { sdp?: unknown };
    };
    if (typeof answer.transport?.sdp !== 'string')
      throw new Error('GPT-Live session response has no SDP answer');
    if (this.readyState !== OPEN) return;
    this.answered = true;
    this.connectTimer = setTimeout(
      () => this.failUnreachable(),
      this.options.connectTimeoutMs ?? MEDIA_CONNECT_TIMEOUT_MS,
    );
    await peer.setRemoteDescription({
      type: 'answer',
      sdp: answer.transport.sdp,
    });
    this.remoteApplied = true;
  }

  private failUnreachable(): void {
    this.mediaUnreachable = true;
    this.failConnection(
      new Error(
        'GPT-Live media could not connect; UDP to OpenAI media servers may be blocked',
      ),
      GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE,
    );
  }

  private handleAudioPacket(sequence: number, payload: Buffer): void {
    const decoder = this.decoder;
    if (!decoder || this.readyState !== OPEN || payload.byteLength === 0)
      return;
    const last = this.lastReceivedSequence;
    // Late or duplicated packets would replay audio out of order.
    if (last !== undefined && ((sequence - last) & 0xffff) >= 0x8000) return;
    if (last === sequence) return;
    this.lastReceivedSequence = sequence;
    let pcm: Buffer;
    try {
      pcm = decoder.decode(payload);
    } catch (error) {
      this.options.logger.debug({ error }, 'GPT-Live Opus decode failed');
      return;
    }
    if (pcm.byteLength === 0) return;
    for (const listener of this.audioListeners) listener(pcm);
  }

  private async pumpVideo(): Promise<void> {
    this.encodingVideo = true;
    try {
      for (;;) {
        const frame = this.pendingVideo;
        this.pendingVideo = undefined;
        if (!frame || this.readyState !== OPEN || !this.videoTrack) return;
        const rtp = this.rtp;
        if (!rtp) return;
        this.videoEncoder ??= (
          this.options.encoderFactory ?? createFfmpegH264Encoder
        )();
        const unit = await this.videoEncoder.encode(frame.data);
        if (this.readyState !== OPEN) return;
        if (this.videoParameterSets !== unit.parameterSets) {
          this.videoParameterSets = unit.parameterSets;
          this.videoPacketizer = new rtp.H264Packetizer({
            inputFormat: 'length-prefixed',
            naluLengthSize: 4,
            parameterSets: [...unit.parameterSets],
            ...(this.videoPacketizer && {
              sequenceNumber: this.nextVideoSequence,
            }),
          });
        }
        const timestamp =
          Math.round((performance.now() - this.videoClockStart) * 90) >>> 0;
        const packets = this.videoPacketizer?.packetize(unit.data, timestamp);
        for (const packet of packets ?? []) {
          this.videoTrack.writeRtp(packet);
          this.nextVideoSequence = (packet.header.sequenceNumber + 1) & 0xffff;
        }
      }
    } catch (error) {
      // Calls keep their audio when video cannot be encoded.
      this.videoFailed = true;
      this.pendingVideo = undefined;
      this.options.logger.warn({ error }, 'GPT-Live video encoding failed');
    } finally {
      this.encodingVideo = false;
    }
  }

  private failConnection(error: Error, code: number): void {
    if (this.readyState === CLOSED || this.readyState === CLOSING) return;
    this.failure = error;
    this.emit('error', error);
    this.shutdown(code, error.message);
  }

  private shutdown(code: number, reason: string): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    // However it ends, an applied answer whose media never connected is
    // treated as blocked UDP so the call can continue audio-only.
    if (this.remoteApplied && !this.connected) this.mediaUnreachable = true;
    clearTimeout(this.connectTimer);
    clearInterval(this.silenceTimer);
    this.abort.abort();
    this.queued.length = 0;
    this.pendingVideo = undefined;
    this.videoEncoder?.close();
    this.encoder?.delete();
    this.decoder?.delete();
    this.encoder = undefined;
    this.decoder = undefined;
    const peer = this.peer;
    this.peer = undefined;
    if (peer) void peer.close().catch(() => undefined);
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    setImmediate(() =>
      this.emit('close', code, Buffer.from(reason.slice(0, 120))),
    );
  }
}

/** WebRTC carries audio as Opus on tracks, so the JSON audio format is dropped. */
function webRTCSession(session: unknown): unknown {
  if (typeof session !== 'object' || session === null) return session;
  const { audio, ...rest } = session as { audio?: unknown };
  if (typeof audio !== 'object' || audio === null) return session;
  const { format: _format, ...audioRest } = audio as { format?: unknown };
  return { ...rest, audio: audioRest };
}

async function waitForIceGathering(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ICE_GATHERING_TIMEOUT_MS);
    const subscription = peer.iceGatheringStateChange.subscribe((state) => {
      if (state === 'complete') done();
    });
    function done(): void {
      clearTimeout(timer);
      subscription.unSubscribe();
      resolve();
    }
  });
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = new Uint8Array(left.byteLength + right.byteLength);
  result.set(left);
  result.set(right, left.byteLength);
  return result;
}
