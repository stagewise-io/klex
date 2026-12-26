import { BoundedAsyncQueue } from './async-queue';
import type {
  AudioFrame,
  AudioSource,
  RealtimeEndpoint,
  RealtimeEndpointClosure,
  RealtimeSourceConsumer,
} from './media-transport';

const SAMPLE_RATE_HZ = 48_000;
const CHANNELS = 1;
const FRAME_DURATION_MS = 20;
const FRAME_SAMPLES = (SAMPLE_RATE_HZ * FRAME_DURATION_MS) / 1_000;
const FRAME_DURATION_US = FRAME_DURATION_MS * 1_000;
// Event-loop stalls of several seconds happen on overloaded hosts. The caller
// keeps talking through them, and the transport delivers that speech in one
// burst afterwards, so the buffer must hold it until it can be sent.
const DEFAULT_SOURCE_BUFFER_MS = 2_000;
// Past `sourceBufferMs` only silence is trimmed. Speech is kept until this
// memory bound, the only point where it is dropped.
const DEFAULT_MAX_SOURCE_BUFFER_MS = 10_000;
const DEFAULT_OUTPUT_CAPACITY = 1;
// A late tick emits the frames it missed, up to this many, so short
// event-loop stalls do not turn into permanent input delay. Beyond the cap
// the clock restarts instead of bursting.
const MAX_CATCH_UP_FRAMES = 5;
// The clock also restarts whenever a live source briefly runs dry or a stall
// leaves a burst queued. Backlog above this is sent as fast as the consumer
// accepts it.
const CATCH_UP_BACKLOG_SAMPLES = 3 * FRAME_SAMPLES;
// Frames one tick may send, so a long backlog drains in slices that let other
// event-loop work run between them.
const MAX_DRAIN_FRAMES_PER_TICK = 25;
// About -50 dBFS: a muted or idle microphone, not speech.
const SILENCE_RMS_THRESHOLD = 100;
// A frame is trimmed only with this many silent frames on each side, so
// trimming shortens pauses but never touches word edges or the brief
// closures inside words.
const PAUSE_GUARD_FRAMES = 2;
// Trimming goes this far below the bound. When too little silence was found,
// the next scan waits until this much more audio arrived.
const TRIM_HYSTERESIS_SAMPLES = 10 * FRAME_SAMPLES;
// A stall delays the sources as well as the clock, so a late tick can run
// before the audio it is owed arrives. That audio resumes the missed slot
// instead of restarting the clock behind it, unless the slot is older than
// the catch-up cap.
const MAX_OWED_SLOT_AGE_MS = MAX_CATCH_UP_FRAMES * FRAME_DURATION_MS;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface SourceState {
  readonly id: string;
  readonly chunks: Int16Array[];
  readonly spaceWaiters: Array<Deferred<void>>;
  readonly closed: Promise<RealtimeEndpointClosure>;
  iterator: AsyncIterator<AudioFrame>;
  chunkOffset: number;
  bufferedSamples: number;
  /** Audio still to arrive before the next silence scan while over the bound. */
  trimRescanAfter: number;
  ended: boolean;
}

export interface PcmAudioMixer extends RealtimeEndpoint {
  readonly audioInputs: RealtimeSourceConsumer<
    AudioFrame,
    AudioSource['metadata']
  >;
  readonly audioOutput: AsyncIterable<AudioFrame>;
  stats(): PcmAudioMixerStats;
}

export interface PcmAudioMixerStats {
  /** Largest per-source backlog waiting to be mixed. */
  readonly backlogMs: number;
  /** Silent source audio trimmed because a source buffer overflowed. */
  readonly trimmedSilenceMs: number;
  /** Source audio of any content dropped at the source memory bound. */
  readonly droppedMs: number;
}

export interface PcmAudioMixerOptions {
  readonly sourceBufferMs?: number;
  /** Bound for `trim-silence` past which the oldest audio is dropped. */
  readonly maxSourceBufferMs?: number;
  /**
   * `trim-silence` never stalls a live source: past `sourceBufferMs` it trims
   * pauses, and only past `maxSourceBufferMs` drops the oldest audio.
   * `backpressure` stalls the source instead and never discards audio.
   */
  readonly sourceOverflow?: 'trim-silence' | 'backpressure';
  readonly outputCapacity?: number;
}

class PcmAudioMixerModule implements PcmAudioMixer {
  private readonly outputQueue: BoundedAsyncQueue<AudioFrame>;
  private readonly closure = deferred<RealtimeEndpointClosure>();
  private readonly sources = new Set<SourceState>();
  private readonly activeSources = new Map<string, SourceState>();
  private readonly sourceTasks = new Set<Promise<void>>();
  private readonly sourceBufferSamples: number;
  private readonly maxSourceBufferSamples: number;
  private readonly sourceOverflow: 'trim-silence' | 'backpressure';
  private trimmedSamples = 0;
  private droppedSamples = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextPlayoutAtMs: number | undefined;
  private owedPlayoutAtMs: number | undefined;
  private playoutInProgress = false;
  private sequence = 0;
  private timestampUs = 0;
  private settled = false;

  readonly audioInputs = {
    attach: (source: AudioSource) => this.attachSource(source),
  };
  readonly audioOutput: AsyncIterable<AudioFrame>;
  readonly closed = this.closure.promise;

  constructor(options: PcmAudioMixerOptions) {
    const sourceBufferMs = options.sourceBufferMs ?? DEFAULT_SOURCE_BUFFER_MS;
    const outputCapacity = options.outputCapacity ?? DEFAULT_OUTPUT_CAPACITY;
    if (!Number.isInteger(sourceBufferMs) || sourceBufferMs < FRAME_DURATION_MS)
      throw new Error('Mixer source buffer must be at least one 20 ms frame');
    if (!Number.isInteger(outputCapacity) || outputCapacity < 1)
      throw new Error('Mixer output capacity must be a positive integer');
    this.sourceBufferSamples = (SAMPLE_RATE_HZ * sourceBufferMs) / 1_000;
    if (!Number.isInteger(this.sourceBufferSamples))
      throw new Error('Mixer source buffer must contain complete samples');
    const maxSourceBufferMs = Math.max(
      sourceBufferMs,
      options.maxSourceBufferMs ?? DEFAULT_MAX_SOURCE_BUFFER_MS,
    );
    this.maxSourceBufferSamples = (SAMPLE_RATE_HZ * maxSourceBufferMs) / 1_000;
    if (!Number.isInteger(this.maxSourceBufferSamples))
      throw new Error(
        'Mixer source memory bound must contain complete samples',
      );
    this.sourceOverflow = options.sourceOverflow ?? 'trim-silence';
    this.outputQueue = new BoundedAsyncQueue(outputCapacity);
    this.audioOutput = this.outputQueue;
  }

  stats(): PcmAudioMixerStats {
    return {
      backlogMs: samplesToMs(this.maxBufferedSamples()),
      trimmedSilenceMs: samplesToMs(this.trimmedSamples),
      droppedMs: samplesToMs(this.droppedSamples),
    };
  }

  private async attachSource(source: AudioSource): Promise<void> {
    if (this.settled) throw new Error('PCM audio mixer is closed');
    const active = this.activeSources.get(source.id);
    if (active) {
      const ended = await Promise.race([
        active.closed.then(() => true),
        new Promise<boolean>((resolve) => {
          queueMicrotask(() => resolve(false));
        }),
      ]);
      const current = this.activeSources.get(source.id);
      if (!ended || (current && current !== active))
        throw new Error(`Audio source already attached: ${source.id}`);
      if (current === active) this.activeSources.delete(source.id);
    }
    const state: SourceState = {
      id: source.id,
      chunks: [],
      spaceWaiters: [],
      closed: source.closed,
      iterator: source.readable[Symbol.asyncIterator](),
      chunkOffset: 0,
      bufferedSamples: 0,
      trimRescanAfter: 0,
      ended: false,
    };
    this.sources.add(state);
    this.activeSources.set(source.id, state);
    const task = this.consumeSource(state);
    this.sourceTasks.add(task);
    void task
      .catch((error: unknown) => this.fail(error))
      .finally(() => this.sourceTasks.delete(task));
  }

  private async consumeSource(state: SourceState): Promise<void> {
    try {
      while (!this.settled) {
        const result = await state.iterator.next();
        if (result.done || this.settled) break;
        validateFrame(result.value);
        await this.enqueue(state, decodePcm16(result.value.data));
      }
    } finally {
      state.ended = true;
      if (this.activeSources.get(state.id) === state)
        this.activeSources.delete(state.id);
      this.removeDrainedSources();
      this.ensureScheduled();
    }
  }

  private async enqueue(
    state: SourceState,
    samples: Int16Array,
  ): Promise<void> {
    if (this.sourceOverflow === 'trim-silence') {
      if (this.settled) throw new Error('PCM audio mixer is closed');
      state.chunks.push(samples);
      state.bufferedSamples += samples.length;
      state.trimRescanAfter = Math.max(
        0,
        state.trimRescanAfter - samples.length,
      );
      if (
        state.bufferedSamples > this.sourceBufferSamples &&
        state.trimRescanAfter === 0 &&
        this.sources.size === 1
      )
        this.trimSilence(state);
      const excess = state.bufferedSamples - this.maxSourceBufferSamples;
      if (excess > 0) this.dropOldest(state, excess);
      this.ensureScheduled();
      return;
    }
    let offset = 0;
    while (offset < samples.length) {
      if (this.settled) throw new Error('PCM audio mixer is closed');
      const available = this.sourceBufferSamples - state.bufferedSamples;
      if (available === 0) {
        const waiter = deferred<void>();
        state.spaceWaiters.push(waiter);
        await waiter.promise;
        continue;
      }
      const count = Math.min(available, samples.length - offset);
      state.chunks.push(samples.slice(offset, offset + count));
      state.bufferedSamples += count;
      offset += count;
      this.ensureScheduled();
    }
  }

  private ensureScheduled(): void {
    if (this.settled || this.timer || this.playoutInProgress) return;
    if (!this.hasReadySource()) {
      this.nextPlayoutAtMs = undefined;
      return;
    }
    const now = performance.now();
    const scheduledAt = this.nextPlayoutAtMs ?? this.restartAt(now);
    this.nextPlayoutAtMs = scheduledAt;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.playoutInProgress = true;
        const startedAt = performance.now();
        // An early drain tick owes no slot; it only sends backlog.
        const frames = Math.max(
          0,
          Math.min(
            MAX_CATCH_UP_FRAMES,
            1 + Math.floor((startedAt - scheduledAt) / FRAME_DURATION_MS),
          ),
        );
        const nextOnGrid = scheduledAt + frames * FRAME_DURATION_MS;
        this.nextPlayoutAtMs =
          startedAt - nextOnGrid >= FRAME_DURATION_MS
            ? startedAt + FRAME_DURATION_MS
            : nextOnGrid;
        void this.playout(frames, scheduledAt)
          .catch((error: unknown) => this.fail(error))
          .finally(() => {
            this.playoutInProgress = false;
            this.ensureScheduled();
          });
      },
      this.maxBufferedSamples() > CATCH_UP_BACKLOG_SAMPLES
        ? 0
        : Math.max(0, scheduledAt - now),
    );
  }

  private restartAt(now: number): number {
    const owedAt = this.owedPlayoutAtMs;
    this.owedPlayoutAtMs = undefined;
    return owedAt !== undefined && now - owedAt < MAX_OWED_SLOT_AGE_MS
      ? owedAt
      : now + FRAME_DURATION_MS;
  }

  private async playout(frames: number, scheduledAt: number): Promise<void> {
    for (let index = 0; index < MAX_DRAIN_FRAMES_PER_TICK; index += 1) {
      if (this.settled) return;
      if (!this.hasReadySource()) {
        if (index < frames)
          this.owedPlayoutAtMs = scheduledAt + index * FRAME_DURATION_MS;
        return;
      }
      if (
        index >= frames &&
        this.maxBufferedSamples() <= CATCH_UP_BACKLOG_SAMPLES
      )
        return;
      await this.playoutFrame();
    }
  }

  private maxBufferedSamples(): number {
    let buffered = 0;
    for (const state of this.sources)
      buffered = Math.max(buffered, state.bufferedSamples);
    return buffered;
  }

  private async playoutFrame(): Promise<void> {
    const mixed = new Int32Array(FRAME_SAMPLES);
    let contributed = false;
    for (const state of this.sources) {
      if (!this.sourceIsReady(state)) continue;
      const count = Math.min(FRAME_SAMPLES, state.bufferedSamples);
      for (let index = 0; index < count; index += 1)
        mixed[index] = (mixed[index] ?? 0) + this.shiftSample(state);
      contributed = contributed || count > 0;
      if (state.bufferedSamples <= this.sourceBufferSamples)
        state.trimRescanAfter = 0;
      this.releaseSpace(state);
    }
    this.removeDrainedSources();
    if (!this.hasReadySource()) this.nextPlayoutAtMs = undefined;
    if (contributed) {
      const samples = new Int16Array(FRAME_SAMPLES);
      for (let index = 0; index < samples.length; index += 1)
        samples[index] = clampPcm16(mixed[index] ?? 0);
      await this.outputQueue.push({
        encoding: 'pcm-s16le',
        sampleRateHz: SAMPLE_RATE_HZ,
        channels: CHANNELS,
        sequence: this.sequence++,
        timestampUs: this.timestampUs,
        data: encodePcm16(samples),
      });
      this.timestampUs += FRAME_DURATION_US;
    }
  }

  private sourceIsReady(state: SourceState): boolean {
    return (
      state.bufferedSamples >= FRAME_SAMPLES ||
      (state.ended && state.bufferedSamples > 0)
    );
  }

  private hasReadySource(): boolean {
    for (const source of this.sources)
      if (this.sourceIsReady(source)) return true;
    return false;
  }

  private shiftSample(state: SourceState): number {
    const chunk = state.chunks[0];
    if (!chunk) throw new Error(`Audio source buffer underflow: ${state.id}`);
    const sample = chunk[state.chunkOffset];
    if (sample === undefined)
      throw new Error(`Audio source buffer underflow: ${state.id}`);
    state.chunkOffset += 1;
    state.bufferedSamples -= 1;
    if (state.chunkOffset === chunk.length) {
      state.chunks.shift();
      state.chunkOffset = 0;
    }
    return sample;
  }

  /**
   * Removes the oldest silent frames inside pauses until the buffer is back
   * below its bound. Speech stays, even when that leaves it over the bound.
   * Only a sole attached source is trimmed: sources are mixed by buffer
   * position, and another source's audio may still be in flight.
   */
  private trimSilence(state: SourceState): void {
    const samples = this.takeBuffered(state);
    const frameCount = Math.floor(samples.length / FRAME_SAMPLES);
    const silent = new Array<boolean>(frameCount);
    for (let frame = 0; frame < frameCount; frame += 1)
      silent[frame] = isSilent(samples, frame * FRAME_SAMPLES);
    const target = Math.max(
      0,
      this.sourceBufferSamples - TRIM_HYSTERESIS_SAMPLES,
    );
    const keep = new Array<boolean>(frameCount);
    let trimmedFrames = 0;
    for (let frame = 0; frame < frameCount; frame += 1) {
      keep[frame] = !(
        samples.length - trimmedFrames * FRAME_SAMPLES > target &&
        isInsidePause(silent, frame)
      );
      if (!keep[frame]) trimmedFrames += 1;
    }
    const trimmed = trimmedFrames * FRAME_SAMPLES;
    const kept = new Int16Array(samples.length - trimmed);
    let written = 0;
    for (let frame = 0; frame < frameCount; frame += 1) {
      if (!keep[frame]) continue;
      const start = frame * FRAME_SAMPLES;
      kept.set(samples.subarray(start, start + FRAME_SAMPLES), written);
      written += FRAME_SAMPLES;
    }
    kept.set(samples.subarray(frameCount * FRAME_SAMPLES), written);
    state.chunks.length = 0;
    if (kept.length > 0) state.chunks.push(kept);
    state.chunkOffset = 0;
    state.bufferedSamples = samples.length - trimmed;
    this.trimmedSamples += trimmed;
    state.trimRescanAfter =
      state.bufferedSamples > this.sourceBufferSamples
        ? TRIM_HYSTERESIS_SAMPLES
        : 0;
  }

  private takeBuffered(state: SourceState): Int16Array {
    const samples = new Int16Array(state.bufferedSamples);
    let offset = 0;
    for (const [index, chunk] of state.chunks.entries()) {
      const part = index === 0 ? chunk.subarray(state.chunkOffset) : chunk;
      samples.set(part, offset);
      offset += part.length;
    }
    return samples;
  }

  private dropOldest(state: SourceState, count: number): void {
    let remaining = count;
    while (remaining > 0) {
      const chunk = state.chunks[0];
      if (!chunk) break;
      const available = chunk.length - state.chunkOffset;
      if (available <= remaining) {
        state.chunks.shift();
        state.chunkOffset = 0;
        remaining -= available;
      } else {
        state.chunkOffset += remaining;
        remaining = 0;
      }
    }
    const dropped = count - remaining;
    state.bufferedSamples -= dropped;
    this.droppedSamples += dropped;
  }

  private releaseSpace(state: SourceState): void {
    for (const waiter of state.spaceWaiters.splice(0)) waiter.resolve();
  }

  private removeDrainedSources(): void {
    for (const state of this.sources) {
      if (!state.ended || state.bufferedSamples > 0) continue;
      this.sources.delete(state);
      this.releaseSpace(state);
    }
  }

  async close(): Promise<void> {
    const sourceTasks = [...this.sourceTasks];
    this.settle({ type: 'closed', reason: 'local-close' });
    await Promise.allSettled(sourceTasks);
  }

  private fail(error: unknown): void {
    this.settle({ type: 'failed', error }, error);
  }

  private settle(closure: RealtimeEndpointClosure, error?: unknown): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const state of this.sources.values()) {
      for (const waiter of state.spaceWaiters.splice(0))
        waiter.reject(error ?? new Error('PCM audio mixer is closed'));
      void state.iterator.return?.().catch(() => undefined);
    }
    this.sources.clear();
    this.activeSources.clear();
    this.outputQueue.close(error);
    this.closure.resolve(closure);
  }
}

export function createPcmAudioMixer(
  options: PcmAudioMixerOptions = {},
): PcmAudioMixer {
  return new PcmAudioMixerModule(options);
}

function validateFrame(frame: AudioFrame): void {
  if (
    frame.encoding !== 'pcm-s16le' ||
    frame.sampleRateHz !== SAMPLE_RATE_HZ ||
    frame.channels !== CHANNELS
  )
    throw new Error('PCM audio mixer requires 48 kHz mono PCM16');
  if (frame.data.byteLength === 0 || frame.data.byteLength % 2 !== 0)
    throw new Error('PCM audio mixer requires complete PCM16 samples');
}

function decodePcm16(data: Uint8Array): Int16Array {
  const samples = new Int16Array(data.byteLength / 2);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let index = 0; index < samples.length; index += 1)
    samples[index] = view.getInt16(index * 2, true);
  return samples;
}

function encodePcm16(samples: Int16Array): Uint8Array {
  const data = new Uint8Array(samples.length * 2);
  const view = new DataView(data.buffer);
  for (let index = 0; index < samples.length; index += 1)
    view.setInt16(index * 2, samples[index] ?? 0, true);
  return data;
}

function isSilent(samples: Int16Array, start: number): boolean {
  let energy = 0;
  for (let index = start; index < start + FRAME_SAMPLES; index += 1) {
    const sample = samples[index] ?? 0;
    energy += sample * sample;
  }
  return Math.sqrt(energy / FRAME_SAMPLES) < SILENCE_RMS_THRESHOLD;
}

/** Frames outside the buffer are unknown, so they count as speech. */
function isInsidePause(silent: readonly boolean[], frame: number): boolean {
  for (
    let neighbour = frame - PAUSE_GUARD_FRAMES;
    neighbour <= frame + PAUSE_GUARD_FRAMES;
    neighbour += 1
  )
    if (silent[neighbour] !== true) return false;
  return true;
}

function samplesToMs(samples: number): number {
  return (samples * 1_000) / SAMPLE_RATE_HZ;
}

function clampPcm16(value: number): number {
  return Math.max(-32_768, Math.min(32_767, value));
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
