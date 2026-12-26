import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import ffmpegStaticPath from 'ffmpeg-static';

import { loadSharp } from '@/shared-utilities';

/**
 * Every still is letterboxed into one fixed canvas so the track keeps one
 * resolution, and 1280x720 stays within H.264 level 3.1, the profile the
 * WebRTC offer advertises. Composites are at most 1024px wide.
 */
export const GPT_LIVE_VIDEO_WIDTH = 1280;
export const GPT_LIVE_VIDEO_HEIGHT = 720;
const FRAME_BYTES = GPT_LIVE_VIDEO_WIDTH * GPT_LIVE_VIDEO_HEIGHT * 3;
const ENCODE_TIMEOUT_MS = 5_000;
const MAX_TAG_BYTES = 8 * 1024 * 1024;

/** One H.264 access unit as length-prefixed (4-byte) NAL units. */
export interface H264AccessUnit {
  readonly data: Buffer;
  /** SPS and PPS NAL units from the most recent sequence header. */
  readonly parameterSets: readonly Buffer[];
}

export interface H264Encoder {
  /** Encodes one JPEG as an intra-only access unit. One call at a time. */
  encode(jpeg: Uint8Array): Promise<H264AccessUnit>;
  close(): void;
}

export type H264EncoderFactory = () => H264Encoder;

const FFMPEG_ARGS = [
  '-hide_banner',
  '-loglevel',
  'error',
  '-f',
  'rawvideo',
  '-pix_fmt',
  'rgb24',
  '-s',
  `${GPT_LIVE_VIDEO_WIDTH}x${GPT_LIVE_VIDEO_HEIGHT}`,
  '-framerate',
  '1',
  '-i',
  'pipe:0',
  '-an',
  '-vf',
  'format=yuv420p',
  '-c:v',
  'libx264',
  '-profile:v',
  'baseline',
  '-level:v',
  '3.1',
  '-preset',
  'ultrafast',
  '-tune',
  'zerolatency',
  '-bf',
  '0',
  '-f',
  'flv',
  'pipe:1',
];

/**
 * libx264 through the bundled ffmpeg, one short process per frame. A
 * long-lived ffmpeg 7 holds each frame until the next one arrives, which at
 * one frame a second or less would show the model a stale picture; a run
 * per frame flushes at once and takes about 20 ms. Every frame is therefore
 * an IDR frame with its own parameter sets, so a lost packet never corrupts
 * later frames and no keyframe requests are needed.
 */
class FfmpegH264Encoder implements H264Encoder {
  private process: ChildProcessByStdio<Writable, Readable, null> | undefined;
  private closed = false;

  async encode(jpeg: Uint8Array): Promise<H264AccessUnit> {
    if (this.closed) throw new Error('H.264 encoder is closed');
    if (this.process) throw new Error('H.264 encoder is busy');
    const sharp = loadSharp();
    if (!sharp) throw new Error('sharp is unavailable');
    if (!ffmpegStaticPath) throw new Error('ffmpeg-static is unavailable');
    const rgb = await sharp(jpeg)
      .resize(GPT_LIVE_VIDEO_WIDTH, GPT_LIVE_VIDEO_HEIGHT, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0 },
      })
      .removeAlpha()
      .raw()
      .toBuffer();
    if (rgb.byteLength !== FRAME_BYTES)
      throw new Error('Unexpected raw frame size');
    if (this.closed) throw new Error('H.264 encoder is closed');
    const child = spawn(ffmpegStaticPath, FFMPEG_ARGS, {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.process = child;
    const parser = new FlvVideoParser();
    const units: H264AccessUnit[] = [];
    try {
      return await new Promise<H264AccessUnit>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('H.264 encode timed out'));
        }, ENCODE_TIMEOUT_MS);
        child.stdout.on('data', (chunk: Buffer) => {
          try {
            units.push(...parser.push(chunk));
          } catch (error) {
            child.kill('SIGKILL');
            reject(error);
          }
        });
        child.stdin.on('error', () => undefined);
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          const unit = units[0];
          if (code === 0 && unit) resolve(unit);
          else
            reject(
              new Error(
                this.closed
                  ? 'H.264 encoder is closed'
                  : `ffmpeg exited with code ${code ?? 'null'} and ${units.length} frames`,
              ),
            );
        });
        child.stdin.end(rgb);
      });
    } finally {
      this.process = undefined;
    }
  }

  close(): void {
    this.closed = true;
    this.process?.kill('SIGKILL');
  }
}

/**
 * Minimal FLV demuxer for ffmpeg's AVC output: skips the file header and
 * non-video tags, keeps SPS/PPS from AVC sequence headers and returns NALU
 * tags as access units.
 */
export class FlvVideoParser {
  private buffer: Buffer = Buffer.alloc(0);
  private headerSkipped = false;
  private parameterSets: Buffer[] = [];

  push(chunk: Buffer): H264AccessUnit[] {
    this.buffer =
      this.buffer.byteLength === 0
        ? chunk
        : Buffer.concat([this.buffer, chunk]);
    const units: H264AccessUnit[] = [];
    if (!this.headerSkipped) {
      if (this.buffer.byteLength < 9) return units;
      if (this.buffer.toString('latin1', 0, 3) !== 'FLV')
        throw new Error('Invalid FLV header');
      const headerSize = this.buffer.readUInt32BE(5);
      // Header plus PreviousTagSize0.
      if (this.buffer.byteLength < headerSize + 4) return units;
      this.buffer = this.buffer.subarray(headerSize + 4);
      this.headerSkipped = true;
    }
    for (;;) {
      if (this.buffer.byteLength < 11) break;
      const type = this.buffer.readUInt8(0) & 0x1f;
      const size = this.buffer.readUIntBE(1, 3);
      if (size > MAX_TAG_BYTES) throw new Error('FLV tag too large');
      if (this.buffer.byteLength < 11 + size + 4) break;
      const body = this.buffer.subarray(11, 11 + size);
      this.buffer = this.buffer.subarray(11 + size + 4);
      if (type !== 9 || body.byteLength < 5) continue;
      if ((body.readUInt8(0) & 0x0f) !== 7) continue;
      const packetType = body.readUInt8(1);
      const payload = Buffer.from(body.subarray(5));
      if (packetType === 0) this.parameterSets = parseAvcC(payload);
      else if (packetType === 1 && payload.byteLength > 0)
        units.push({ data: payload, parameterSets: this.parameterSets });
    }
    return units;
  }
}

function parseAvcC(record: Buffer): Buffer[] {
  if (record.byteLength < 7 || record.readUInt8(0) !== 1)
    throw new Error('Invalid AVC decoder configuration');
  if ((record.readUInt8(4) & 0x03) !== 3)
    throw new Error('Unsupported AVC NAL length size');
  const sets: Buffer[] = [];
  let offset = 5;
  const read = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      if (offset + 2 > record.byteLength) throw new Error('Truncated avcC');
      const length = record.readUInt16BE(offset);
      offset += 2;
      if (offset + length > record.byteLength)
        throw new Error('Truncated avcC');
      sets.push(Buffer.from(record.subarray(offset, offset + length)));
      offset += length;
    }
  };
  read(record.readUInt8(offset++) & 0x1f);
  if (offset >= record.byteLength) throw new Error('Truncated avcC');
  read(record.readUInt8(offset++));
  return sets;
}

export const createFfmpegH264Encoder: H264EncoderFactory = () =>
  new FfmpegH264Encoder();
