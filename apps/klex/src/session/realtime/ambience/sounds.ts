import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

import ffmpegStaticPath from 'ffmpeg-static';

import packOpus from './sounds/ambience.opus';

export const AMBIENCE_SAMPLE_RATE_HZ = 48_000;
/** Active-speech RMS every stored clip is normalized to, in dBFS. */
export const AMBIENCE_STORED_LEVEL_DB = -36;

export interface AmbienceSounds {
  /** Seamless loop, played for the whole call. */
  readonly roomTone: Int16Array;
  /** Typing phrases, chained with pauses while MCP calls run. */
  readonly typing: readonly Int16Array[];
  readonly writing: readonly Int16Array[];
  readonly strike: readonly Int16Array[];
  readonly click: readonly Int16Array[];
}

type Span = readonly [start: number, length: number];

/** Sample spans of each clip inside `ambience.opus`, decoded at 48 kHz. */
const PACK_INDEX: Readonly<Record<keyof AmbienceSounds, readonly Span[]>> = {
  roomTone: [[5_760, 960_000]],
  typing: [
    [971_520, 75_840],
    [1_053_120, 95_280],
    [1_154_160, 36_960],
    [1_196_880, 65_040],
    [1_267_680, 31_440],
    [1_304_880, 116_160],
    [1_426_800, 42_480],
  ],
  writing: [
    [1_475_040, 124_800],
    [1_605_600, 162_240],
    [1_773_600, 151_719],
    [1_931_079, 68_880],
    [2_005_719, 61_920],
  ],
  strike: [
    [2_073_399, 31_108],
    [2_110_267, 47_369],
    [2_163_396, 73_004],
    [2_242_160, 43_212],
  ],
  click: [
    [2_291_132, 11_041],
    [2_307_933, 3_841],
    [2_317_534, 1_296],
  ],
};

const DECODE_TIMEOUT_MS = 15_000;

let loading: Promise<AmbienceSounds> | undefined;

/** Decodes the embedded clips once per process with the bundled ffmpeg. */
export function loadAmbienceSounds(): Promise<AmbienceSounds> {
  loading ??= decodePack().then(slicePack);
  loading.catch(() => {
    loading = undefined;
  });
  return loading;
}

export function slicePack(pack: Int16Array): AmbienceSounds {
  const clips = (spans: readonly Span[]) =>
    spans.map(([start, length]) => {
      if (start + length > pack.length)
        throw new Error('Ambience sound pack is shorter than its index');
      return pack.slice(start, start + length);
    });
  return Object.freeze({
    roomTone: clips(PACK_INDEX.roomTone)[0]!,
    typing: clips(PACK_INDEX.typing),
    writing: clips(PACK_INDEX.writing),
    strike: clips(PACK_INDEX.strike),
    click: clips(PACK_INDEX.click),
  });
}

function decodePack(): Promise<Int16Array> {
  const ffmpeg = ffmpegStaticPath;
  if (ffmpeg === null || !existsSync(ffmpeg))
    return Promise.reject(
      new Error(`ffmpeg binary not found at ${ffmpeg ?? '<none>'}`),
    );
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        ...['-v', 'error', '-f', 'ogg', '-i', 'pipe:0'],
        ...['-f', 's16le', '-acodec', 'pcm_s16le'],
        ...['-ar', String(AMBIENCE_SAMPLE_RATE_HZ), '-ac', '1', 'pipe:1'],
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], timeout: DECODE_TIMEOUT_MS },
    );
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    child.stdin.on('error', () => {
      // A failed decode reports through the exit code below.
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(
            `ffmpeg could not decode ambience sounds (${signal ?? `exit ${code}`}): ${stderr.trim()}`,
          ),
        );
        return;
      }
      const data = Buffer.concat(chunks);
      const samples = new Int16Array(Math.floor(data.byteLength / 2));
      for (let index = 0; index < samples.length; index += 1)
        samples[index] = data.readInt16LE(index * 2);
      resolve(samples);
    });
    child.stdin.end(packOpus);
  });
}
