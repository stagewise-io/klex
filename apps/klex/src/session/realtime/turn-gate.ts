/**
 * Holds updates that ask the voice model to speak until nobody is talking.
 *
 * Provider turn-taking only covers caller audio. Injected content that
 * requests a response makes the model speak at once, over a caller who is
 * mid-sentence or after its own reply was cut short. Released items are
 * handed back in arrival order as one batch.
 */
export interface RealtimeTurnGateOptions {
  /** Silence from caller and model required before speaking unprompted. */
  readonly quietMs: number;
  /** Longest an item waits for a pause before it is released anyway. */
  readonly maxWaitMs: number;
}

export const DEFAULT_TURN_GATE_OPTIONS: RealtimeTurnGateOptions = {
  // Longer than a sentence pause and the provider's own reply latency, so the
  // model answers the caller before held facts take the turn.
  quietMs: 1_500,
  maxWaitMs: 15_000,
};

export interface RealtimeTurnGateRelease {
  /**
   * True when `maxWaitMs` ran out while the caller was still talking; the
   * items should then be delivered without requesting speech.
   */
  readonly callerSpeaking: boolean;
}

const MAX_HELD_ITEMS = 256;
// About -36 dBFS: speech at normal levels, above comfort noise and hiss.
const CALLER_SPEECH_RMS = 500;

export class RealtimeTurnGate<T> {
  private readonly held: { item: T; deadline: number }[] = [];
  private lastCallerAt = Number.NEGATIVE_INFINITY;
  private lastModelAt = Number.NEGATIVE_INFINITY;
  /** Busy for an open-ended time as of the last check. */
  private modelBusy = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private evaluating = false;
  private closed = false;

  /**
   * @param busyUntil When the model stops being busy: a past time when idle,
   * `Infinity` while busy for an unknown time. Callers report the end of an
   * open-ended busy period through `check()`.
   */
  constructor(
    private readonly options: RealtimeTurnGateOptions,
    private readonly busyUntil: () => number,
    private readonly release: (
      items: T[],
      release: RealtimeTurnGateRelease,
    ) => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get size(): number {
    return this.held.length;
  }

  /** Releases the item at once when the call is already quiet. */
  hold(item: T): void {
    if (this.closed) return;
    if (this.held.length >= MAX_HELD_ITEMS)
      throw new Error('Voice delivery capacity exceeded');
    this.held.push({ item, deadline: this.now() + this.options.maxWaitMs });
    this.check();
  }

  isHeld(item: T): boolean {
    return this.held.some((entry) => entry.item === item);
  }

  /** Records caller speech, which restarts the quiet window. */
  noteCaller(): void {
    this.lastCallerAt = this.now();
  }

  /** Records caller speech when the PCM16 frame is loud enough. */
  noteCallerAudio(pcm16: Uint8Array): void {
    if (isSpeech(pcm16)) this.noteCaller();
  }

  /** Re-evaluates after the model's busy state may have changed. */
  check(): void {
    if (this.closed || this.evaluating) return;
    this.evaluating = true;
    try {
      this.evaluate();
    } finally {
      this.evaluating = false;
    }
  }

  /** Stops the gate and returns the items it still held, unreleased. */
  close(): T[] {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.held.splice(0).map((entry) => entry.item);
  }

  private evaluate(): void {
    const now = this.now();
    const busyUntil = this.busyUntil();
    // A timed busy period ends at `busyUntil`; an open-ended one ends when
    // the first check sees it over.
    const openEnded = busyUntil === Number.POSITIVE_INFINITY;
    if (this.modelBusy && !openEnded) this.lastModelAt = now;
    this.modelBusy = openEnded;
    if (this.held.length === 0) return;
    const openAt =
      Math.max(this.lastCallerAt, this.lastModelAt, busyUntil) +
      this.options.quietMs;
    if (openAt <= now) {
      this.releaseItems(this.held.splice(0), false);
      return;
    }
    const expired = this.held.filter((entry) => entry.deadline <= now);
    if (expired.length > 0) {
      this.held.splice(0, expired.length);
      this.releaseItems(
        expired,
        now - this.lastCallerAt < this.options.quietMs,
      );
    }
    this.schedule(now, openAt);
  }

  private releaseItems(
    entries: { item: T; deadline: number }[],
    callerSpeaking: boolean,
  ): void {
    if (entries.length === 0) return;
    this.release(
      entries.map((entry) => entry.item),
      { callerSpeaking },
    );
  }

  private schedule(now: number, openAt: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const next = Math.min(openAt, this.held[0]?.deadline ?? openAt);
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.check();
      },
      Math.max(0, next - now),
    );
  }
}

function isSpeech(pcm16: Uint8Array): boolean {
  return pcm16Rms(pcm16) >= CALLER_SPEECH_RMS;
}

// About -50 dBFS, the playout buffer's silence threshold.
const AUDIBLE_OUTPUT_RMS = 100;

/** Whether a PCM16 output frame carries audible speech rather than silence. */
export function isAudibleOutput(pcm16: Uint8Array): boolean {
  return pcm16Rms(pcm16) >= AUDIBLE_OUTPUT_RMS;
}

function pcm16Rms(pcm16: Uint8Array): number {
  const samples = Math.floor(pcm16.byteLength / 2);
  if (samples === 0) return 0;
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, samples * 2);
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = view.getInt16(index * 2, true);
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}
