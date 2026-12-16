import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from './index';
import { type AsyncLineSinkOptions, createAsyncLineSink } from './line-sink';

type WriteCallback = (
  error: NodeJS.ErrnoException | null,
  bytesWritten: number,
) => void;

/** A file descriptor whose writes complete only when the test says so. */
function controlledFd() {
  const pending: Array<{ text: string; callback: WriteCallback }> = [];
  const output: string[] = [];
  const write: NonNullable<AsyncLineSinkOptions['write']> = (
    _fd,
    buffer,
    callback,
  ) => {
    pending.push({ text: buffer.toString(), callback });
  };
  return {
    write,
    output,
    pending,
    /** Completes the oldest write, optionally accepting only part of it. */
    complete(bytes?: number) {
      const next = pending.shift();
      if (!next) throw new Error('no write in flight');
      const length = bytes ?? Buffer.byteLength(next.text);
      output.push(Buffer.from(next.text).subarray(0, length).toString());
      next.callback(null, length);
    },
    fail(code: string) {
      const next = pending.shift();
      if (!next) throw new Error('no write in flight');
      next.callback(
        Object.assign(new Error(code), { code }) as NodeJS.ErrnoException,
        0,
      );
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const now = () => new Date(2026, 11, 16, 15, 27, 44);

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe('createAsyncLineSink', () => {
  it('writes queued lines in order, one write in flight at a time', async () => {
    const fd = controlledFd();
    const sink = createAsyncLineSink({ write: fd.write, now });

    sink.write('one');
    sink.write('two');
    expect(fd.pending).toHaveLength(0);
    await tick();
    expect(fd.pending).toHaveLength(1);

    sink.write('three');
    await tick();
    expect(fd.pending).toHaveLength(1);
    fd.complete();
    expect(fd.pending).toHaveLength(1);
    fd.complete();

    expect(fd.output.join('')).toBe('one\ntwo\nthree\n');
    expect(sink.stats()).toEqual({ written: 3, dropped: 0, bufferedBytes: 0 });
  });

  it('never waits for a stalled consumer and counts the lines it drops', async () => {
    const fd = controlledFd();
    const sink = createAsyncLineSink({
      write: fd.write,
      maxBufferedBytes: 20,
      now,
    });

    sink.write('first');
    await tick();
    // `first` is in flight and the consumer is not reading.
    const accepted = Array.from({ length: 10 }, (_, index) =>
      sink.write(`line-${index}`),
    );

    expect(accepted.filter(Boolean)).toHaveLength(2);
    expect(sink.stats()).toMatchObject({ dropped: 8, bufferedBytes: 14 });

    fd.complete();
    fd.complete();
    expect(fd.output.join('')).toBe(
      'first\n' +
        '15:27:44|logger: Dropped 8 log lines because stdout was blocked or failing\n' +
        'line-0\nline-1\n',
    );
    expect(sink.stats()).toEqual({ written: 3, dropped: 8, bufferedBytes: 0 });
  });

  it('resumes a partial write without losing or repeating bytes', async () => {
    const fd = controlledFd();
    const sink = createAsyncLineSink({ write: fd.write, now });

    sink.write('hello world');
    await tick();
    fd.complete(4);
    fd.complete();

    expect(fd.output.join('')).toBe('hello world\n');
    expect(sink.stats().written).toBe(1);
  });

  it('retries EAGAIN without dropping', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const fd = controlledFd();
    const sink = createAsyncLineSink({
      write: fd.write,
      retryDelayMs: 5,
      now,
    });

    sink.write('line');
    await Promise.resolve();
    fd.fail('EAGAIN');
    expect(fd.pending).toHaveLength(0);
    vi.advanceTimersByTime(5);
    fd.complete();

    expect(fd.output.join('')).toBe('line\n');
    expect(sink.stats()).toMatchObject({ written: 1, dropped: 0 });
  });

  it('warns once per error code instead of once per line', async () => {
    const fd = controlledFd();
    const onWriteError = vi.fn();
    const sink = createAsyncLineSink({ write: fd.write, onWriteError, now });

    for (let index = 0; index < 3; index += 1) {
      sink.write(`line-${index}`);
      await tick();
      fd.fail('ENOSPC');
    }
    sink.write('recovered');
    await tick();
    fd.complete();

    expect(onWriteError).toHaveBeenCalledOnce();
    expect(onWriteError.mock.calls[0]?.[0]).toMatchObject({ code: 'ENOSPC' });
    expect(fd.output.join('')).toBe(
      '15:27:44|logger: Dropped 3 log lines because stdout was blocked or failing\n' +
        'recovered\n',
    );
    expect(sink.stats()).toMatchObject({ written: 1, dropped: 3 });
  });

  it('stops writing after EPIPE and drops later lines cheaply', async () => {
    const fd = controlledFd();
    const onWriteError = vi.fn();
    const sink = createAsyncLineSink({ write: fd.write, onWriteError, now });

    sink.write('first');
    await tick();
    sink.write('queued');
    fd.fail('EPIPE');

    expect(sink.write('after')).toBe(false);
    await tick();
    expect(fd.pending).toHaveLength(0);
    expect(onWriteError).toHaveBeenCalledOnce();
    expect(sink.stats()).toMatchObject({ written: 0, dropped: 3 });
    await expect(sink.flush()).resolves.toBeUndefined();
  });

  it('flush waits for queued lines', async () => {
    const fd = controlledFd();
    const sink = createAsyncLineSink({ write: fd.write, now });

    sink.write('a');
    sink.write('b');
    let flushed = false;
    const flush = sink.flush().then(() => {
      flushed = true;
    });
    await tick();
    expect(flushed).toBe(false);
    fd.complete();
    await flush;

    expect(flushed).toBe(true);
    expect(fd.output.join('')).toBe('a\nb\n');
  });

  it('flush gives up after its timeout when the consumer is stalled', async () => {
    const fd = controlledFd();
    const sink = createAsyncLineSink({ write: fd.write, now });

    sink.write('stuck');
    await expect(sink.flush(10)).resolves.toBeUndefined();
    expect(fd.pending).toHaveLength(1);
  });

  it('writes through a stream one batch at a time and survives its errors', async () => {
    const callbacks: Array<(error?: Error | null) => void> = [];
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callbacks.push(callback);
      },
    });
    const onWriteError = vi.fn();
    const sink = createAsyncLineSink({ stream, onWriteError, now });

    sink.write('a');
    await tick();
    sink.write('b');
    await tick();
    expect(chunks).toEqual(['a\n']);

    callbacks.shift()?.();
    await tick();
    expect(chunks).toEqual(['a\n', 'b\n']);

    callbacks.shift()?.(
      Object.assign(new Error('EPIPE'), { code: 'EPIPE' }) as Error,
    );
    await tick();
    expect(onWriteError).toHaveBeenCalledOnce();
    expect(sink.write('c')).toBe(false);
    expect(sink.stats()).toMatchObject({ written: 1, dropped: 2 });
  });

  it('appends to a real file descriptor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'klex-line-sink-'));
    directories.push(directory);
    const path = join(directory, 'out.log');
    const target = openSync(path, 'a');
    try {
      const sink = createAsyncLineSink({ fd: target, maxBatchBytes: 16 });
      for (let index = 0; index < 100; index += 1) sink.write(`line ${index}`);
      await sink.flush();
      expect(readFileSync(path, 'utf8')).toBe(
        Array.from({ length: 100 }, (_, index) => `line ${index}\n`).join(''),
      );
    } finally {
      closeSync(target);
    }
  });

  it('keeps the event loop responsive when nobody reads stdout', async () => {
    const sinkUrl = new URL('./line-sink.ts', import.meta.url).href;
    const script = `
      import { getStdoutLineSink } from ${JSON.stringify(sinkUrl)};
      const sink = getStdoutLineSink();
      const line = 'x'.repeat(1024);
      const started = performance.now();
      for (let index = 0; index < 4096; index += 1) sink.write(line);
      const logMs = performance.now() - started;
      const timerStarted = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const timerMs = performance.now() - timerStarted;
      process.stderr.write(JSON.stringify({ logMs, timerMs, ...sink.stats() }));
      process.exit(0);
    `;
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--eval', script],
      {
        cwd: fileURLToPath(new URL('.', import.meta.url)),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    // 4 MiB of output into a pipe nobody drains: the sink must neither block
    // the child nor hold its exit.
    child.stdout.pause();
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const [code] = await Promise.all([
      new Promise<number | null>((resolve) => child.on('exit', resolve)),
      new Promise<void>((resolve) => child.stderr.on('end', resolve)),
    ]);
    child.stdout.destroy();

    expect(code).toBe(0);
    const result = JSON.parse(stderr) as {
      logMs: number;
      timerMs: number;
      dropped: number;
      bufferedBytes: number;
    };
    expect(result.dropped).toBeGreaterThan(0);
    expect(result.bufferedBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(result.logMs).toBeLessThan(1_000);
    expect(result.timerMs).toBeLessThan(1_000);
  }, 20_000);
});

describe('createLogger console output', () => {
  function captureSink() {
    const lines: string[] = [];
    const flush = vi.fn(async () => undefined);
    return {
      lines,
      flush,
      consoleSink: {
        write: (line: string) => {
          lines.push(line);
          return true;
        },
        flush,
      },
    };
  }

  it('routes compact lines through the sink and flushes it', async () => {
    const { lines, flush, consoleSink } = captureSink();
    const logger = createLogger({ name: 'klex', verbose: false, consoleSink });

    logger.info('Ready');
    logger.debug('Hidden');
    await logger.flush();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\d\d:\d\d:\d\d\|\S*klex\S*: Ready$/);
    expect(flush).toHaveBeenCalled();
  });

  it('routes pretty lines through the sink and flushes it on dispose', async () => {
    const { lines, flush, consoleSink } = captureSink();
    const logger = createLogger({ name: 'klex', verbose: true, consoleSink });

    logger.warn('Careful');
    await logger[Symbol.asyncDispose]();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Careful');
    expect(lines[0]).toContain('WARN');
    expect(flush).toHaveBeenCalled();
  });

  it('routes JSON lines through the sink', () => {
    const { lines, consoleSink } = captureSink();
    const logger = createLogger({ name: 'klex', type: 'json', consoleSink });

    logger.info({ count: 2 }, 'Ready');

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ count: 2 });
  });

  it('writes nothing when console output is off', () => {
    const { lines, consoleSink } = captureSink();
    const logger = createLogger({
      name: 'klex',
      console: false,
      verbose: false,
      consoleSink,
    });

    logger.error('Quiet');

    expect(lines).toEqual([]);
  });
});
