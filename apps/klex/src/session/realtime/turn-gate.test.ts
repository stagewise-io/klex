import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isAudibleOutput,
  RealtimeTurnGate,
  type RealtimeTurnGateRelease,
} from './turn-gate';

function pcm(amplitude: number, samples = 960): Uint8Array {
  const data = new Uint8Array(samples * 2);
  const view = new DataView(data.buffer);
  for (let index = 0; index < samples; index += 1)
    view.setInt16(index * 2, index % 2 === 0 ? amplitude : -amplitude, true);
  return data;
}

function harness(busyUntil: () => number = () => 0) {
  const released: { items: string[]; release: RealtimeTurnGateRelease }[] = [];
  const gate = new RealtimeTurnGate<string>(
    { quietMs: 1_000, maxWaitMs: 10_000 },
    busyUntil,
    (items, release) => released.push({ items, release }),
  );
  return { gate, released };
}

describe('RealtimeTurnGate', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('releases at once when nobody spoke recently and the model is idle', () => {
    const { gate, released } = harness();
    gate.hold('fact');
    expect(released).toEqual([
      { items: ['fact'], release: { callerSpeaking: false } },
    ]);
    expect(gate.size).toBe(0);
  });

  it('waits until the caller has been quiet for the quiet window', () => {
    const { gate, released } = harness();
    gate.noteCaller();
    gate.hold('first');
    gate.hold('second');
    vi.advanceTimersByTime(600);
    gate.noteCaller();
    vi.advanceTimersByTime(900);
    expect(released).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(released).toEqual([
      { items: ['first', 'second'], release: { callerSpeaking: false } },
    ]);
  });

  it('counts loud caller audio as speech and ignores background noise', () => {
    const { gate, released } = harness();
    gate.noteCallerAudio(pcm(80));
    gate.hold('after noise');
    expect(released).toHaveLength(1);
    gate.noteCallerAudio(pcm(4_000));
    gate.hold('after speech');
    expect(released).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(released.at(-1)?.items).toEqual(['after speech']);
  });

  it('holds while the model is busy and starts the quiet window when it idles', () => {
    let busy = true;
    const { gate, released } = harness(() =>
      busy ? Number.POSITIVE_INFINITY : 0,
    );
    gate.hold('fact');
    vi.advanceTimersByTime(5_000);
    expect(released).toEqual([]);
    busy = false;
    gate.check();
    vi.advanceTimersByTime(999);
    expect(released).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(released).toHaveLength(1);
  });

  it('records the end of a busy period even with nothing held', () => {
    let busy = true;
    const { gate, released } = harness(() =>
      busy ? Number.POSITIVE_INFINITY : 0,
    );
    gate.check();
    busy = false;
    gate.check();
    gate.hold('right after the model finished');
    expect(released).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(released).toHaveLength(1);
  });

  it('waits for output that is still queued to finish playing', () => {
    const playsUntil = Date.now() + 2_000;
    const { gate, released } = harness(() => playsUntil);
    gate.hold('fact');
    vi.advanceTimersByTime(2_999);
    expect(released).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(released).toHaveLength(1);
  });

  it('releases as silent context after the max wait while the caller keeps talking', () => {
    const { gate, released } = harness();
    gate.noteCaller();
    gate.hold('fact');
    for (let elapsed = 0; elapsed < 10_000; elapsed += 500) {
      gate.noteCaller();
      vi.advanceTimersByTime(500);
    }
    expect(released).toEqual([
      { items: ['fact'], release: { callerSpeaking: true } },
    ]);
  });

  it('releases for speech after the max wait when only the model stayed busy', () => {
    const { gate, released } = harness(() => Number.POSITIVE_INFINITY);
    gate.hold('fact');
    vi.advanceTimersByTime(10_000);
    expect(released).toEqual([
      { items: ['fact'], release: { callerSpeaking: false } },
    ]);
  });

  it('applies the max wait per item', () => {
    const { gate, released } = harness(() => Number.POSITIVE_INFINITY);
    gate.hold('old');
    vi.advanceTimersByTime(4_000);
    gate.hold('new');
    vi.advanceTimersByTime(6_000);
    expect(released.map((entry) => entry.items)).toEqual([['old']]);
    vi.advanceTimersByTime(4_000);
    expect(released.map((entry) => entry.items)).toEqual([['old'], ['new']]);
  });

  it('bounds held items', () => {
    const { gate } = harness(() => Number.POSITIVE_INFINITY);
    for (let index = 0; index < 256; index += 1) gate.hold(`${index}`);
    expect(() => gate.hold('overflow')).toThrow(
      'Voice delivery capacity exceeded',
    );
  });

  it('returns unreleased items on close and releases nothing afterwards', () => {
    const { gate, released } = harness(() => Number.POSITIVE_INFINITY);
    gate.hold('fact');
    expect(gate.close()).toEqual(['fact']);
    vi.advanceTimersByTime(20_000);
    gate.hold('late');
    expect(released).toEqual([]);
  });
});

describe('isAudibleOutput', () => {
  it('separates speech from silence and comfort noise', () => {
    expect(isAudibleOutput(pcm(0))).toBe(false);
    expect(isAudibleOutput(pcm(40))).toBe(false);
    expect(isAudibleOutput(pcm(2_000))).toBe(true);
  });
});
