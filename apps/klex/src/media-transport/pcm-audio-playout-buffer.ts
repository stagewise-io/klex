import { BoundedAsyncQueue, QueueWriteCancelledError } from './async-queue';
import type { AudioFrame } from './media-transport';

const SAMPLE_RATE_HZ = 48_000;
const CHANNELS = 1;
const FRAME_DURATION_MS = 20;
const FRAME_BYTES =
  (SAMPLE_RATE_HZ *
    CHANNELS *
    Int16Array.BYTES_PER_ELEMENT *
    FRAME_DURATION_MS) /
  1_000;
const DEFAULT_TARGET_BUFFER_MS = 300;
const DEFAULT_MAX_BUFFER_MS = 1_000;
// About -50 dBFS: provider comfort noise and true silence, not speech.
const DEFAULT_SILENCE_RMS_THRESHOLD = 100;

export type PcmAudioPlayoutState = 'buffering' | 'playing' | 'underrun';

export type PcmAudioPlayoutEvent =
  | {
      readonly type: 'state';
      readonly state: PcmAudioPlayoutState;
      readonly bufferedFrames: number;
      readonly bufferedDurationMs: number;
      readonly underrunCount: number;
      readonly insertedSilenceCount: number;
      readonly trimmedSilenceCount: number;
    }
  | {
      readonly type: 'frame';
      readonly state: PcmAudioPlayoutState;
      readonly frame: AudioFrame;
      readonly silence: boolean;
      readonly bufferedFrames: number;
      readonly bufferedDurationMs: number;
      readonly underrunCount: number;
      readonly insertedSilenceCount: number;
      readonly trimmedSilenceCount: number;
      readonly deadlineLatenessMs: number;
    };

export interface PcmAudioPlayoutStats {
  readonly state: PcmAudioPlayoutState;
  readonly bufferedDurationMs: number;
  readonly underrunCount: number;
  readonly insertedSilenceCount: number;
  readonly trimmedSilenceCount: number;
}

export interface PcmAudioPlayoutBuffer {
  readonly audioOutput: AsyncIterable<AudioFrame>;
  stats(): PcmAudioPlayoutStats;
  write(frame: AudioFrame): Promise<void>;
  reset(): void;
  close(options?: {
    readonly drain?: boolean;
    readonly error?: unknown;
  }): Promise<void>;
}

export interface PcmAudioPlayoutBufferOptions {
  readonly targetBufferMs?: number;
  readonly maxBufferMs?: number;
  /**
   * For continuously clocked sources: while more than target plus this much
   * audio is queued, silent frames at the head are discarded instead of played,
   * so latency falls back to target plus headroom after a burst. Speech is never
   * discarded and drains at playout speed. Disabled when omitted.
   */
  readonly trimSilenceHeadroomMs?: number;
  /**
   * For continuously clocked sources: while less than this much audio is
   * queued and the head frame is silent, an extra silent frame is played
   * instead of consuming the queue. A sender clock running slower than playout
   * then refills the queue during pauses rather than underrunning mid-speech.
   * Counted as inserted silence, not as an underrun. Disabled when omitted.
   */
  readonly padSilenceBelowMs?: number;
  /**
   * For continuously clocked sources with bursty delivery: each underrun
   * during playback raises the silence pad and trim thresholds by `stepMs`,
   * up to `maxMs`. Rebuffering after the underrun still stops at the target;
   * padding then rebuilds the deeper queue from silence in the next pause, so
   * the extra margin costs no further gap. Each `decayAfterMs` without an
   * underrun lowers the margin one step, and silence trimming returns latency
   * to normal.
   */
  readonly underrunBackoff?: {
    readonly stepMs: number;
    readonly maxMs: number;
    readonly decayAfterMs: number;
  };
  /**
   * For sinks that queue audio and play it on their own clock, such as
   * LiveKit's native audio source: hand frames to the sink this far ahead of
   * the playout clock, and after a late tick catch up on owed frames instead
   * of skipping them. The sink keeps playing from that lead while the event
   * loop stalls, so stalls shorter than the lead stay inaudible. Adds the lead
   * to output latency and must stay below the sink's queue capacity. Without
   * it, a late tick re-anchors the clock and a stall longer than the sink's
   * own queue plays as a gap.
   */
  readonly leadMs?: number;
  readonly silenceRmsThreshold?: number;
  readonly onEvent?: (event: PcmAudioPlayoutEvent) => void;
  readonly now?: () => number;
}

class PcmAudioPlayoutBufferModule implements PcmAudioPlayoutBuffer {
  private readonly outputQueue = new BoundedAsyncQueue<AudioFrame>(1);
  private readonly frames: Uint8Array[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly timerWaiters = new Set<() => void>();
  private readonly targetFrames: number;
  private readonly maxFrames: number;
  private readonly trimAboveFrames: number | undefined;
  private readonly padBelowFrames: number | undefined;
  private readonly leadMs: number;
  private readonly backoff:
    | {
        readonly stepFrames: number;
        readonly maxFrames: number;
        readonly decayAfterMs: number;
      }
    | undefined;
  private backoffFrames = 0;
  private backoffChangedAtMs = 0;
  private readonly silenceRmsThreshold: number;
  private readonly now: () => number;
  private readonly task: Promise<void>;
  private state: PcmAudioPlayoutState = 'buffering';
  private sequence = 0;
  private timestampUs = 0;
  private underrunCount = 0;
  private insertedSilenceCount = 0;
  private trimmedSilenceCount = 0;
  private revision = 0;
  private started = false;
  private closing: 'drain' | 'discard' | undefined;
  private failure: unknown;

  readonly audioOutput = this.outputQueue;

  constructor(private readonly options: PcmAudioPlayoutBufferOptions) {
    const targetBufferMs = options.targetBufferMs ?? DEFAULT_TARGET_BUFFER_MS;
    const maxBufferMs = options.maxBufferMs ?? DEFAULT_MAX_BUFFER_MS;
    validateDuration('Target buffer', targetBufferMs);
    validateDuration('Maximum buffer', maxBufferMs);
    if (targetBufferMs > maxBufferMs)
      throw new Error('Target buffer cannot exceed maximum buffer');
    this.targetFrames = targetBufferMs / FRAME_DURATION_MS;
    this.maxFrames = maxBufferMs / FRAME_DURATION_MS;
    if (options.trimSilenceHeadroomMs !== undefined) {
      validateDuration('Silence trim headroom', options.trimSilenceHeadroomMs);
      this.trimAboveFrames =
        this.targetFrames + options.trimSilenceHeadroomMs / FRAME_DURATION_MS;
    }
    if (options.padSilenceBelowMs !== undefined) {
      validateDuration('Silence pad threshold', options.padSilenceBelowMs);
      if (options.padSilenceBelowMs > targetBufferMs)
        throw new Error('Silence pad threshold cannot exceed target buffer');
      this.padBelowFrames = options.padSilenceBelowMs / FRAME_DURATION_MS;
    }
    if (options.leadMs !== undefined && options.leadMs !== 0)
      validateDuration('Sink lead', options.leadMs);
    this.leadMs = options.leadMs ?? 0;
    if (options.underrunBackoff !== undefined) {
      const { stepMs, maxMs, decayAfterMs } = options.underrunBackoff;
      validateDuration('Underrun backoff step', stepMs);
      validateDuration('Underrun backoff maximum', maxMs);
      if (targetBufferMs + maxMs > maxBufferMs)
        throw new Error('Underrun backoff cannot exceed maximum buffer');
      if (!(decayAfterMs > 0))
        throw new Error('Underrun backoff decay must be positive');
      this.backoff = {
        stepFrames: stepMs / FRAME_DURATION_MS,
        maxFrames: maxMs / FRAME_DURATION_MS,
        decayAfterMs,
      };
    }
    this.silenceRmsThreshold =
      options.silenceRmsThreshold ?? DEFAULT_SILENCE_RMS_THRESHOLD;
    this.now = options.now ?? (() => performance.now());
    this.task = this.run();
    void this.task.catch(() => undefined);
    this.emitState();
  }

  stats(): PcmAudioPlayoutStats {
    return {
      state: this.state,
      bufferedDurationMs: this.frames.length * FRAME_DURATION_MS,
      underrunCount: this.underrunCount,
      insertedSilenceCount: this.insertedSilenceCount,
      trimmedSilenceCount: this.trimmedSilenceCount,
    };
  }

  async write(frame: AudioFrame): Promise<void> {
    validateFrame(frame);
    if (this.closing !== undefined) throw this.closedError();
    const revision = this.revision;
    while (this.frames.length >= this.maxFrames) {
      await this.wait();
      if (this.closing !== undefined) throw this.closedError();
      if (revision !== this.revision) return;
    }
    if (revision !== this.revision) return;
    this.frames.push(frame.data.slice());
    this.wake();
  }

  reset(): void {
    if (this.closing !== undefined) return;
    this.revision += 1;
    this.frames.length = 0;
    this.outputQueue.clear({ discardPendingWriters: true });
    this.setState(this.started ? 'underrun' : 'buffering');
    this.wake();
  }

  async close(
    options: { readonly drain?: boolean; readonly error?: unknown } = {},
  ): Promise<void> {
    if (this.closing === undefined) {
      this.failure = options.error;
      this.closing =
        options.drain === true && options.error === undefined
          ? 'drain'
          : 'discard';
    } else if (
      this.closing === 'drain' &&
      (options.drain !== true || options.error !== undefined)
    ) {
      this.failure = options.error;
      this.closing = 'discard';
    }
    if (this.closing === 'discard') {
      this.frames.length = 0;
      this.outputQueue.clear({ discardPendingWriters: true });
      this.outputQueue.close(this.failure);
    }
    this.wake(true);
    await this.task;
  }

  private async run(): Promise<void> {
    try {
      let deadlineMs = this.now();
      while (true) {
        if (this.shouldDiscard()) break;
        if (!this.started) {
          if (
            this.frames.length < this.targetFrames &&
            !(this.closing === 'drain' && this.frames.length > 0)
          ) {
            if (this.closing === 'drain' && this.frames.length === 0) break;
            await this.wait();
            continue;
          }
          this.started = true;
          this.setState('playing');
          deadlineMs = this.now() - this.leadMs;
        }

        if (this.closing === 'drain' && this.frames.length === 0) break;
        await this.waitUntil(deadlineMs);
        if (this.shouldDiscard()) break;
        if (this.closing === 'drain' && this.frames.length === 0) break;
        this.decayBackoff();
        if (this.trimSilence()) this.wake();

        const hasBufferedTarget = this.frames.length >= this.targetFrames;
        const draining = this.closing === 'drain';
        let silence = false;
        let data: Uint8Array;
        if (this.state === 'underrun' && !hasBufferedTarget && !draining) {
          silence = true;
          data = new Uint8Array(FRAME_BYTES);
        } else if (!draining && this.shouldPadSilence()) {
          silence = true;
          data = new Uint8Array(FRAME_BYTES);
        } else if (this.frames.length > 0) {
          data = this.frames.shift() as Uint8Array;
          this.wake();
          this.setState('playing');
        } else {
          this.underrunCount += 1;
          this.raiseBackoff();
          this.setState('underrun');
          silence = true;
          data = new Uint8Array(FRAME_BYTES);
        }

        const emittedAtMs = this.now();
        const frame: AudioFrame = {
          encoding: 'pcm-s16le',
          sampleRateHz: SAMPLE_RATE_HZ,
          channels: CHANNELS,
          sequence: this.sequence++,
          timestampUs: this.timestampUs,
          data,
        };
        this.timestampUs += FRAME_DURATION_MS * 1_000;
        if (silence) this.insertedSilenceCount += 1;
        try {
          await this.outputQueue.push(frame);
        } catch (error) {
          if (error instanceof QueueWriteCancelledError) {
            if (this.shouldDiscard()) break;
            continue;
          }
          throw error;
        }
        this.options.onEvent?.({
          type: 'frame',
          state: this.state,
          frame,
          silence,
          bufferedFrames: this.frames.length,
          bufferedDurationMs: this.frames.length * FRAME_DURATION_MS,
          underrunCount: this.underrunCount,
          insertedSilenceCount: this.insertedSilenceCount,
          trimmedSilenceCount: this.trimmedSilenceCount,
          deadlineLatenessMs: Math.max(
            0,
            emittedAtMs - deadlineMs - this.leadMs,
          ),
        });
        // Up to the lead, owed frames go out back to back; the sink still
        // holds that much. Past it, the sink has run dry and the lost time is
        // gone, so the clock re-anchors one lead ahead of now.
        deadlineMs =
          emittedAtMs - deadlineMs >= this.leadMs + FRAME_DURATION_MS
            ? emittedAtMs - this.leadMs + FRAME_DURATION_MS
            : deadlineMs + FRAME_DURATION_MS;
      }
      if (this.failure !== undefined || this.closing === 'discard')
        this.outputQueue.clear({ discardPendingWriters: true });
      this.outputQueue.close(this.failure);
    } catch (error) {
      this.outputQueue.clear({ discardPendingWriters: true });
      this.outputQueue.close(error);
      throw error;
    } finally {
      this.wake(true);
    }
  }

  private trimSilence(): boolean {
    if (this.trimAboveFrames === undefined) return false;
    const trimAbove = this.trimAboveFrames + this.backoffFrames;
    let trimmed = false;
    while (this.frames.length > trimAbove) {
      const next = this.frames[0];
      if (next === undefined || !isSilentPcm16(next, this.silenceRmsThreshold))
        break;
      this.frames.shift();
      this.trimmedSilenceCount += 1;
      trimmed = true;
    }
    return trimmed;
  }

  private shouldPadSilence(): boolean {
    const padBelow = this.padBelowFrames;
    const next = this.frames[0];
    return (
      padBelow !== undefined &&
      next !== undefined &&
      this.frames.length < padBelow + this.backoffFrames &&
      isSilentPcm16(next, this.silenceRmsThreshold)
    );
  }

  private raiseBackoff(): void {
    const backoff = this.backoff;
    if (backoff === undefined) return;
    this.backoffFrames = Math.min(
      backoff.maxFrames,
      this.backoffFrames + backoff.stepFrames,
    );
    this.backoffChangedAtMs = this.now();
  }

  private decayBackoff(): void {
    const backoff = this.backoff;
    if (backoff === undefined || this.backoffFrames === 0) return;
    const nowMs = this.now();
    if (nowMs - this.backoffChangedAtMs < backoff.decayAfterMs) return;
    this.backoffFrames = Math.max(0, this.backoffFrames - backoff.stepFrames);
    this.backoffChangedAtMs = nowMs;
  }

  private shouldDiscard(): boolean {
    return this.closing === 'discard';
  }

  private setState(state: PcmAudioPlayoutState): void {
    if (this.state === state) return;
    this.state = state;
    this.emitState();
  }

  private emitState(): void {
    this.options.onEvent?.({
      type: 'state',
      state: this.state,
      bufferedFrames: this.frames.length,
      bufferedDurationMs: this.frames.length * FRAME_DURATION_MS,
      underrunCount: this.underrunCount,
      insertedSilenceCount: this.insertedSilenceCount,
      trimmedSilenceCount: this.trimmedSilenceCount,
    });
  }

  private wait(): Promise<void> {
    return new Promise((resolve) => this.waiters.add(resolve));
  }

  private waitUntil(deadlineMs: number): Promise<void> {
    const durationMs = Math.max(0, deadlineMs - this.now());
    if (durationMs === 0) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timer);
        this.timerWaiters.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, durationMs);
      this.timerWaiters.add(finish);
    });
  }

  private wake(interruptTimers = false): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
    if (!interruptTimers) return;
    for (const resolve of this.timerWaiters) resolve();
    this.timerWaiters.clear();
  }

  private closedError(): unknown {
    return this.failure ?? new Error('PCM audio playout buffer is closed');
  }
}

export function createPcmAudioPlayoutBuffer(
  options: PcmAudioPlayoutBufferOptions = {},
): PcmAudioPlayoutBuffer {
  return new PcmAudioPlayoutBufferModule(options);
}

function validateDuration(name: string, durationMs: number): void {
  if (
    !Number.isInteger(durationMs) ||
    durationMs < FRAME_DURATION_MS ||
    durationMs % FRAME_DURATION_MS !== 0
  )
    throw new Error(`${name} must be a positive multiple of 20 ms`);
}

/** True when little-endian PCM16 `data` has an RMS below `rmsThreshold`. */
export function isSilentPcm16(data: Uint8Array, rmsThreshold: number): boolean {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const samples = data.byteLength / 2;
  const limit = rmsThreshold * rmsThreshold * samples;
  let energy = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = view.getInt16(index * 2, true);
    energy += sample * sample;
    if (energy > limit) return false;
  }
  return true;
}

function validateFrame(frame: AudioFrame): void {
  if (frame.encoding !== 'pcm-s16le')
    throw new Error('PCM audio playout requires pcm-s16le audio');
  if (frame.sampleRateHz !== SAMPLE_RATE_HZ)
    throw new Error('PCM audio playout requires 48000 Hz audio');
  if (frame.channels !== CHANNELS)
    throw new Error('PCM audio playout requires mono audio');
  if (frame.data.byteLength !== FRAME_BYTES)
    throw new Error('PCM audio playout requires exact 20 ms frames');
}
