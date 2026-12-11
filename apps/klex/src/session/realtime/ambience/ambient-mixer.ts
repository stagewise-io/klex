import {
  AMBIENCE_SAMPLE_RATE_HZ,
  type AmbienceSoundName,
  type AmbienceSounds,
} from './sounds';

export type AmbienceCue = Extract<
  AmbienceSoundName,
  'pen-writing' | 'pen-strike'
>;

const SAMPLES_PER_MS = AMBIENCE_SAMPLE_RATE_HZ / 1_000;
export const AMBIENCE_FRAME_SAMPLES = 20 * SAMPLES_PER_MS;

// Clips are peak-normalized; these gains put each one roughly 20 dB under
// typical model speech so it reads as background, not content.
const GAIN: Readonly<Record<AmbienceSoundName, number>> = {
  keyboard: 0.2,
  'mouse-click': 0.25,
  'pen-writing': 0.13,
  'pen-strike': 0.22,
};

const BED_FADE_STEP = 1 / (150 * SAMPLES_PER_MS);
const MUTE_FADE_STEP = 1 / (100 * SAMPLES_PER_MS);
/** About -10 dB while the agent speaks. */
const DUCK_LEVEL = 0.3;
const DUCK_ATTACK_STEP = (1 - DUCK_LEVEL) / (30 * SAMPLES_PER_MS);
const DUCK_RELEASE_STEP = (1 - DUCK_LEVEL) / (300 * SAMPLES_PER_MS);
const DUCK_HOLD_SAMPLES = 250 * SAMPLES_PER_MS;
/** Frame RMS above which voice output counts as speech (about -40 dBFS). */
const SPEECH_RMS = 300;
const CLICK_INTERVAL_MIN_SAMPLES = 1_500 * SAMPLES_PER_MS;
const CLICK_INTERVAL_SPAN_SAMPLES = 3_500 * SAMPLES_PER_MS;
const MAX_QUEUED_CUES = 3;

interface PlayingCue {
  readonly samples: Int16Array;
  readonly gain: number;
  position: number;
}

/**
 * Renders the ambience bed and one-shot cues into 48 kHz mono PCM16, ducked
 * under speech and fully faded out while muted.
 */
export class AmbientMixer {
  private typing = false;
  private bedLevel = 0;
  private bedPosition = 0;
  private untilClick = 0;
  private cues: PlayingCue[] = [];
  private duck = 1;
  private duckHold = 0;
  private muted = false;
  private muteLevel = 1;

  constructor(
    private readonly sounds: AmbienceSounds,
    private readonly random: () => number = Math.random,
  ) {}

  /** True while the mixer would add anything to a frame. */
  get audible(): boolean {
    if (this.muted && this.muteLevel === 0) return false;
    return this.typing || this.bedLevel > 0 || this.cues.length > 0;
  }

  setTyping(typing: boolean): void {
    if (typing === this.typing) return;
    this.typing = typing;
    if (!typing) return;
    if (this.bedLevel === 0)
      this.bedPosition = Math.floor(
        this.random() * this.sounds.keyboard.length,
      );
    this.untilClick = this.nextClickInterval();
  }

  cue(name: AmbienceCue): void {
    if (this.muted || this.cues.length >= MAX_QUEUED_CUES) return;
    this.cues.push({
      samples: this.sounds[name],
      gain: GAIN[name],
      position: 0,
    });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (!muted) return;
    // Nothing is playing yet, so there is nothing to fade out.
    if (this.bedLevel === 0 && this.cues.length === 0) this.muteLevel = 0;
    this.cues = [];
  }

  /**
   * Mixes the next span of ambience into `voice`, or renders it over silence
   * when no voice frame is given. Always returns a new buffer.
   */
  render(voice?: Int16Array): Int16Array {
    const length = voice?.length ?? AMBIENCE_FRAME_SAMPLES;
    const output = voice ? Int16Array.from(voice) : new Int16Array(length);
    if (!this.audible) return output;
    if (voice && rms(voice) > SPEECH_RMS) this.duckHold = DUCK_HOLD_SAMPLES;
    this.scheduleClicks(length);

    const keyboard = this.sounds.keyboard;
    const keyboardGain = GAIN.keyboard;
    const bedTarget = this.typing ? 1 : 0;
    const muteTarget = this.muted ? 0 : 1;
    for (let index = 0; index < length; index += 1) {
      this.bedLevel = approach(this.bedLevel, bedTarget, BED_FADE_STEP);
      this.muteLevel = approach(this.muteLevel, muteTarget, MUTE_FADE_STEP);
      if (this.duckHold > 0) {
        this.duckHold -= 1;
        this.duck = Math.max(DUCK_LEVEL, this.duck - DUCK_ATTACK_STEP);
      } else {
        this.duck = Math.min(1, this.duck + DUCK_RELEASE_STEP);
      }

      let ambience = 0;
      if (this.bedLevel > 0) {
        ambience += keyboard[this.bedPosition]! * keyboardGain * this.bedLevel;
        this.bedPosition = (this.bedPosition + 1) % keyboard.length;
      }
      for (const cue of this.cues) {
        if (cue.position < cue.samples.length)
          ambience += cue.samples[cue.position++]! * cue.gain;
      }
      output[index] = clampPcm16(
        output[index]! + ambience * this.duck * this.muteLevel,
      );
    }
    this.cues = this.cues.filter((cue) => cue.position < cue.samples.length);
    return output;
  }

  private scheduleClicks(length: number): void {
    if (!this.typing) return;
    this.untilClick -= length;
    if (this.untilClick > 0) return;
    this.untilClick = this.nextClickInterval();
    if (this.muted || this.cues.length >= MAX_QUEUED_CUES) return;
    this.cues.push({
      samples: this.sounds['mouse-click'],
      gain: GAIN['mouse-click'],
      position: 0,
    });
  }

  private nextClickInterval(): number {
    return (
      CLICK_INTERVAL_MIN_SAMPLES + this.random() * CLICK_INTERVAL_SPAN_SAMPLES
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
