import { createReadStream } from 'node:fs';
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';

export interface RotatingJsonlOptions {
  /** Active file; the single rotated generation is `<name>.1.jsonl`. */
  path: string;
  /** Upper bound for each of the two generations. */
  maxBytes: number;
  /** Lines above this size are replaced with `oversized(bytes)`. */
  maxLineBytes: number;
  oversized: (bytes: number) => unknown;
  /** Unwritten lines beyond this are dropped instead of buffered; at least 1 MiB by default. */
  maxPendingBytes?: number;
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
  private chain: Promise<void> = Promise.resolve();
  private scheduled = false;
  private closed = false;

  constructor(private readonly options: RotatingJsonlOptions) {
    this.previousPath = rotatedPath(options.path);
    this.maxPendingBytes =
      options.maxPendingBytes ?? Math.max(options.maxBytes, 1024 * 1024);
  }

  /** Returns false when the line was dropped. */
  append(entry: unknown): boolean {
    if (this.closed) return false;
    let line = `${JSON.stringify(entry)}\n`;
    let bytes = Buffer.byteLength(line);
    if (bytes > this.options.maxLineBytes) {
      line = `${JSON.stringify(this.options.oversized(bytes))}\n`;
      bytes = Buffer.byteLength(line);
    }
    if (this.pendingBytes + bytes > this.maxPendingBytes) return false;
    this.pending.push(line);
    this.pendingBytes += bytes;
    if (this.scheduled) return true;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      void this.enqueue(() => this.drain());
    });
    return true;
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

  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.chain.then(task);
    this.chain = next.catch((error: unknown) => this.options.onError?.(error));
    return next;
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0) {
      const size = await this.currentSize();
      let batch = '';
      let batchBytes = 0;
      while (this.pending.length > 0) {
        const line = this.pending[0] as string;
        const bytes = Buffer.byteLength(line);
        if (size + batchBytes + bytes > this.options.maxBytes) break;
        batch += line;
        batchBytes += bytes;
        this.pending.shift();
        this.pendingBytes -= bytes;
      }
      if (batchBytes === 0 && size === 0) {
        // Unreachable while `maxLineBytes` fits; never rotate in a loop.
        const dropped = this.pending.shift() as string;
        this.pendingBytes -= Buffer.byteLength(dropped);
        continue;
      }
      if (batchBytes === 0) {
        await this.rotate();
        continue;
      }
      await appendFile(this.options.path, batch, { mode: 0o600 });
      this.size = size + batchBytes;
    }
  }

  private async currentSize(): Promise<number> {
    if (this.size !== null) return this.size;
    await mkdir(dirname(this.options.path), { recursive: true, mode: 0o700 });
    try {
      this.size = (await stat(this.options.path)).size;
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.size = 0;
    }
    return this.size;
  }

  private async rotate(): Promise<void> {
    try {
      await rename(this.options.path, this.previousPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    this.size = 0;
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

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}
