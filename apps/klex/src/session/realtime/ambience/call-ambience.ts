import type { AudioFrame } from '@/media-transport';
import { mcpCallKey, type ToolActivityEvent } from '@/session/interaction';

import { type AmbienceCue, AmbientMixer } from './ambient-mixer';
import { AMBIENCE_SAMPLE_RATE_HZ, type AmbienceSounds } from './sounds';

const FRAME_MS = 20;
/**
 * Bursty providers stop writing between utterances. Ambience-only frames
 * start once LiveKit's 200 ms outgoing queue has drained, so they never delay
 * queued speech or push the next utterance back.
 */
const IDLE_AFTER_VOICE_MS = 250;
/** Ambience-only audio kept ahead of the wall clock. */
const IDLE_LEAD_MS = 40;
/**
 * Agent work is short MCP calls, often 100-200 ms, separated by a few seconds
 * of model generation. Typing holds across those gaps so a task sounds like
 * one stretch of work instead of going silent between steps.
 */
const TYPING_HOLD_MS = 4_000;

const PEN_WRITING_TOOLS = new Set(['createTodo', 'changeTodoReminder']);
const PEN_STRIKE_TOOLS = new Set(['clearTodo']);

export function isCallAmbienceEnabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = environment.KLEX_VOICE_AMBIENCE?.trim().toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'off';
}

export interface CallAmbienceOptions {
  /** Downstream transport writer. Calls are serialized. */
  write(frame: AudioFrame): Promise<void>;
  sounds: AmbienceSounds;
  /**
   * Voice already written past this wrapper. Frames queue behind it, and
   * ambience-only frames wait until it has drained.
   */
  after?: Promise<unknown>;
  random?: () => number;
  now?: () => number;
}

/**
 * Mixes a room-tone bed and activity sounds into one call's outgoing voice.
 * Wraps the transport writer: voice frames are mixed in place, and while the
 * provider is silent a 20 ms clock emits ambience-only frames.
 */
export class CallAmbience {
  private readonly mixer: AmbientMixer;
  private readonly now: () => number;
  private tail: Promise<void> = Promise.resolve();
  private voiceWriting = false;
  /** Voice written before this wrapper attached has not drained yet. */
  private priorVoicePending = false;
  private lastVoiceAt = Number.NEGATIVE_INFINITY;
  private idleAudioUntil = 0;
  private idleFramesPending = 0;
  private idleSequence = 0;
  private clock: NodeJS.Timeout | undefined;
  /** Running MCP calls by `mcpCallKey`, so ends without a start are ignored. */
  private readonly runningMcpCalls = new Map<string, number>();
  private typingRelease: NodeJS.Timeout | undefined;
  private peerAgents = 0;
  private closed = false;

  constructor(private readonly options: CallAmbienceOptions) {
    this.mixer = new AmbientMixer(options.sounds, options.random);
    this.now = options.now ?? (() => performance.now());
    if (options.after) {
      this.priorVoicePending = true;
      this.tail = options.after.then(
        () => this.priorVoiceDrained(),
        () => this.priorVoiceDrained(),
      );
    }
    this.startClock();
  }

  async write(frame: AudioFrame): Promise<void> {
    this.voiceWriting = true;
    this.lastVoiceAt = this.now();
    try {
      const output =
        !this.closed && this.mixer.audible && isMixable(frame)
          ? withSamples(frame, this.mixer.render(decodePcm16(frame.data)))
          : frame;
      await this.enqueue(output);
    } finally {
      this.voiceWriting = false;
      this.lastVoiceAt = this.now();
    }
  }

  handleToolActivity(event: ToolActivityEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'mcp-started': {
        const key = mcpCallKey(event);
        this.runningMcpCalls.set(key, (this.runningMcpCalls.get(key) ?? 0) + 1);
        clearTimeout(this.typingRelease);
        this.typingRelease = undefined;
        this.setTyping(true);
        return;
      }
      case 'mcp-ended': {
        const key = mcpCallKey(event);
        const count = this.runningMcpCalls.get(key);
        if (count === undefined) return;
        if (count > 1) this.runningMcpCalls.set(key, count - 1);
        else this.runningMcpCalls.delete(key);
        if (this.runningMcpCalls.size > 0) return;
        this.holdTyping();
        return;
      }
      case 'tool-started':
        // The next step of the same task keeps the keyboard going.
        if (this.typingRelease) this.holdTyping();
        if (PEN_WRITING_TOOLS.has(event.name)) this.cue('writing');
        else if (PEN_STRIKE_TOOLS.has(event.name)) this.cue('strike');
        return;
      case 'tool-ended':
        return;
    }
  }

  /**
   * Another agent's voice is in the call. Ambience stays muted until every
   * returned release has run, so several bots never layer their keyboards.
   */
  addPeerAgent(): () => void {
    this.peerAgents += 1;
    this.mixer.setMuted(true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.peerAgents -= 1;
      if (this.peerAgents === 0) {
        this.mixer.setMuted(false);
        this.startClock();
      }
    };
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.typingRelease);
    clearTimeout(this.clock);
    this.typingRelease = undefined;
    this.clock = undefined;
  }

  private priorVoiceDrained(): void {
    this.priorVoicePending = false;
    this.lastVoiceAt = this.now();
  }

  private holdTyping(): void {
    clearTimeout(this.typingRelease);
    this.typingRelease = setTimeout(() => {
      this.typingRelease = undefined;
      this.setTyping(false);
    }, TYPING_HOLD_MS);
  }

  private setTyping(typing: boolean): void {
    if (this.closed) return;
    this.mixer.setTyping(typing);
  }

  private cue(name: AmbienceCue): void {
    this.mixer.cue(name);
  }

  private enqueue(frame: AudioFrame): Promise<void> {
    const result = this.tail.then(() => this.options.write(frame));
    this.tail = result.catch(() => undefined);
    return result;
  }

  private startClock(): void {
    if (this.clock || this.closed || !this.mixer.audible) return;
    this.clock = setTimeout(() => this.tick(), FRAME_MS);
    this.clock.unref?.();
  }

  private tick(): void {
    this.clock = undefined;
    if (this.closed || !this.mixer.audible) return;
    const now = this.now();
    if (
      this.voiceWriting ||
      this.priorVoicePending ||
      now - this.lastVoiceAt < IDLE_AFTER_VOICE_MS
    ) {
      this.idleAudioUntil = 0;
    } else {
      if (this.idleAudioUntil < now - IDLE_LEAD_MS) this.idleAudioUntil = now;
      while (
        this.idleAudioUntil < now + IDLE_LEAD_MS &&
        this.idleFramesPending < IDLE_LEAD_MS / FRAME_MS &&
        this.mixer.audible
      ) {
        this.idleAudioUntil += FRAME_MS;
        this.writeIdleFrame(now);
      }
    }
    this.startClock();
  }

  private writeIdleFrame(now: number): void {
    const frame = withSamples(
      {
        encoding: 'pcm-s16le',
        sampleRateHz: AMBIENCE_SAMPLE_RATE_HZ,
        channels: 1,
        sequence: this.idleSequence++,
        timestampUs: Math.round(now * 1_000),
        data: new Uint8Array(0),
      },
      this.mixer.render(),
    );
    this.idleFramesPending += 1;
    void this.enqueue(frame)
      .catch(() => {
        // Ambience is best-effort; voice writes surface transport failures.
      })
      .finally(() => {
        this.idleFramesPending -= 1;
      });
  }
}

function isMixable(frame: AudioFrame): boolean {
  return (
    frame.encoding === 'pcm-s16le' &&
    frame.sampleRateHz === AMBIENCE_SAMPLE_RATE_HZ &&
    frame.channels === 1 &&
    frame.data.byteLength > 0 &&
    frame.data.byteLength % 2 === 0
  );
}

function withSamples(frame: AudioFrame, samples: Int16Array): AudioFrame {
  return { ...frame, data: encodePcm16(samples) };
}

function decodePcm16(data: Uint8Array): Int16Array {
  const result = new Int16Array(data.byteLength / 2);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let index = 0; index < result.length; index += 1)
    result[index] = view.getInt16(index * 2, true);
  return result;
}

function encodePcm16(samples: Int16Array): Uint8Array {
  const result = new Uint8Array(samples.length * 2);
  const view = new DataView(result.buffer);
  for (let index = 0; index < samples.length; index += 1)
    view.setInt16(index * 2, samples[index]!, true);
  return result;
}
