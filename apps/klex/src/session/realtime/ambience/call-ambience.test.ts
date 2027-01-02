import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AudioFrame } from '@/media-transport';

import { AMBIENCE_LEVEL_DB } from './ambient-mixer';
import { CallAmbience, isCallAmbienceEnabled } from './call-ambience';
import { AMBIENCE_STORED_LEVEL_DB, type AmbienceSounds } from './sounds';

const constant = (value: number, length: number) =>
  new Int16Array(length).fill(value);

const sounds: AmbienceSounds = {
  roomTone: constant(1_000, 48_000),
  typing: [constant(10_000, 480_000)],
  writing: [constant(10_000, 4_800)],
  strike: [constant(10_000, 960)],
  click: [constant(0, 480)],
};

/** Mixed levels at the default -20 dBFS speech level. */
const level = (layer: keyof typeof AMBIENCE_LEVEL_DB, value: number) =>
  value *
  10 ** ((-20 + AMBIENCE_LEVEL_DB[layer] - AMBIENCE_STORED_LEVEL_DB) / 20);
const BED = Math.round(level('roomTone', 1_000));
const TYPING = Math.round(level('typing', 10_000) + level('roomTone', 1_000));
const WRITING = Math.round(level('writing', 10_000) + level('roomTone', 1_000));
const STRIKE = Math.round(level('strike', 10_000) + level('roomTone', 1_000));

function frameOf(value: number, sequence = 0): AudioFrame {
  const data = new Uint8Array(1_920);
  const view = new DataView(data.buffer);
  for (let index = 0; index < 960; index += 1)
    view.setInt16(index * 2, value, true);
  return {
    encoding: 'pcm-s16le',
    sampleRateHz: 48_000,
    channels: 1,
    sequence,
    timestampUs: 0,
    data,
  };
}

const peak = (frame: AudioFrame) => {
  const view = new DataView(frame.data.buffer, frame.data.byteOffset);
  let max = 0;
  for (let index = 0; index < frame.data.byteLength / 2; index += 1)
    max = Math.max(max, Math.abs(view.getInt16(index * 2, true)));
  return max;
};

const mcp = (type: 'mcp-started' | 'mcp-ended', toolCallId = 'call') =>
  ({ type, toolCallId, namespace: 'linear', name: 'search' }) as const;

function setup(write = vi.fn(async (_frame: AudioFrame) => undefined)) {
  const ambience = new CallAmbience({
    write,
    sounds,
    random: () => 0.5,
    now: () => Date.now(),
  });
  const frames = () => write.mock.calls.map(([f]) => f);
  return {
    ambience,
    write,
    frames,
    lastPeak: () => peak(frames().at(-1)!),
    maxPeakSince: (count: number) =>
      Math.max(...frames().slice(count).map(peak)),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('CallAmbience', () => {
  it('fills a bursty provider call with paced room-tone frames from the start', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(1_000);

    const frames = h.frames();
    expect(frames.length).toBeGreaterThanOrEqual(48);
    expect(frames.length).toBeLessThanOrEqual(53);
    expect(frames.at(-1)).toMatchObject({
      encoding: 'pcm-s16le',
      sampleRateHz: 48_000,
      channels: 1,
    });
    expect(h.lastPeak()).toBeLessThan(BED);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.lastPeak()).toBe(BED);

    h.ambience.close();
    const count = h.write.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.write.mock.calls.length).toBe(count);
  });

  it('queues behind voice written before it attached and waits for it to drain', async () => {
    const order: string[] = [];
    let finishVoice!: () => void;
    const pendingVoice = new Promise<void>((resolve) => {
      finishVoice = () => {
        order.push('voice');
        resolve();
      };
    });
    const write = vi.fn(async (_frame: AudioFrame) => {
      order.push('ambience');
    });
    const ambience = new CallAmbience({
      write,
      sounds,
      random: () => 0.5,
      now: () => Date.now(),
      after: pendingVoice,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).not.toHaveBeenCalled();
    finishVoice();
    await vi.advanceTimersByTimeAsync(200);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(order[0]).toBe('voice');
    expect(write).toHaveBeenCalled();
    ambience.close();
  });

  it('types as soon as an MCP call starts and holds briefly after it ends', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(2_500);
    h.ambience.handleToolActivity(mcp('mcp-started'));

    await vi.advanceTimersByTimeAsync(100);
    expect(h.lastPeak()).toBe(TYPING);

    h.ambience.handleToolActivity(mcp('mcp-ended'));
    await vi.advanceTimersByTimeAsync(3_500);
    expect(h.lastPeak()).toBe(TYPING);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.lastPeak()).toBe(BED);
    h.ambience.close();
  });

  it('keeps typing through the model pauses between quick MCP calls', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(2_500);
    const count = h.write.mock.calls.length;
    for (let step = 0; step < 3; step += 1) {
      h.ambience.handleToolActivity(mcp('mcp-started', `step-${step}`));
      await vi.advanceTimersByTimeAsync(130);
      h.ambience.handleToolActivity(mcp('mcp-ended', `step-${step}`));
      await vi.advanceTimersByTimeAsync(2_000);
      h.ambience.handleToolActivity({
        type: 'tool-started',
        toolCallId: `context-${step}`,
        name: 'sendRealtimeContext',
      });
      await vi.advanceTimersByTimeAsync(1_000);
    }

    const levels = h
      .frames()
      .slice(count + 10)
      .map(peak);
    expect(Math.min(...levels)).toBe(TYPING);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(h.lastPeak()).toBe(BED);
    h.ambience.close();
  });

  it('ignores the end of an MCP call it never saw start', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(2_500);
    h.ambience.handleToolActivity(mcp('mcp-started'));
    h.ambience.handleToolActivity(mcp('mcp-ended', 'older'));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(h.lastPeak()).toBe(TYPING);
    h.ambience.close();
  });

  it('mixes into a continuous provider stream without adding frames', async () => {
    const h = setup();
    h.ambience.handleToolActivity(mcp('mcp-started'));
    for (let index = 0; index < 50; index += 1) {
      await h.ambience.write(frameOf(0, index));
      await vi.advanceTimersByTimeAsync(20);
    }

    const frames = h.frames();
    expect(frames).toHaveLength(50);
    expect(frames.map((frame) => frame.sequence)).toEqual(
      Array.from({ length: 50 }, (_, index) => index),
    );
    expect(peak(frames[0]!)).toBeLessThanOrEqual(1);
    expect(peak(frames.at(-1)!)).toBeGreaterThan(TYPING - BED);
    h.ambience.close();
  });

  it('waits for queued speech to drain before filling a pause', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(300);
    const before = h.write.mock.calls.length;

    await h.ambience.write(frameOf(3_000));
    await vi.advanceTimersByTimeAsync(220);
    expect(h.write.mock.calls.length).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.write.mock.calls.length).toBeGreaterThan(before + 1);
    h.ambience.close();
  });

  it('plays a pen cue for todo writes and a strike-through for clearing', async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(2_500);
    let count = h.write.mock.calls.length;
    h.ambience.handleToolActivity({
      type: 'tool-started',
      toolCallId: 'a',
      name: 'readMemory',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.maxPeakSince(count)).toBe(BED);

    count = h.write.mock.calls.length;
    h.ambience.handleToolActivity({
      type: 'tool-started',
      toolCallId: 'b',
      name: 'createTodo',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.maxPeakSince(count)).toBe(WRITING);

    count = h.write.mock.calls.length;
    h.ambience.handleToolActivity({
      type: 'tool-started',
      toolCallId: 'c',
      name: 'clearTodo',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.maxPeakSince(count)).toBe(STRIKE);
    h.ambience.close();
  });

  it('goes quiet while another agent is in the call and resumes after it leaves', async () => {
    const h = setup();
    const leaveFirst = h.ambience.addPeerAgent();
    const leaveSecond = h.ambience.addPeerAgent();
    await vi.advanceTimersByTimeAsync(200);
    h.write.mockClear();
    h.ambience.handleToolActivity(mcp('mcp-started'));
    h.ambience.handleToolActivity({
      type: 'tool-started',
      toolCallId: 'b',
      name: 'createTodo',
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.write).not.toHaveBeenCalled();

    leaveFirst();
    leaveFirst();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.write).not.toHaveBeenCalled();

    leaveSecond();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.write).toHaveBeenCalled();
    expect(h.lastPeak()).toBeGreaterThan(TYPING - BED);
    h.ambience.close();
  });

  it('keeps ambience failures out of the call and stops on close', async () => {
    const write = vi.fn(async (_frame: AudioFrame) => {
      throw new Error('transport closed');
    });
    const h = setup(write);
    await vi.advanceTimersByTimeAsync(500);
    expect(write).toHaveBeenCalled();

    await expect(h.ambience.write(frameOf(0))).rejects.toThrow(
      'transport closed',
    );
    h.ambience.close();
    write.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(write).not.toHaveBeenCalled();
    await h.ambience.write(frameOf(5)).catch(() => undefined);
    expect(peak(write.mock.calls[0]![0])).toBe(5);
  });
});

describe('isCallAmbienceEnabled', () => {
  it('is on unless KLEX_VOICE_AMBIENCE turns it off', () => {
    expect(isCallAmbienceEnabled({})).toBe(true);
    expect(isCallAmbienceEnabled({ KLEX_VOICE_AMBIENCE: '1' })).toBe(true);
    for (const value of ['0', 'false', 'OFF', ' off '])
      expect(isCallAmbienceEnabled({ KLEX_VOICE_AMBIENCE: value })).toBe(false);
  });
});
