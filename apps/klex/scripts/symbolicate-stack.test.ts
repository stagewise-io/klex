import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { build } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';

import {
  displaySource,
  loadSourceMaps,
  symbolicate,
} from './symbolicate-stack';

const directory = mkdtempSync(join(tmpdir(), 'klex-symbolicate-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe('symbolicate-stack', () => {
  it('resolves a bundled stack and bot_issue frames to source lines', async () => {
    const source = join(directory, 'src', 'turn.ts');
    mkdirSync(join(directory, 'src'), { recursive: true });
    writeFileSync(
      source,
      [
        'export function runTurn(): never {',
        '  const reason: string = "boom";',
        '  throw new Error(reason);',
        '}',
        'try { runTurn(); } catch (error) { console.log((error as Error).stack); }',
        '',
      ].join('\n'),
    );
    await build({
      entryPoints: [source],
      bundle: true,
      outfile: join(directory, 'dist', 'main.mjs'),
      format: 'esm',
      platform: 'node',
      minify: true,
      keepNames: true,
      sourcemap: 'external',
      sourceRoot: '',
    });
    const stack = execFileSync(process.execPath, [
      join(directory, 'dist', 'main.mjs'),
    ]).toString();
    expect(stack).toMatch(/runTurn \(.*main\.mjs:1:\d+\)/);

    const maps = loadSourceMaps(join(directory, 'dist'));
    expect(symbolicate(stack, maps)).toMatch(/runTurn \(src\/turn\.ts:3:\d+\)/);

    const frame = /runTurn \((main\.mjs:\d+:\d+)\)/.exec(
      stack.replace(/[^\s(]*\//g, ''),
    )?.[1];
    const cause = JSON.stringify([
      {
        type: 'Error',
        frames: [`runTurn (${frame})`, 'other (unknown.js:1:1)'],
      },
    ]);
    expect(JSON.parse(symbolicate(cause, maps))[0].frames).toEqual([
      expect.stringMatching(/^runTurn \(src\/turn\.ts:3:\d+\)$/),
      'other (unknown.js:1:1)',
    ]);
  });

  it('maps the packaged worker name to the worker source map', () => {
    const map = {
      version: 3,
      sources: ['../src/worker.ts'],
      names: [],
      mappings: 'AAAA',
    };
    writeFileSync(
      join(directory, 'dist', 'javascript-sandbox-worker.js.map'),
      JSON.stringify(map),
    );
    const maps = loadSourceMaps(join(directory, 'dist'));
    expect(
      symbolicate('at run (/tmp/x/javascript-sandbox-worker.mjs:1:1)', maps),
    ).toBe('at run (src/worker.ts:1:1)');
  });

  it('maps frames named after the packaged executable to main.mjs', () => {
    const map = {
      version: 3,
      sources: ['../src/main.ts'],
      names: [],
      mappings: 'AAAA',
    };
    writeFileSync(join(directory, 'dist', 'main.mjs.map'), JSON.stringify(map));
    const maps = loadSourceMaps(join(directory, 'dist'));
    expect(
      symbolicate(
        'at a (klex:1:1) at b (file:///opt/klex/klex:1:1) at c (klex.exe:1:1) klex.issue.count:1:1',
        maps,
      ),
    ).toBe(
      'at a (src/main.ts:1:1) at b (src/main.ts:1:1) at c (src/main.ts:1:1) klex.issue.count:1:1',
    );
    expect(
      symbolicate(
        '    at d (C:\\Program Files\\klex\\klex.exe:1:1)\n    at /opt/klex/klex:1:1',
        maps,
      ),
    ).toBe('    at d (src/main.ts:1:1)\n    at src/main.ts:1:1');
  });

  it('shortens dependency and relative source paths', () => {
    expect(
      displaySource(
        '../../../node_modules/.pnpm/ai@5.0.0/node_modules/ai/dist/index.mjs',
      ),
    ).toBe('ai/dist/index.mjs');
    expect(displaySource('../src/session/chat/chat-session.ts')).toBe(
      'src/session/chat/chat-session.ts',
    );
  });
});
