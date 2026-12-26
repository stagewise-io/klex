import {
  AMBIENCE_SAMPLE_RATE_HZ,
  AMBIENCE_STORED_LEVEL_DB,
  type AmbienceSounds,
} from './sounds';

export type AmbienceCue = 'writing' | 'strike';
type Layer = 'roomTone' | 'typing' | 'click' | AmbienceCue;

const SAMPLES_PER_MS = AMBIENCE_SAMPLE_RATE_HZ / 1_000;
export const AMBIENCE_FRAME_SAMPLES = 20 * SAMPLES_PER_MS;

/**
 * Active RMS of each layer relative to the bot's speech RMS. The room tone sits
 * near the edge of audibility so activity sounds rise out of a room instead of
 * out of digital silence.
 */
export const AMBIENCE_LEVEL_DB: Readonly<Record<Layer, number>> = {
  roomTone: -42,
  typing: -27,
  click: -30,
  writing: -28,
  strike: -27,
};
/** Speech RMS assumed until the call has produced enough speech to measure. */
const DEFAULT_VOICE_DB = -20;
const MIN_VOICE_DB = -32;
const MAX_VOICE_DB = -12;
/** Per speech frame; about one second of speech to settle. */
const VOICE_TRACKING_RATE = 0.02;
/** Each phrase or cue varies by up to this much, in dB either way. */
const GAIN_JITTER_DB = 1.5;

const ROOM_TONE_FADE_IN_STEP = 1 / (2_000 * SAMPLES_PER_MS);
const TYPING_FADE_OUT_STEP = 1 / (250 * SAMPLES_PER_MS);
const MUTE_FADE_STEP = 1 / (100 * SAMPLES_PER_MS);
/** About -10 dB while the agent speaks. The room tone is never ducked. */
const DUCK_LEVEL = 0.3;
const DUCK_ATTACK_STEP = (1 - DUCK_LEVEL) / (30 * SAMPLES_PER_MS);
const DUCK_RELEASE_STEP = (1 - DUCK_LEVEL) / (300 * SAMPLES_PER_MS);
const DUCK_HOLD_SAMPLES = 250 * SAMPLES_PER_MS;
/** Frame RMS above which voice output counts as speech (about -40 dBFS). */
const SPEECH_RMS = 300;

const FIRST_PHRASE_DELAY_MAX = 120 * SAMPLES_PER_MS;
const PHRASE_GAP_MIN = 250 * SAMPLES_PER_MS;
const PHRASE_GAP_SPAN = 650 * SAMPLES_PER_MS;
/** Share of gaps that read like the agent pausing to look at results. */
const LONG_GAP_CHANCE = 0.15;
const LONG_GAP_MIN = 1_200 * SAMPLES_PER_MS;
const LONG_GAP_SPAN = 1_000 * SAMPLES_PER_MS;
const CLICK_CHANCE = 0.4;
const CLICK_GAP_MARGIN = 80 * SAMPLES_PER_MS;
const MAX_QUEUED_CUES = 3;

interface Voice {
  readonly samples: Int16Array;
  readonly layer: Layer;
  readonly jitter: number;
  position: number;
}

/**
 * Renders call ambience into 48 kHz mono PCM16: a room-tone bed for the whole
 * call, typing phrases while MCP calls run, and one-shot cues. Activity sounds
 * duck under speech, and everything fades out while muted.
 */
export class AmbientMixer {
  private voiceDb = DEFAULT_VOICE_DB;
  private voicePower = 10 ** (DEFAULT_VOICE_DB / 10);
  private roomTonePosition: number;
  private roomToneLevel = 0;
  private typing = false;
  private typingLevel = 0;
  private phrase: Voice | undefined;
  private untilPhrase = 0;
  private untilClick = Number.POSITIVE_INFINITY;
  private cues: Voice[] = [];
  private readonly lastVariant = new Map<Layer, number>();
  private duck = 1;
  private duckHold = 0;
  private muted = false;
  private muteLevel = 1;

  constructor(
    private readonly sounds: AmbienceSounds,
    private readonly random: () => number = Math.random,
  ) {
    this.roomTonePosition = Math.floor(
      this.random() * this.sounds.roomTone.length,
    );
  }

  /** False only once a mute has fully faded out. */
  get audible(): boolean {
    return !(this.muted && this.muteLevel === 0);
  }

  /** Measured speech RMS of the bot's voice, in dBFS. */
  get voiceLevelDb(): number {
    return this.voiceDb;
  }

  setTyping(typing: boolean): void {
    if (typing === this.typing) return;
    this.typing = typing;
    this.untilClick = Number.POSITIVE_INFINITY;
    if (typing && !this.phrase)
      this.untilPhrase = Math.floor(this.random() * FIRST_PHRASE_DELAY_MAX);
  }

  cue(name: AmbienceCue): void {
    if (this.muted || this.cues.length >= MAX_QUEUED_CUES) return;
    this.cues.push(this.voice(name, this.sounds[name]));
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.cues = [];
  }

  /**
   * Mixes the next span of ambience into `voice`, or renders it over silence
   * when no voice frame is given. Always returns a new buffer.
   */
  render(voice?: Int16Array): Int16Array {
    const length = voice?.length ?? AMBIENCE_FRAME_SAMPLES;
    const output = voice ? Int16Array.from(voice) : new Int16Array(length);
    if (!this.audible) return output;
    if (voice) this.trackVoice(voice);

    const roomTone = this.sounds.roomTone;
    const roomToneGain = this.gain('roomTone');
    const gains: Record<Layer, number> = {
      roomTone: roomToneGain,
      typing: this.gain('typing'),
      click: this.gain('click'),
      writing: this.gain('writing'),
      strike: this.gain('strike'),
    };
    const muteTarget = this.muted ? 0 : 1;
    for (let index = 0; index < length; index += 1) {
      this.roomToneLevel = Math.min(
        1,
        this.roomToneLevel + ROOM_TONE_FADE_IN_STEP,
      );
      this.muteLevel = approach(this.muteLevel, muteTarget, MUTE_FADE_STEP);
      if (this.duckHold > 0) {
        this.duckHold -= 1;
        this.duck = Math.max(DUCK_LEVEL, this.duck - DUCK_ATTACK_STEP);
      } else {
        this.duck = Math.min(1, this.duck + DUCK_RELEASE_STEP);
      }

      const bed =
        roomTone[this.roomTonePosition]! * roomToneGain * this.roomToneLevel;
      this.roomTonePosition = (this.roomTonePosition + 1) % roomTone.length;

      let activity = this.nextTypingSample(gains.typing);
      for (const cue of this.cues) {
        if (cue.position < cue.samples.length)
          activity +=
            cue.samples[cue.position++]! * gains[cue.layer] * cue.jitter;
      }
      output[index] = clampPcm16(
        output[index]! + (bed + activity * this.duck) * this.muteLevel,
      );
    }
    this.cues = this.cues.filter((cue) => cue.position < cue.samples.length);
    if (this.muted && this.muteLevel === 0) {
      this.phrase = undefined;
      this.cues = [];
    }
    return output;
  }

  private nextTypingSample(gain: number): number {
    if (!this.typing) {
      this.typingLevel = Math.max(0, this.typingLevel - TYPING_FADE_OUT_STEP);
    } else if (this.phrase) {
      // A phrase resumed mid-fade ramps back up instead of jumping.
      this.typingLevel = Math.min(1, this.typingLevel + TYPING_FADE_OUT_STEP);
    } else {
      this.typingLevel = 1;
    }
    if (this.typingLevel === 0) {
      this.phrase = undefined;
      return 0;
    }
    if (this.typing && !this.phrase && !this.muted) {
      this.untilClick -= 1;
      if (this.untilClick <= 0) {
        this.untilClick = Number.POSITIVE_INFINITY;
        if (!this.muted && this.cues.length < MAX_QUEUED_CUES)
          this.cues.push(this.voice('click', this.sounds.click));
      }
      this.untilPhrase -= 1;
      if (this.untilPhrase <= 0)
        this.phrase = this.voice('typing', this.sounds.typing);
    }
    const phrase = this.phrase;
    if (!phrase) return 0;
    const sample = phrase.samples[phrase.position++]!;
    if (phrase.position >= phrase.samples.length) {
      this.phrase = undefined;
      if (this.typing) this.scheduleGap();
    }
    return sample * gain * phrase.jitter * this.typingLevel;
  }

  private scheduleGap(): void {
    const gap =
      this.random() < LONG_GAP_CHANCE
        ? LONG_GAP_MIN + this.random() * LONG_GAP_SPAN
        : PHRASE_GAP_MIN + this.random() * PHRASE_GAP_SPAN;
    this.untilPhrase = Math.floor(gap);
    this.untilClick =
      this.random() < CLICK_CHANCE
        ? Math.floor(
            CLICK_GAP_MARGIN +
              this.random() * Math.max(0, gap - 2 * CLICK_GAP_MARGIN),
          )
        : Number.POSITIVE_INFINITY;
  }

  /** Picks a random variant, never the same one twice in a row. */
  private voice(layer: Layer, variants: readonly Int16Array[]): Voice {
    const last = this.lastVariant.get(layer);
    let choice = Math.floor(this.random() * variants.length);
    if (variants.length > 1 && choice === last)
      choice = (choice + 1) % variants.length;
    this.lastVariant.set(layer, choice);
    const jitterDb = (this.random() * 2 - 1) * GAIN_JITTER_DB;
    return {
      samples: variants[choice]!,
      layer,
      jitter: 10 ** (jitterDb / 20),
      position: 0,
    };
  }

  private trackVoice(voice: Int16Array): void {
    const frameRms = rms(voice);
    if (frameRms <= SPEECH_RMS) return;
    this.duckHold = DUCK_HOLD_SAMPLES;
    const power = (frameRms / 32_768) ** 2;
    this.voicePower += (power - this.voicePower) * VOICE_TRACKING_RATE;
    this.voiceDb = Math.min(
      MAX_VOICE_DB,
      Math.max(MIN_VOICE_DB, 10 * Math.log10(this.voicePower)),
    );
  }

  private gain(layer: Layer): number {
    return (
      10 **
      ((this.voiceDb + AMBIENCE_LEVEL_DB[layer] - AMBIENCE_STORED_LEVEL_DB) /
        20)
    );
  }
}

function approach(value: number, target: number, step: number): number {
  if (value < target) return Math.min(target, value + step);
  if (value > target) return Math.max(target, value - step);
  return value;
}

function rms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

function clampPcm16(value: number): number {
  return Math.max(-32_768, Math.min(32_767, Math.round(value)));
}
