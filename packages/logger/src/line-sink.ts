import { fstatSync, write as fsWrite, writeSync as fsWriteSync } from 'node:fs';

/** Destination for finished log lines (without a trailing newline). */
export interface LineSink {
  /** Queues one line. Returns false when the line was dropped. */
  write(line: string): boolean;
  /**
   * Resolves once every queued line is written, or after `timeoutMs` so a
   * stalled consumer cannot hold shutdown.
   */
  flush(timeoutMs?: number): Promise<void>;
}

export interface LineSinkStats {
  /** Lines handed to the file descriptor. */
  written: number;
  /** Lines discarded because the buffer was full or the write failed. */
  dropped: number;
  /** Bytes waiting in the buffer, excluding the write in flight. */
  bufferedBytes: number;
}

export interface AsyncLineSink extends LineSink {
  stats(): LineSinkStats;
}

type WriteCallback = (
  error: NodeJS.ErrnoException | null,
  bytesWritten: number,
) => void;

export interface AsyncLineSinkOptions {
  /** Default: 1 (stdout). */
  fd?: number;
  /** Name used in the drop notice and write-error warning. Default: `stdout`. */
  name?: string;
  /** Queued bytes beyond this are dropped instead of buffered. Default: 1 MiB. */
  maxBufferedBytes?: number;
  /** Upper bound for one write. Default: 64 KiB. */
  maxBatchBytes?: number;
  /** Delay before retrying after `EAGAIN` on a non-blocking descriptor. */
  retryDelayMs?: number;
  /** Called once per distinct error code. Default: `process.emitWarning`. */
  onWriteError?: (error: NodeJS.ErrnoException) => void;
  /** Synchronously drains the buffer when the process exits. Default: false. */
  drainOnExit?: boolean;
  /**
   * Writes through this stream instead of `fs.write` on `fd`. Use it for
   * pipes and sockets, whose Node streams write without blocking.
   */
  stream?: NodeJS.WritableStream;
  write?: (fd: number, buffer: Buffer, callback: WriteCallback) => void;
  writeSync?: (fd: number, buffer: Buffer) => number;
  now?: () => Date;
}

interface Batch {
  text: string;
  /** Queued lines in `text`. */
  lines: number;
  /** Drops announced by the notice at the start of `text`. */
  reported: number;
}

const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const DEFAULT_MAX_BATCH_BYTES = 64 * 1024;
const DEFAULT_FLUSH_TIMEOUT_MS = 5_000;
/** The reader is gone for good; later writes cannot succeed. */
const TERMINAL_ERROR_CODES = new Set([
  'EPIPE',
  'EBADF',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
]);

function streamWriter(
  stream: NodeJS.WritableStream,
): (fd: number, buffer: Buffer, callback: WriteCallback) => void {
  // Write errors reach the write callback; without a listener the stream's
  // 'error' event would crash the process.
  stream.on('error', () => undefined);
  return (_fd, buffer, callback) => {
    try {
      stream.write(buffer, (error?: Error | null) =>
        error
          ? callback(error as NodeJS.ErrnoException, 0)
          : callback(null, buffer.length),
      );
    } catch (error) {
      callback(error as NodeJS.ErrnoException, 0);
    }
  };
}

/**
 * Bounded, non-blocking line writer.
 *
 * Unbounded console output either blocks the event loop (stdout redirected to
 * a file or a TTY is written synchronously) or, for pipes and sockets such as
 * journald's stream socket, buffers in memory without limit while the reader
 * is stalled. This sink keeps one write in flight at a time and buffers at
 * most `maxBufferedBytes` behind it. When the buffer is full, lines are
 * dropped and counted instead; the count is reported in a single line once
 * output resumes.
 *
 * Pipes and sockets are written through their Node stream (`stream`), whose
 * libuv writes never block. Other descriptors use `fs.write` on the libuv
 * threadpool, where a slow disk or terminal occupies at most one thread.
 */
export function createAsyncLineSink(
  options: AsyncLineSinkOptions = {},
): AsyncLineSink {
  const fd = options.fd ?? 1;
  const name = options.name ?? 'stdout';
  const maxBufferedBytes =
    options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  const retryDelayMs = options.retryDelayMs ?? 20;
  const writeFd =
    options.write ??
    (options.stream
      ? streamWriter(options.stream)
      : (target: number, buffer: Buffer, callback: WriteCallback) =>
          fsWrite(target, buffer, 0, buffer.length, null, callback));
  const writeFdSync =
    options.writeSync ??
    ((target: number, buffer: Buffer) => fsWriteSync(target, buffer));
  const now = options.now ?? (() => new Date());
  const onWriteError =
    options.onWriteError ??
    ((error: NodeJS.ErrnoException) =>
      process.emitWarning(
        `Log output to ${name} failed (${error.code ?? error.message}); log lines are being dropped`,
      ));

  const queue: string[] = [];
  let bufferedBytes = 0;
  let written = 0;
  let dropped = 0;
  let unreportedDrops = 0;
  let inFlight = false;
  let scheduled = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Unwritten bytes of the batch waiting for `retryTimer`. */
  let retryBuffer: Buffer | undefined;
  let closed = false;
  const warnedCodes = new Set<string>();
  let idleWaiters: Array<() => void> = [];

  const drop = (lines: number) => {
    dropped += lines;
    unreportedDrops += lines;
  };

  const reportError = (error: NodeJS.ErrnoException) => {
    const code = error.code ?? 'UNKNOWN';
    if (warnedCodes.has(code)) return;
    warnedCodes.add(code);
    try {
      onWriteError(error);
    } catch {
      // Reporting must never disrupt logging.
    }
  };

  const settleIdle = () => {
    if (inFlight || scheduled || retryTimer || queue.length > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const dropNotice = () => {
    const time = now();
    const hh = String(time.getHours()).padStart(2, '0');
    const mm = String(time.getMinutes()).padStart(2, '0');
    const ss = String(time.getSeconds()).padStart(2, '0');
    const count = unreportedDrops;
    unreportedDrops = 0;
    return `${hh}:${mm}:${ss}|logger: Dropped ${count} log ${count === 1 ? 'line' : 'lines'} because ${name} was blocked or failing\n`;
  };

  /** Takes queued lines up to `maxBatchBytes` (always at least one). */
  const takeBatch = (): Batch => {
    const reported = unreportedDrops;
    let text = reported > 0 ? dropNotice() : '';
    let bytes = Buffer.byteLength(text);
    let lines = 0;
    while (queue.length > 0) {
      const next = queue[0] as string;
      const nextBytes = Buffer.byteLength(next);
      if (lines > 0 && bytes + nextBytes > maxBatchBytes) break;
      queue.shift();
      bufferedBytes -= nextBytes;
      text += next;
      bytes += nextBytes;
      lines += 1;
    }
    return { text, lines, reported };
  };

  const writeBuffer = (buffer: Buffer, batch: Batch) => {
    inFlight = true;
    writeFd(fd, buffer, (error, bytesWritten) => {
      inFlight = false;
      if (error) {
        if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') {
          retryBuffer = buffer;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            retryBuffer = undefined;
            writeBuffer(buffer, batch);
          }, retryDelayMs);
          retryTimer.unref?.();
          return;
        }
        // The notice in this batch was lost too; report its drops next time.
        unreportedDrops += batch.reported;
        drop(batch.lines);
        reportError(error);
        if (TERMINAL_ERROR_CODES.has(error.code ?? '')) {
          closed = true;
          drop(queue.length);
          queue.length = 0;
          bufferedBytes = 0;
        }
        pump();
        return;
      }
      if (bytesWritten < buffer.length) {
        writeBuffer(buffer.subarray(bytesWritten), batch);
        return;
      }
      written += batch.lines;
      pump();
    });
  };

  function pump(): void {
    if (inFlight || retryTimer) return;
    if (closed || queue.length === 0) {
      settleIdle();
      return;
    }
    const batch = takeBatch();
    writeBuffer(Buffer.from(batch.text), batch);
  }

  const schedule = () => {
    if (scheduled || inFlight || retryTimer) return;
    scheduled = true;
    // A microtask keeps lines logged in one turn in one write and leaves a
    // synchronous `process.exit()` to the exit drain below.
    queueMicrotask(() => {
      scheduled = false;
      pump();
    });
  };

  if (options.drainOnExit) {
    process.once('exit', () => {
      // With a write in flight the consumer is stalled and order cannot be
      // kept; blocking the exit on it would hang shutdown.
      if (inFlight || closed) return;
      const pendingRetry = retryBuffer;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      retryBuffer = undefined;
      if (queue.length === 0 && !pendingRetry) return;
      const { text, lines } = takeBatchAll();
      let buffer = pendingRetry
        ? Buffer.concat([pendingRetry, Buffer.from(text)])
        : Buffer.from(text);
      if (options.stream) {
        // A stream write is attempted at once and queued, never awaited, so
        // an unread pipe cannot hold the exit.
        try {
          options.stream.write(buffer);
        } catch {
          // Best effort at exit.
        }
        return;
      }
      try {
        while (buffer.length > 0) {
          const count = writeFdSync(fd, buffer);
          if (!(count > 0)) break;
          buffer = buffer.subarray(count);
        }
        if (buffer.length === 0) written += lines;
      } catch {
        // Best effort at exit.
      }
    });
  }

  function takeBatchAll(): Batch {
    const reported = unreportedDrops;
    const text = (unreportedDrops > 0 ? dropNotice() : '') + queue.join('');
    const lines = queue.length;
    queue.length = 0;
    bufferedBytes = 0;
    return { text, lines, reported };
  }

  return {
    write(line) {
      if (closed) {
        drop(1);
        return false;
      }
      const text = `${line}\n`;
      const bytes = Buffer.byteLength(text);
      if (bufferedBytes + bytes > maxBufferedBytes) {
        drop(1);
        return false;
      }
      queue.push(text);
      bufferedBytes += bytes;
      schedule();
      return true;
    },
    flush(timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS) {
      pump();
      if (!inFlight && !scheduled && !retryTimer && queue.length === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, timeoutMs);
        timer.unref?.();
        function done() {
          clearTimeout(timer);
          idleWaiters = idleWaiters.filter((waiter) => waiter !== done);
          resolve();
        }
        idleWaiters.push(done);
      });
    },
    stats() {
      return { written, dropped, bufferedBytes };
    },
  };
}

let stdoutSink: AsyncLineSink | undefined;

function isPipeOrSocket(fd: number): boolean {
  try {
    const stats = fstatSync(fd);
    return stats.isFIFO() || stats.isSocket();
  } catch {
    return false;
  }
}

/** Process-wide stdout sink, so lines from separate loggers never interleave. */
export function getStdoutLineSink(): AsyncLineSink {
  stdoutSink ??= createAsyncLineSink({
    fd: 1,
    name: 'stdout',
    drainOnExit: true,
    // A blocked `fs.write` to a pipe would hold process exit, which joins the
    // threadpool; the stream's non-blocking write does not.
    stream: isPipeOrSocket(1) ? process.stdout : undefined,
  });
  return stdoutSink;
}
