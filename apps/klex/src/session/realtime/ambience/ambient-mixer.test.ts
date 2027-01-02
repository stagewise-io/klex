import { describe, expect, it } from 'vitest';

import {
  AMBIENCE_FRAME_SAMPLES,
  AMBIENCE_LEVEL_DB,
  AmbientMixer,
} from './ambient-mixer';
import {
  AMBIENCE_STORED_LEVEL_DB,
  type AmbienceSounds,
  loadAmbienceSounds,
} from './sounds';

const constant = (value: number, length: number) =>
  new Int16Array(length).fill(value);

const SECOND = 48_000;
const FRAMES_PER_SECOND = SECOND / AMBIENCE_FRAME_SAMPLES;

function makeSounds(overrides: Partial<AmbienceSounds> = {}): AmbienceSounds {
  return {
    roomTone: constant(0, SECOND),
    typing: [constant(10_000, SECOND / 2)],
    writing: [constant(10_000, SECOND / 10)],
    strike: [constant(10_000, SECOND / 50)],
    click: [constant(0, 480)],
    ...overrides,
  };
}

/** Gain at the default -20 dBFS speech level. */
const gain = (layer: keyof typeof AMBIENCE_LEVEL_DB, voiceDb = -20) =>
  10 ** ((voiceDb + AMBIENCE_LEVEL_DB[layer] - AMBIENCE_STORED_LEVEL_DB) / 20);

const rms = (samples: Int16Array) =>
  Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);

function frames(mixer: AmbientMixer, count: number, voice?: Int16Array) {
  const rendered: Int16Array[] = [];
  for (let index = 0; index < count; index += 1)
    rendered.push(mixer.render(voice));
  return rendered;
}

const last = (mixer: AmbientMixer, count: number, voice?: Int16Array) =>
  frames(mixer, count, voice).at(-1)!;

describe('AmbientMixer', () => {
  it('ships real recordings with several variants per sound, stored at a common level', async () => {
    const sounds = await loadAmbienceSounds();

    expect(sounds.roomTone.length).toBe(20 * SECOND);
    expect(sounds.typing.length).toBeGreaterThanOrEqual(4);
    expect(sounds.writing.length).toBeGreaterThanOrEqual(4);
    expect(sounds.strike.length).toBeGreaterThanOrEqual(4);
    expect(sounds.click.length).toBeGreaterThanOrEqual(2);
    const roomToneDb = 20 * Math.log10(rms(sounds.roomTone) / 32_768);
    expect(roomToneDb).toBeGreaterThan(AMBIENCE_STORED_LEVEL_DB - 1.5);
    expect(roomToneDb).toBeLessThan(AMBIENCE_STORED_LEVEL_DB + 1.5);
    for (const clip of [...sounds.typing, ...sounds.writing, ...sounds.strike])
      expect(clip.length).toBeGreaterThan(SECOND / 2);
  });

  it('fades a quiet room tone in at the start of the call and keeps it under speech', () => {
    const mixer = new AmbientMixer(
      makeSounds({ roomTone: constant(10_000, SECOND) }),
      () => 0.5,
    );
    const bed = Math.round(10_000 * gain('roomTone'));

    expect(mixer.audible).toBe(true);
    expect(Math.abs(mixer.render()[0]!)).toBeLessThan(5);
    expect(last(mixer, 2 * FRAMES_PER_SECOND).at(-1)).toBe(bed);

    const speech = constant(2_000, AMBIENCE_FRAME_SAMPLES);
    const underSpeech = last(mixer, 5, speech).at(-1)! - 2_000;
    expect(underSpeech).toBeGreaterThan(bed * 0.9);
  });

  it('chains typing phrases with pauses and fades out once typing stops', () => {
    const mixer = new AmbientMixer(makeSounds(), () => 0.5);
    const typing = Math.round(10_000 * gain('typing'));
    mixer.setTyping(true);

    // 60 ms start delay, then 500 ms phrases separated by 575 ms pauses.
    const rendered = frames(mixer, 125);
    const levels = rendered.map((frame) => frame.at(-1));
    expect(levels[1]).toBe(0);
    expect(levels[10]).toBe(typing);
    expect(levels[40]).toBe(0);
    expect(levels[70]).toBe(typing);

    mixer.setTyping(false);
    const fading = frames(mixer, 5).map((frame) => frame.at(-1)!);
    expect(fading[0]).toBeLessThan(typing);
    expect(fading[4]).toBeGreaterThan(0);
    expect(rms(last(mixer, 20))).toBe(0);
    expect(rms(last(mixer, 2 * FRAMES_PER_SECOND))).toBe(0);
  });

  it('ramps a phrase back up when typing resumes during its fade-out', () => {
    const mixer = new AmbientMixer(makeSounds(), () => 0.5);
    const typing = Math.round(10_000 * gain('typing'));
    mixer.setTyping(true);
    expect(last(mixer, 10).at(-1)).toBe(typing);

    mixer.setTyping(false);
    const faded = last(mixer, 5).at(-1)!;
    expect(faded).toBeLessThan(typing * 0.7);

    mixer.setTyping(true);
    const resumed = mixer.render();
    expect(Math.abs(resumed[0]! - faded)).toBeLessThanOrEqual(2);
    expect(resumed.at(-1)).toBeLessThan(typing);
    expect(last(mixer, 10).at(-1)).toBe(typing);
  });

  it('never repeats the same variant back to back', () => {
    const mixer = new AmbientMixer(
      makeSounds({
        strike: [constant(1_000, 480), constant(2_000, 480)],
      }),
      () => 0.5,
    );
    const played: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      mixer.cue('strike');
      played.push(mixer.render()[0]!);
    }

    for (let index = 1; index < played.length; index += 1)
      expect(played[index]).not.toBe(played[index - 1]);
  });

  it('clicks the mouse in some pauses between typing phrases', () => {
    const mixer = new AmbientMixer(
      makeSounds({
        typing: [constant(0, SECOND / 10)],
        click: [constant(10_000, 2 * SECOND)],
      }),
      () => 0.1,
    );
    mixer.setTyping(true);

    const levels = frames(mixer, FRAMES_PER_SECOND).map((frame) =>
      Math.abs(frame.at(-1)!),
    );
    expect(levels.slice(0, 10).every((level) => level === 0)).toBe(true);
    expect(levels.at(-1)).toBeGreaterThan(0);
  });

  it('ducks activity sounds about 10 dB under speech and releases afterwards', () => {
    const mixer = new AmbientMixer(
      makeSounds({ typing: [constant(10_000, 10 * SECOND)] }),
      () => 0.5,
    );
    const typing = Math.round(10_000 * gain('typing'));
    mixer.setTyping(true);
    frames(mixer, 10);
    const speech = constant(2_000, AMBIENCE_FRAME_SAMPLES);
    const silence = constant(0, AMBIENCE_FRAME_SAMPLES);

    const ducked = last(mixer, 5, speech).at(-1)! - 2_000;
    expect(ducked).toBeGreaterThan(typing * 0.28);
    expect(ducked).toBeLessThan(typing * 0.33);
    expect(last(mixer, 40, silence).at(-1)).toBeGreaterThan(typing * 0.95);
  });

  it('keeps its levels relative to the measured voice', () => {
    const mixer = new AmbientMixer(
      makeSounds({ roomTone: constant(10_000, SECOND) }),
      () => 0.5,
    );
    frames(mixer, 2 * FRAMES_PER_SECOND);
    // RMS 6_500 is about -14 dBFS, 6 dB louder than the assumed default.
    const loud = constant(6_500, AMBIENCE_FRAME_SAMPLES);
    const bed = last(mixer, 10 * FRAMES_PER_SECOND, loud).at(-1)! - 6_500;

    expect(mixer.voiceLevelDb).toBeGreaterThan(-14.5);
    expect(mixer.voiceLevelDb).toBeLessThan(-13.5);
    expect(bed).toBe(Math.round(10_000 * gain('roomTone', mixer.voiceLevelDb)));
  });

  it('plays a queued cue once and caps how many can pile up', () => {
    const mixer = new AmbientMixer(makeSounds(), () => 0.5);
    for (let index = 0; index < 5; index += 1) mixer.cue('strike');

    expect(mixer.render()[0]).toBe(Math.round(3 * 10_000 * gain('strike')));
    expect(rms(mixer.render())).toBe(0);
  });

  it('fades everything out while another agent speaks and resumes afterwards', () => {
    const mixer = new AmbientMixer(
      makeSounds({ roomTone: constant(10_000, SECOND) }),
      () => 0.5,
    );
    const bed = Math.round(10_000 * gain('roomTone'));
    frames(mixer, 2 * FRAMES_PER_SECOND);

    mixer.setMuted(true);
    mixer.cue('writing');
    mixer.setTyping(true);
    expect(mixer.render().at(-1)).toBeLessThan(bed);
    frames(mixer, 10);
    expect(mixer.audible).toBe(false);
    expect(rms(mixer.render())).toBe(0);

    mixer.setMuted(false);
    expect(mixer.audible).toBe(true);
    expect(last(mixer, 10).at(-1)).toBeGreaterThanOrEqual(bed);
  });

  it('keeps typing silent when it starts while another agent is present', () => {
    const mixer = new AmbientMixer(makeSounds(), () => 0.5);
    mixer.setMuted(true);
    mixer.setTyping(true);

    const levels = frames(mixer, 20).map(rms);
    expect(Math.max(...levels)).toBe(0);
  });
});
