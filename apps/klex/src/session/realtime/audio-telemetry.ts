import type { PcmAudioMixer, PcmAudioPlayoutBuffer } from '@/media-transport';
import {
  type RealtimeAudioProvider,
  recordRealtimeAudio,
} from '@/telemetry-metrics';

const SAMPLE_INTERVAL_MS = 1_000;
const FRAME_DURATION_MS = 20;

/** Samples a call's audio path once a second until `until` settles. */
export function monitorRealtimeAudio(options: {
  readonly provider: RealtimeAudioProvider;
  readonly mixer: PcmAudioMixer;
  readonly playout?: PcmAudioPlayoutBuffer;
  readonly until: Promise<unknown>;
  readonly intervalMs?: number;
}): void {
  const { provider, mixer, playout } = options;
  let droppedMs = 0;
  let trimmedFrames = 0;
  let underruns = 0;
  const timer = setInterval(() => {
    const input = mixer.stats();
    const output = playout?.stats();
    recordRealtimeAudio({
      provider,
      inputBacklogMs: input.backlogMs,
      inputDroppedMs: input.droppedMs - droppedMs,
      outputBufferedMs: output?.bufferedDurationMs,
      outputTrimmedMs:
        output === undefined
          ? undefined
          : (output.trimmedSilenceCount - trimmedFrames) * FRAME_DURATION_MS,
      outputUnderruns:
        output === undefined ? undefined : output.underrunCount - underruns,
    });
    droppedMs = input.droppedMs;
    trimmedFrames = output?.trimmedSilenceCount ?? 0;
    underruns = output?.underrunCount ?? 0;
  }, options.intervalMs ?? SAMPLE_INTERVAL_MS);
  timer.unref();
  void options.until.then(
    () => clearInterval(timer),
    () => clearInterval(timer),
  );
}
