import type { Span } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModuleLogger } from '@stagewise/logger';

import type { PcmAudioMixer, PcmAudioMixerStats } from '@/media-transport';
import {
  type RealtimeAudioSample,
  type RealtimeInterruption,
  setRealtimeAudioRecorder,
  setRealtimeInterruptionRecorder,
  setTelemetryActivityEnabled,
} from '@/telemetry-metrics';

import { monitorRealtimeAudio } from './audio-telemetry';

describe('realtime audio monitor', () => {
  let stalledMs = 0;
  let input: PcmAudioMixerStats;
  const samples: RealtimeAudioSample[] = [];
  const interruptions: RealtimeInterruption[] = [];
  const logger = { warn: vi.fn(), info: vi.fn() };
  const span = { addEvent: vi.fn() };
  const mixer = { stats: () => input } as unknown as PcmAudioMixer;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'performance',
        'Date',
      ],
    });
    vi.setSystemTime(new Date('2026-12-16T14:27:00.000Z'));
    stalledMs = 0;
    const fakeNow = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(
      () => fakeNow() + stalledMs,
    );
    input = { backlogMs: 0, trimmedSilenceMs: 0, droppedMs: 0 };
    samples.length = 0;
    interruptions.length = 0;
    logger.warn.mockClear();
    logger.info.mockClear();
    span.addEvent.mockClear();
    setTelemetryActivityEnabled(true);
    setRealtimeAudioRecorder((sample) => samples.push(sample));
    setRealtimeInterruptionRecorder((interruption) =>
      interruptions.push(interruption),
    );
  });

  afterEach(() => {
    setRealtimeAudioRecorder(null);
    setRealtimeInterruptionRecorder(null);
    setTelemetryActivityEnabled(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function start(outputBufferedMs?: () => number) {
    const call = Promise.withResolvers<void>();
    const monitor = monitorRealtimeAudio({
      provider: 'gemini',
      mixer,
      outputBufferedMs,
      logger: logger as unknown as ModuleLogger,
      span: span as unknown as Span,
      until: call.promise,
    });
    return { monitor, end: call.resolve };
  }

  it('reports each event-loop stall over 250 ms with its start time', async () => {
    const { end } = start();
    await vi.advanceTimersByTimeAsync(500);
    stalledMs = 200;
    await vi.advanceTimersByTimeAsync(100);
    expect(logger.warn).not.toHaveBeenCalled();

    input = { backlogMs: 640, trimmedSilenceMs: 0, droppedMs: 0 };
    stalledMs += 640;
    await vi.advanceTimersByTimeAsync(50);

    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      {
        provider: 'gemini',
        stallMs: 640,
        stallStartedAt: new Date(Date.now() - 640).toISOString(),
        inputBacklogMs: 640,
      },
      'Realtime call event loop stalled',
    );
    expect(span.addEvent).toHaveBeenCalledWith(
      'realtime.event_loop_stall',
      { 'klex.realtime.stall.duration_ms': 640 },
      Date.now() - 640,
    );
    end();
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.info).toHaveBeenLastCalledWith(
      expect.objectContaining({ stalls: 1, stallMs: 640, maxStallMs: 640 }),
      'Realtime call audio summary',
    );
  });

  it('records trimmed and dropped caller audio as timestamped events', async () => {
    const { end } = start();
    input = { backlogMs: 2_100, trimmedSilenceMs: 240, droppedMs: 0 };
    await vi.advanceTimersByTimeAsync(1_000);
    input = { backlogMs: 10_000, trimmedSilenceMs: 240, droppedMs: 60 };
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(
      samples.map(({ inputTrimmedMs, inputDroppedMs }) => [
        inputTrimmedMs,
        inputDroppedMs,
      ]),
    ).toEqual([
      [240, 0],
      [0, 60],
      [0, 0],
    ]);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ inputTrimmedSilenceMs: 240 }),
      'Realtime caller silence trimmed',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ inputDroppedMs: 60 }),
      'Realtime caller audio dropped',
    );
    expect(span.addEvent).toHaveBeenCalledTimes(2);
    end();
  });

  it('samples output buffered audio and records interruptions', async () => {
    let bufferedMs = 1_320;
    const { monitor, end } = start(() => bufferedMs);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(samples.at(-1)?.outputBufferedMs).toBe(1_320);

    monitor.recordInterruption(1_319.6);
    bufferedMs = 0;
    expect(interruptions).toEqual([{ provider: 'gemini', discardedMs: 1_320 }]);
    expect(span.addEvent).toHaveBeenCalledWith('realtime.interrupted', {
      'klex.realtime.audio.discarded_ms': 1_320,
    });
    end();
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.info).toHaveBeenLastCalledWith(
      expect.objectContaining({ interruptions: 1, outputDiscardedMs: 1_320 }),
      'Realtime call audio summary',
    );
    monitor.recordInterruption(100);
    expect(interruptions).toHaveLength(1);
  });
});
