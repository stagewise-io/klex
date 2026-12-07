import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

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
      oversized: (bytes) => ({ oversized: bytes }),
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
  });

  it('reads nothing when no file exists yet', async () => {
    const { log } = await file(100);
    expect(await readAll(log)).toEqual([]);
  });
});
