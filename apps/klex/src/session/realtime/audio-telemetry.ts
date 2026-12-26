import type { Span } from '@opentelemetry/api';

import type { ModuleLogger } from '@stagewise/logger';

import type { PcmAudioMixer, PcmAudioPlayoutBuffer } from '@/media-transport';
import {
  type RealtimeAudioProvider,
  recordRealtimeAudio,
  recordRealtimeInterruption,
} from '@/telemetry-metrics';

const SAMPLE_INTERVAL_MS = 1_000;
const FRAME_DURATION_MS = 20;
const STALL_CHECK_INTERVAL_MS = 50;
// Longer stalls than this are heard: they outlast the output lead and leave
// caller audio queued behind the mixer clock.
const STALL_THRESHOLD_MS = 250;

export interface RealtimeAudioMonitor {
  /** Records a provider interruption that discarded queued model audio. */
  recordInterruption(discardedMs: number): void;
}

/**
 * Samples a call's audio path once a second and reports event-loop stalls as
 * they happen, until `until` settles.
 */
export function monitorRealtimeAudio(options: {
  readonly provider: RealtimeAudioProvider;
  readonly mixer: PcmAudioMixer;
  readonly playout?: Pick<PcmAudioPlayoutBuffer, 'stats'>;
  /** Model audio queued for output, for adapters without a playout buffer. */
  readonly outputBufferedMs?: () => number;
  readonly logger?: ModuleLogger;
  readonly span?: Span;
  readonly until: Promise<unknown>;
  readonly intervalMs?: number;
}): RealtimeAudioMonitor {
  const { provider, mixer, playout, logger, span } = options;
  let trimmedMs = 0;
  let droppedMs = 0;
  let trimmedFrames = 0;
  let underruns = 0;
  const summary = {
    stalls: 0,
    stallMs: 0,
    maxStallMs: 0,
    interruptions: 0,
    outputDiscardedMs: 0,
  };
  let settled = false;

  const timer = setInterval(() => {
    const input = mixer.stats();
    const output = playout?.stats();
    const inputTrimmedMs = input.trimmedSilenceMs - trimmedMs;
    const inputDroppedMs = input.droppedMs - droppedMs;
    recordRealtimeAudio({
      provider,
      inputBacklogMs: input.backlogMs,
      inputTrimmedMs,
      inputDroppedMs,
      outputBufferedMs:
        output?.bufferedDurationMs ?? options.outputBufferedMs?.(),
      outputTrimmedMs:
        output === undefined
          ? undefined
          : (output.trimmedSilenceCount - trimmedFrames) * FRAME_DURATION_MS,
      outputUnderruns:
        output === undefined ? undefined : output.underrunCount - underruns,
    });
    if (inputTrimmedMs > 0 || inputDroppedMs > 0) {
      const fields = {
        provider,
        inputTrimmedSilenceMs: inputTrimmedMs,
        inputDroppedMs,
        inputBacklogMs: input.backlogMs,
      };
      span?.addEvent('realtime.input_discarded', {
        'klex.realtime.audio.trimmed_silence_ms': inputTrimmedMs,
        'klex.realtime.audio.dropped_ms': inputDroppedMs,
      });
      if (inputDroppedMs > 0)
        logger?.warn(fields, 'Realtime caller audio dropped');
      else logger?.info(fields, 'Realtime caller silence trimmed');
    }
    trimmedMs = input.trimmedSilenceMs;
    droppedMs = input.droppedMs;
    trimmedFrames = output?.trimmedSilenceCount ?? 0;
    underruns = output?.underrunCount ?? 0;
  }, options.intervalMs ?? SAMPLE_INTERVAL_MS);
  timer.unref();

  let stallCheckDueAt = performance.now() + STALL_CHECK_INTERVAL_MS;
  const watchdog = setInterval(() => {
    const now = performance.now();
    const stallMs = Math.round(now - stallCheckDueAt);
    stallCheckDueAt = now + STALL_CHECK_INTERVAL_MS;
    if (stallMs < STALL_THRESHOLD_MS) return;
    summary.stalls += 1;
    summary.stallMs += stallMs;
    summary.maxStallMs = Math.max(summary.maxStallMs, stallMs);
    const startedAt = Date.now() - stallMs;
    span?.addEvent(
      'realtime.event_loop_stall',
      { 'klex.realtime.stall.duration_ms': stallMs },
      startedAt,
    );
    logger?.warn(
      {
        provider,
        stallMs,
        stallStartedAt: new Date(startedAt).toISOString(),
        inputBacklogMs: mixer.stats().backlogMs,
      },
      'Realtime call event loop stalled',
    );
  }, STALL_CHECK_INTERVAL_MS);
  watchdog.unref();

  const stop = () => {
    settled = true;
    clearInterval(timer);
    clearInterval(watchdog);
    const input = mixer.stats();
    logger?.info(
      {
        provider,
        ...summary,
        inputTrimmedSilenceMs: input.trimmedSilenceMs,
        inputDroppedMs: input.droppedMs,
      },
      'Realtime call audio summary',
    );
  };
  void options.until.then(stop, stop);

  return {
    recordInterruption(discardedMs) {
      if (settled) return;
      const rounded = Math.max(0, Math.round(discardedMs));
      summary.interruptions += 1;
      summary.outputDiscardedMs += rounded;
      recordRealtimeInterruption({ provider, discardedMs: rounded });
      span?.addEvent('realtime.interrupted', {
        'klex.realtime.audio.discarded_ms': rounded,
      });
      logger?.info(
        { provider, outputDiscardedMs: rounded },
        'Realtime model output interrupted',
      );
    },
  };
}
