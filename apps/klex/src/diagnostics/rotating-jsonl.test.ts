import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const faults = vi.hoisted(() => ({ partialWrites: 0, failTruncate: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    appendFile: async (
      ...args: Parameters<typeof actual.appendFile>
    ): Promise<void> => {
      if (faults.partialWrites > 0 && typeof args[1] === 'string') {
        faults.partialWrites -= 1;
        await actual.appendFile(args[0], args[1].slice(0, args[1].length / 2));
        throw new Error('ENOSPC: no space left on device');
      }
      return actual.appendFile(...args);
    },
    truncate: async (
      ...args: Parameters<typeof actual.truncate>
    ): Promise<void> => {
      if (faults.failTruncate) throw new Error('EIO: i/o error');
      return actual.truncate(...args);
    },
  };
});

import { RotatingJsonlFile, rotatedPath } from './rotating-jsonl';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

async function file(maxBytes: number, maxLineBytes = maxBytes) {
  const directory = await mkdtemp(join(tmpdir(), 'klex-jsonl-'));
  directories.push(directory);
  const path = join(directory, 'nested', 'log.jsonl');
  return {
    directory: join(directory, 'nested'),
    path,
    log: new RotatingJsonlFile({
      path,
      maxBytes,
      maxLineBytes,
      maxPendingBytes: 1_000_000,
      oversized: (_entry, bytes) => ({ oversized: bytes }),
    }),
  };
}

async function readAll(log: RotatingJsonlFile): Promise<unknown[]> {
  return log.read(async (lines) => {
    const out: unknown[] = [];
    for await (const line of lines) out.push(JSON.parse(line));
    return out;
  });
}

describe('RotatingJsonlFile', () => {
  it('terminates a partial line left by an interrupted write', async () => {
    const { directory, path, log } = await file(10_000);
    await mkdir(directory, { recursive: true });
    await writeFile(path, '{"index":0}\n{"ind');
    log.append({ index: 1 });
    await log.flush();
    expect(await readFile(path, 'utf8')).toBe(
      '{"index":0}\n{"ind\n{"index":1}\n',
    );
  });

  it('keeps landed lines out of the retry even when the torn tail cannot be cut', async () => {
    const { path, log } = await file(10_000);
    faults.partialWrites = 1;
    faults.failTruncate = true;
    log.append({ index: 0 });
    log.append({ index: 1, pad: 'x'.repeat(40) });
    await log.flush().catch(() => undefined);
    faults.failTruncate = false;
    await log.flush();
    const text = await readFile(path, 'utf8');
    const lines = text.trim().split('\n');
    expect(lines.filter((line) => line === '{"index":0}')).toHaveLength(1);
    expect(lines.at(-1)).toBe(
      JSON.stringify({ index: 1, pad: 'x'.repeat(40) }),
    );
    expect(lines).toHaveLength(3);
  });

  it('cuts off a partially written batch so the retry does not duplicate it', async () => {
    const { log } = await file(10_000);
    log.append({ index: 0 });
    await log.flush();
    faults.partialWrites = 1;
    log.append({ index: 1 });
    log.append({ index: 2 });
    // The failure may land on a background drain or on this flush.
    await log.flush().catch(() => undefined);
    await log.flush();
    expect(faults.partialWrites).toBe(0);
    expect(await readAll(log)).toEqual([
      { index: 0 },
      { index: 1 },
      { index: 2 },
    ]);
  });

  it('keeps complete lines from a failed write and stops writing once closed', async () => {
    const { path, log } = await file(10_000);
    faults.partialWrites = 1;
    log.append({ index: 0 });
    log.append({ index: 1, pad: 'x'.repeat(40) });
    await log.close();
    const closed = await readFile(path, 'utf8');
    expect(closed.startsWith('{"index":0}\n')).toBe(true);
    expect(closed.split('{"index":0}')).toHaveLength(2);
    await new Promise((resolve) => setImmediate(resolve));
    await log.flush();
    expect(await readFile(path, 'utf8')).toBe(closed);
  });

  it('keeps lines whose write failed and rejects every flush until written', async () => {
    const { directory, path, log } = await file(10_000);
    await mkdir(path, { recursive: true });
    log.append({ index: 0 });
    await expect(log.flush()).rejects.toThrow();
    log.append({ index: 1 });
    await expect(log.flush()).rejects.toThrow();
    await rm(path, { recursive: true });
    await log.flush();
    expect(await readAll(log)).toEqual([{ index: 0 }, { index: 1 }]);
    expect(await readdir(directory)).toEqual(['log.jsonl']);
  });

  it('keeps one rotated generation, each under the cap', async () => {
    const { directory, path, log } = await file(1_000);
    for (let index = 0; index < 500; index += 1)
      log.append({ index, pad: 'x'.repeat(20) });
    await log.flush();
    expect((await readdir(directory)).sort()).toEqual([
      'log.1.jsonl',
      'log.jsonl',
    ]);
    expect((await stat(path)).size).toBeLessThanOrEqual(1_000);
    expect((await stat(rotatedPath(path))).size).toBeLessThanOrEqual(1_000);
    const entries = (await readAll(log)) as { index: number }[];
    const indexes = entries.map((entry) => entry.index);
    // Oldest lines were rotated out; the rest are complete and in order.
    expect(indexes.at(-1)).toBe(499);
    expect(indexes[0]).toBeGreaterThan(0);
    expect(indexes).toEqual(
      Array.from({ length: indexes.length }, (_, i) => (indexes[0] ?? 0) + i),
    );
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('continues an existing file and rotates it at the cap', async () => {
    const first = await file(200);
    first.log.append({ a: 'x'.repeat(150) });
    await first.log.close();
    const reopened = new RotatingJsonlFile({
      path: first.path,
      maxBytes: 200,
      maxLineBytes: 200,
      oversized: () => null,
    });
    reopened.append({ b: 'y'.repeat(150) });
    await reopened.flush();
    expect(await readFile(rotatedPath(first.path), 'utf8')).toContain('"a"');
    expect(await readFile(first.path, 'utf8')).toContain('"b"');
    expect(await readAll(reopened)).toHaveLength(2);
  });

  it('drops oversized lines whose replacement is missing or still too large', async () => {
    const { path } = await file(10_000);
    const log = new RotatingJsonlFile({
      path,
      maxBytes: 10_000,
      maxLineBytes: 100,
      oversized: (entry) =>
        (entry as { keep?: boolean }).keep ? { short: true } : 'x'.repeat(200),
    });
    expect(log.append({ pad: 'x'.repeat(200) })).toBe(false);
    expect(log.append({ keep: true, pad: 'x'.repeat(200) })).toBe(true);
    expect(await readAll(log)).toEqual([{ short: true }]);
    const dropping = new RotatingJsonlFile({
      path: `${path}.other`,
      maxBytes: 10_000,
      maxLineBytes: 100,
      oversized: () => undefined,
    });
    expect(dropping.append({ pad: 'x'.repeat(200) })).toBe(false);
  });

  it('replaces oversized lines and ignores appends after close', async () => {
    const { log } = await file(10_000, 100);
    log.append({ big: 'z'.repeat(500) });
    await log.close();
    log.append({ late: true });
    await log.flush();
    expect(await readAll(log)).toEqual([{ oversized: 511 }]);
  });

  it('drops appends beyond the pending budget instead of buffering them', async () => {
    const { path } = await file(1_000);
    const log = new RotatingJsonlFile({
      path,
      maxBytes: 1_000,
      maxLineBytes: 1_000,
      maxPendingBytes: 100,
      oversized: () => null,
    });
    for (let index = 0; index < 10; index += 1)
      log.append({ index, pad: 'x'.repeat(20) });
    await log.flush();
    expect(await readAll(log)).toHaveLength(2);
    expect(log.dropped).toBe(8);
  });

  it('records how many lines were dropped ahead of the next accepted line', async () => {
    const { path } = await file(1_000);
    const log = new RotatingJsonlFile({
      path,
      maxBytes: 1_000,
      maxLineBytes: 1_000,
      maxPendingBytes: 100,
      oversized: () => null,
      droppedNotice: (count) => ({ dropped: count }),
    });
    for (let index = 0; index < 5; index += 1)
      log.append({ index, pad: 'x'.repeat(20) });
    await log.flush();
    log.append({ index: 5 });
    await log.flush();
    expect(await readAll(log)).toEqual([
      { index: 0, pad: 'x'.repeat(20) },
      { index: 1, pad: 'x'.repeat(20) },
      { dropped: 3 },
      { index: 5 },
    ]);
  });

  it('reads nothing when no file exists yet', async () => {
    const { log } = await file(100);
    expect(await readAll(log)).toEqual([]);
  });
});
