import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type AudioFrame,
  createPcmAudioPlayoutBuffer,
} from '@/media-transport';

import { GPT_LIVE_OUTPUT_PLAYOUT } from './gpt-live-session';

const DELTA_MS = 100;
const FRAMES_PER_DELTA = 5;
const SILENCE = 0;
const SPEECH = 10_000;
const SPEECH_END = 20_000;

function frame(value: number, sequence: number): AudioFrame {
  const samples = new Int16Array(960);
  samples.fill(value);
  return {
    encoding: 'pcm-s16le',
    sampleRateHz: 48_000,
    channels: 1,
    sequence,
    timestampUs: sequence * 20_000,
    data: new Uint8Array(samples.buffer),
  };
}

function firstSample(frame: AudioFrame): number {
  return new DataView(frame.data.buffer, frame.data.byteOffset).getInt16(
    0,
    true,
  );
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

/**
 * Feeds the buffer like gpt-live: one 100 ms delta per 100 ms of provider time,
 * silence included, delivered `lateness(delta)` ms late. Every 5 s carries a
 * 1.5 s reply. Returns how long each reply's first frame waited in the buffer
 * and how many silent frames were inserted inside replies.
 */
async function playGPTLiveStream(
  lateness: (delta: number) => number,
  deltas = 200,
) {
  vi.useFakeTimers();
  let insideReply = false;
  let insertedInsideReply = 0;
  const buffer = createPcmAudioPlayoutBuffer({
    ...GPT_LIVE_OUTPUT_PLAYOUT,
    onEvent: (event) => {
      if (event.type === 'frame' && event.silence && insideReply)
        insertedInsideReply += 1;
    },
  });
  const replyWrittenAt = new Map<number, number>();
  const waits: number[] = [];
  const consumer = (async () => {
    for await (const output of buffer.audioOutput) {
      const value = firstSample(output);
      const writtenAt = replyWrittenAt.get(value);
      if (writtenAt !== undefined) {
        waits.push(Date.now() - writtenAt);
        replyWrittenAt.delete(value);
        insideReply = true;
      }
      if (value === SPEECH_END) insideReply = false;
    }
  })();

  const startedAt = Date.now();
  let sequence = 0;
  for (let delta = 0; delta < deltas; delta += 1) {
    const due = delta * DELTA_MS + lateness(delta);
    const elapsed = Date.now() - startedAt;
    if (due > elapsed) await vi.advanceTimersByTimeAsync(due - elapsed);
    const phase = delta % 50;
    const speaking = phase >= 20 && phase < 35;
    for (let index = 0; index < FRAMES_PER_DELTA; index += 1) {
      let value = speaking ? SPEECH : SILENCE;
      if (speaking && phase === 20 && index === 0) {
        value = delta + 1;
        replyWrittenAt.set(value, Date.now());
      }
      if (phase === 34 && index === FRAMES_PER_DELTA - 1) value = SPEECH_END;
      await buffer.write(frame(value, sequence++));
    }
  }
  await vi.advanceTimersByTimeAsync(2_000);
  await buffer.close();
  await consumer;
  return { waits, insertedInsideReply, stats: buffer.stats() };
}

afterEach(() => vi.useRealTimers());

describe('GPT-Live output playout', () => {
  it('plays replies about one delta behind without gaps under jitter and spikes', async () => {
    const random = seeded(11);
    const lateness = Array.from(
      { length: 200 },
      (_, delta) => random() * 45 + (delta % 37 === 0 ? 150 : 0),
    );

    const { waits, insertedInsideReply } = await playGPTLiveStream(
      (delta) => lateness[delta] ?? 0,
    );

    expect(waits).toHaveLength(4);
    expect(insertedInsideReply).toBe(0);
    for (const wait of waits) expect(wait).toBeLessThanOrEqual(180);
  });

  it('trims back to the standing depth after a long provider hold', async () => {
    // Deltas 40–45 arrive together 600 ms late, then the stream resumes.
    const { waits, insertedInsideReply } = await playGPTLiveStream((delta) =>
      delta >= 40 && delta < 46 ? 600 - (delta - 40) * DELTA_MS : 0,
    );

    expect(waits).toHaveLength(4);
    expect(insertedInsideReply).toBe(0);
    for (const wait of waits.slice(1)) expect(wait).toBeLessThanOrEqual(180);
  });

  it('absorbs a slow provider clock in pauses instead of underrunning', async () => {
    // A sender 2000 ppm slow loses 300 ms over 150 s, more than the margin.
    const random = seeded(7);
    const { waits, insertedInsideReply, stats } = await playGPTLiveStream(
      (delta) => delta * DELTA_MS * 0.002 + random() * 30,
      1_500,
    );

    expect(waits).toHaveLength(30);
    expect(insertedInsideReply).toBe(0);
    expect(stats.underrunCount).toBe(0);
    expect(stats.insertedSilenceCount).toBeGreaterThan(0);
    for (const wait of waits) expect(wait).toBeLessThanOrEqual(180);
  });
});
