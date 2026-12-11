import { describe, expect, it } from 'vitest';

import { AMBIENCE_FRAME_SAMPLES, AmbientMixer } from './ambient-mixer';
import { type AmbienceSounds, loadAmbienceSounds } from './sounds';

const constant = (value: number, length: number) =>
  new Int16Array(length).fill(value);

const sounds: AmbienceSounds = {
  keyboard: constant(10_000, 48_000),
  'mouse-click': constant(0, 480),
  'pen-writing': constant(10_000, 4_800),
  'pen-strike': constant(10_000, 960),
};

const rms = (samples: Int16Array) =>
  Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);

function settle(mixer: AmbientMixer, frames: number, voice?: Int16Array) {
  let last: Int16Array = new Int16Array(0);
  for (let index = 0; index < frames; index += 1) last = mixer.render(voice);
  return last;
}

describe('AmbientMixer', () => {
  it('ships 48 kHz clips for every sound', () => {
    const loaded = loadAmbienceSounds();
    expect(loaded.keyboard.length).toBe(12 * 48_000);
    expect(loaded['pen-writing'].length).toBeGreaterThan(48_000);
    expect(loaded['pen-strike'].length).toBeGreaterThan(9_600);
    expect(loaded['mouse-click'].length).toBeGreaterThan(4_800);
  });

  it('passes voice through untouched while nothing plays', () => {
    const mixer = new AmbientMixer(sounds, () => 0);
    const voice = constant(1_234, AMBIENCE_FRAME_SAMPLES);

    expect(mixer.audible).toBe(false);
    expect(Array.from(mixer.render(voice))).toEqual(Array.from(voice));
  });

  it('fades the typing bed in and out instead of switching abruptly', () => {
    const mixer = new AmbientMixer(sounds, () => 0);
    mixer.setTyping(true);

    const first = mixer.render();
    expect(first[0]).toBeLessThan(10);
    const full = settle(mixer, 10);
    expect(full.at(-1)).toBe(2_000);

    mixer.setTyping(false);
    const fading = mixer.render();
    expect(fading.at(-1)).toBeLessThan(2_000);
    expect(fading.at(-1)).toBeGreaterThan(0);
    settle(mixer, 10);
    expect(mixer.audible).toBe(false);
  });

  it('ducks ambience about 10 dB under speech and releases afterwards', () => {
    const mixer = new AmbientMixer(sounds, () => 0);
    mixer.setTyping(true);
    settle(mixer, 10);
    const speech = constant(3_000, AMBIENCE_FRAME_SAMPLES);
    const silence = constant(0, AMBIENCE_FRAME_SAMPLES);

    const ducked = settle(mixer, 5, speech);
    expect(ducked.at(-1)).toBe(3_000 + 600);
    const released = settle(mixer, 40, silence);
    expect(released.at(-1)).toBe(2_000);
  });

  it('plays a queued cue once and caps how many can pile up', () => {
    const mixer = new AmbientMixer(sounds, () => 0);
    for (let index = 0; index < 5; index += 1) mixer.cue('pen-strike');

    const frame = mixer.render();
    expect(frame[0]).toBe(Math.round(3 * 10_000 * 0.22));
    expect(mixer.audible).toBe(false);
  });

  it('fades out while another agent speaks in the call and drops cues meanwhile', () => {
    const mixer = new AmbientMixer(sounds, () => 0);
    mixer.setTyping(true);
    settle(mixer, 10);

    mixer.setMuted(true);
    mixer.cue('pen-writing');
    const fading = mixer.render();
    expect(fading.at(-1)).toBeLessThan(2_000);
    settle(mixer, 10);
    expect(mixer.audible).toBe(false);
    expect(rms(mixer.render())).toBe(0);

    mixer.setMuted(false);
    expect(mixer.audible).toBe(true);
    expect(settle(mixer, 10).at(-1)).toBe(2_000);
  });

  it('keeps the keyboard silent when typing starts while another agent is present', () => {
    const mixer = new AmbientMixer(sounds, () => 0);
    mixer.cue('pen-strike');
    mixer.setMuted(true);
    mixer.setTyping(true);

    expect(mixer.audible).toBe(false);
    expect(rms(mixer.render())).toBe(0);
  });
});
