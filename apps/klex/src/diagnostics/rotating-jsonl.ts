import { createReadStream } from 'node:fs';
import {
  appendFile,
  mkdir,
  open,
  rename,
  stat,
  truncate,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';

export interface RotatingJsonlOptions {
  /** Active file; the single rotated generation is `<name>.1.jsonl`. */
  path: string;
  /** Upper bound for each of the two generations. */
  maxBytes: number;
  /**
   * Lines above this size are replaced with `oversized(entry, bytes)`; the
   * line is dropped when that returns undefined or is still too large.
   */
  maxLineBytes: number;
  oversized: (entry: unknown, bytes: number) => unknown;
  /** Unwritten lines beyond this are dropped instead of buffered; at least 1 MiB by default. */
  maxPendingBytes?: number;
  /** Entry appended ahead of the next accepted line after `count` drops. */
  droppedNotice?: (count: number) => unknown;
  onError?: (error: unknown) => void;
}

export function rotatedPath(path: string): string {
  return path.replace(/(\.jsonl)?$/, '.1.jsonl');
}

/**
 * Append-only JSON Lines file with exactly one rotated generation, so it never
 * holds more than `2 × maxBytes`. Appends are buffered and written in order;
 * reads run between writes and see every line appended before them.
 */
export class RotatingJsonlFile {
  private readonly previousPath: string;
  private readonly maxPendingBytes: number;
  private pending: string[] = [];
  private pendingBytes = 0;
  private size: number | null = null;
  /** The active file ends in a partial line from an interrupted write. */
  private unterminated = false;
  private chain: Promise<void> = Promise.resolve();
  private scheduled = false;
  private closed = false;
  private droppedLines = 0;
  private unreportedDrops = 0;

  constructor(private readonly options: RotatingJsonlOptions) {
    this.previousPath = rotatedPath(options.path);
    this.maxPendingBytes =
      options.maxPendingBytes ?? Math.max(options.maxBytes, 1024 * 1024);
  }

  /** Returns false when the line was dropped. */
  append(entry: unknown): boolean {
    if (this.closed) return this.drop();
    let line = `${JSON.stringify(entry)}\n`;
    let bytes = Buffer.byteLength(line);
    if (bytes > this.options.maxLineBytes) {
      const replacement = this.options.oversized(entry, bytes);
      if (replacement === undefined) return this.drop();
      line = `${JSON.stringify(replacement)}\n`;
      bytes = Buffer.byteLength(line);
      if (bytes > this.options.maxLineBytes) return this.drop();
    }
    const notice =
      this.unreportedDrops > 0 && this.options.droppedNotice
        ? `${JSON.stringify(this.options.droppedNotice(this.unreportedDrops))}\n`
        : '';
    const noticeBytes = Buffer.byteLength(notice);
    if (this.pendingBytes + noticeBytes + bytes > this.maxPendingBytes)
      return this.drop();
    if (notice) {
      this.pending.push(notice);
      this.pendingBytes += noticeBytes;
    }
    this.unreportedDrops = 0;
    this.pending.push(line);
    this.pendingBytes += bytes;
    if (this.scheduled) return true;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      // Failures reach `onError` through the chain; callers see them on `flush`.
      this.enqueue(() => this.drain()).catch(() => undefined);
    });
    return true;
  }

  /** Lines discarded because they were too large, the buffer was full, or the file was closed. */
  get dropped(): number {
    return this.droppedLines;
  }

  private drop(): false {
    this.droppedLines += 1;
    this.unreportedDrops += 1;
    return false;
  }

  /** Resolves once every line appended so far is on disk. */
  flush(): Promise<void> {
    return this.enqueue(() => this.drain());
  }

  /** Reads both generations, oldest line first, without racing a rotation. */
  read<T>(consume: (lines: AsyncIterable<string>) => Promise<T>): Promise<T> {
    let result!: T;
    return this.enqueue(async () => {
      await this.drain();
      result = await consume(this.lines());
    }).then(() => result);
  }

  /** Best effort: lines that still cannot be written are reported to `onError` and dropped. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.flush().catch(() => undefined);
    await this.enqueue(async () => {
      this.droppedLines += this.pending.length;
      this.take(this.pending.length);
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.chain.then(task);
    this.chain = next.catch((error: unknown) => this.options.onError?.(error));
    return next;
  }

  /** Lines leave `pending` only once written, so a failed write is retried and `flush` keeps rejecting. */
  private async drain(): Promise<void> {
    while (this.pending.length > 0) {
      const size = await this.currentSize();
      if (this.pending.length === 0) break;
      let batch = this.unterminated ? '\n' : '';
      let batchBytes = Buffer.byteLength(batch);
      let count = 0;
      for (const line of this.pending) {
        const bytes = Buffer.byteLength(line);
        if (size + batchBytes + bytes > this.options.maxBytes) break;
        batch += line;
        batchBytes += bytes;
        count += 1;
      }
      if (count === 0 && size === 0) {
        // Unreachable while `maxLineBytes` fits; never rotate in a loop.
        this.take(1);
        continue;
      }
      if (count === 0) {
        await this.rotate();
        continue;
      }
      try {
        await appendFile(this.options.path, batch, { mode: 0o600 });
      } catch (error) {
        await this.keepLandedLines(size, count);
        throw error;
      }
      this.size = size + batchBytes;
      this.unterminated = false;
      this.take(count);
    }
  }

  /**
   * After a failed append, keeps the complete lines that reached the file and
   * cuts off a torn one, so the retry neither duplicates nor loses lines.
   */
  private async keepLandedLines(size: number, count: number): Promise<void> {
    this.size = null;
    const prefix = this.unterminated ? 1 : 0;
    let landed: number;
    try {
      landed = (await stat(this.options.path)).size - size - prefix;
    } catch {
      return;
    }
    let kept = 0;
    let keptBytes = 0;
    for (const line of this.pending.slice(0, count)) {
      const bytes = Buffer.byteLength(line);
      if (keptBytes + bytes > landed) break;
      kept += 1;
      keptBytes += bytes;
    }
    // Landed lines leave the queue even if the torn tail stays; the next
    // drain terminates it.
    this.take(kept);
    await truncate(
      this.options.path,
      kept > 0 ? size + prefix + keptBytes : size,
    ).catch(() => undefined);
  }

  private take(count: number): void {
    for (const line of this.pending.splice(0, count))
      this.pendingBytes -= Buffer.byteLength(line);
  }

  private async currentSize(): Promise<number> {
    if (this.size !== null) return this.size;
    await mkdir(dirname(this.options.path), { recursive: true, mode: 0o700 });
    let size = 0;
    try {
      size = (await stat(this.options.path)).size;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    this.unterminated =
      size > 0 && !(await endsWithNewline(this.options.path, size));
    this.size = size;
    return size;
  }

  private async rotate(): Promise<void> {
    try {
      await rename(this.options.path, this.previousPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    this.size = 0;
    this.unterminated = false;
  }

  private async *lines(): AsyncIterable<string> {
    for (const path of [this.previousPath, this.options.path]) {
      let stream: ReturnType<typeof createReadStream>;
      try {
        stream = createReadStream(path, { encoding: 'utf8' });
        await new Promise<void>((resolve, reject) => {
          stream.once('open', () => resolve());
          stream.once('error', reject);
        });
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of reader) if (line) yield line;
      } finally {
        reader.close();
        stream.destroy();
      }
    }
  }
}

async function endsWithNewline(path: string, size: number): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const { buffer } = await file.read(Buffer.alloc(1), 0, 1, size - 1);
    return buffer[0] === 0x0a;
  } finally {
    await file.close();
  }
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}
