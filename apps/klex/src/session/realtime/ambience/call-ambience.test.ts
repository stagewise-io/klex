import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AudioFrame } from '@/media-transport';

import { CallAmbience, isCallAmbienceEnabled } from './call-ambience';
import type { AmbienceSounds } from './sounds';

const constant = (value: number, length: number) =>
  new Int16Array(length).fill(value);

const sounds: AmbienceSounds = {
  keyboard: constant(10_000, 48_000),
  'mouse-click': constant(0, 480),
  'pen-writing': constant(10_000, 4_800),
  'pen-strike': constant(10_000, 960),
};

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

const mcp = (type: 'mcp-started' | 'mcp-ended') =>
  ({ type, toolCallId: 'call', namespace: 'linear', name: 'search' }) as const;

function setup(write = vi.fn(async (_frame: AudioFrame) => undefined)) {
  const ambience = new CallAmbience({
    write,
    sounds,
    random: () => 0,
    now: () => Date.now(),
  });
  return { ambience, write, frames: () => write.mock.calls.map(([f]) => f) };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('CallAmbience', () => {
  it('keeps a bursty provider call audible with paced keyboard-only frames during an MCP call', async () => {
    const h = setup();
    h.ambience.handleToolActivity(mcp('mcp-started'));

    await vi.advanceTimersByTimeAsync(180);
    expect(h.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    const frames = h.frames();
    expect(frames.length).toBeGreaterThanOrEqual(48);
    expect(frames.length).toBeLessThanOrEqual(53);
    expect(frames.at(-1)).toMatchObject({
      encoding: 'pcm-s16le',
      sampleRateHz: 48_000,
      channels: 1,
    });
    expect(peak(frames.at(-1)!)).toBe(2_000);

    h.ambience.handleToolActivity(mcp('mcp-ended'));
    await vi.advanceTimersByTimeAsync(1_000);
    const count = h.write.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.write.mock.calls.length).toBe(count);
    h.ambience.close();
  });

  it('stays silent for MCP calls shorter than the typing delay', async () => {
    const h = setup();
    h.ambience.handleToolActivity(mcp('mcp-started'));
    await vi.advanceTimersByTimeAsync(100);
    h.ambience.handleToolActivity(mcp('mcp-ended'));
    await vi.advanceTimersByTimeAsync(2_000);

    expect(h.write).not.toHaveBeenCalled();
  });

  it('ignores the end of an MCP call it never saw start', async () => {
    const h = setup();
    h.ambience.handleToolActivity(mcp('mcp-started'));
    h.ambience.handleToolActivity({
      type: 'mcp-ended',
      toolCallId: 'older',
      namespace: 'linear',
      name: 'search',
    });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(h.write).toHaveBeenCalled();
    expect(peak(h.frames().at(-1)!)).toBe(2_000);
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
    expect(peak(frames[0]!)).toBe(0);
    expect(peak(frames.at(-1)!)).toBe(2_000);
    h.ambience.close();
  });

  it('waits for queued speech to drain before filling a pause', async () => {
    const h = setup();
    h.ambience.handleToolActivity(mcp('mcp-started'));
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
    h.ambience.handleToolActivity({
      type: 'tool-started',
      toolCallId: 'a',
      name: 'readMemory',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.write).not.toHaveBeenCalled();

    h.ambience.handleToolActivity({
      type: 'tool-started',
      toolCallId: 'b',
      name: 'createTodo',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.frames().length).toBe(5);
    expect(peak(h.frames()[0]!)).toBe(1_300);

    h.write.mockClear();
    h.ambience.handleToolActivity({
      type: 'tool-started',
      toolCallId: 'c',
      name: 'clearTodo',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.frames().length).toBe(1);
    expect(peak(h.frames()[0]!)).toBe(2_200);
  });

  it('goes quiet while another agent is in the call and resumes after it leaves', async () => {
    const h = setup();
    const leaveFirst = h.ambience.addPeerAgent();
    const leaveSecond = h.ambience.addPeerAgent();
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
    expect(peak(h.frames().at(-1)!)).toBe(2_000);
    h.ambience.close();
  });

  it('keeps ambience failures out of the call and stops on close', async () => {
    const write = vi.fn(async (_frame: AudioFrame) => {
      throw new Error('transport closed');
    });
    const h = setup(write);
    h.ambience.handleToolActivity(mcp('mcp-started'));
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
