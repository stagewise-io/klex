export function createFfmpegMock(segments?: {
  starts: number[];
  durations: number[];
}) {
  function parseWavDuration(bytes: number[]): number {
    if (bytes.length < 44) return 0;
    const buf = Buffer.from(bytes);
    if (buf.subarray(0, 4).toString('latin1') !== 'RIFF') return 0;
    const sampleRate = buf.readUInt32LE(24);
    const channels = buf.readUInt16LE(22);
    const dataSize = buf.readUInt32LE(40);
    const byteRate = sampleRate * channels * 2;
    return byteRate > 0 ? dataSize / byteRate : 0;
  }

  function createCommand(input: any) {
    return {
      toFormat() {
        return this;
      },
      audioBitrate() {
        return this;
      },
      audioFrequency() {
        return this;
      },
      audioChannels() {
        return this;
      },
      duration(seconds: number) {
        segments?.durations.push(seconds);
        return this;
      },
      setStartTime(seconds: number) {
        segments?.starts.push(seconds);
        return this;
      },
      on(_event: string, _handler: (err: Error) => void) {
        return this;
      },
      pipe(dest: any) {
        input.destroy();
        dest.write(Buffer.alloc(100, 0));
        dest.end();
        return dest;
      },
      ffprobe(callback: (err: Error | null, data?: any) => void) {
        let settled = false;
        const settle = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          fn();
        };
        const bytes: number[] = [];
        input.on('data', (chunk: any) => {
          if (typeof chunk === 'number') {
            bytes.push(chunk);
          } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
            for (const b of chunk) bytes.push(b);
          } else {
            bytes.push(Number(chunk));
          }
          if (bytes.length >= 44) {
            input.destroy();
            const header = String.fromCharCode(...bytes.slice(0, 4));
            if (header !== 'RIFF') {
              settle(() => callback(new Error('Invalid audio data')));
              return;
            }
            const duration = parseWavDuration(bytes);
            settle(() =>
              callback(null, {
                format: { duration },
                streams: [{ duration }],
              }),
            );
          }
        });
        input.on('end', () => {
          settle(() => {
            if (bytes.length < 44) {
              callback(new Error('Invalid audio data'));
            }
          });
        });
        input.on('error', (err: Error) => settle(() => callback(err)));
      },
      kill() {},
    };
  }

  const ffmpeg: any = (input: any) => createCommand(input);
  ffmpeg.setFfmpegPath = () => {};
  ffmpeg.setFfprobePath = () => {};

  return { default: ffmpeg };
}
