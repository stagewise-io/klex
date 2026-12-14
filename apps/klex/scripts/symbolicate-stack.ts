/**
 * Resolves bundled klex stack frames to source file:line with a release's
 * source maps. Klex never ships its maps; each release attaches them as
 * `klex-<version>-<target>.sourcemaps.zip`.
 *
 *   pnpm --filter @stagewise/klex symbolicate-stack -- --version 0.4.0 < stack.txt
 *   pnpm --filter @stagewise/klex symbolicate-stack -- --maps dist issue.json
 *
 * Input is any text: a V8 stack, `klex.issue.cause` JSON or a termination-log
 * document. Every `main.mjs:L:C`, executable (`klex:L:C`) or
 * `javascript-sandbox-worker.js:L:C` frame is rewritten in place; everything
 * else passes through unchanged.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const BUNDLES = ['main.mjs', 'javascript-sandbox-worker.js'] as const;
// The packaged executable names its embedded `main.mjs` after itself (`klex`,
// `klex.exe`) and runs the worker as `javascript-sandbox-worker.mjs`. Only
// drive-letter paths may contain spaces (`C:\Program Files\…`); elsewhere a
// space ends the path, so `at /opt/klex/klex:1:1` keeps its `at`.
const FRAME_PATTERN =
  /(?<![\w.-])(?:[a-z]:\\[^\n"'(),]*\\|[^\s"'(),]*[\\/])?(main\.mjs|klex(?:\.exe)?|javascript-sandbox-worker\.m?js):(\d+):(\d+)/gi;

export type SourceMaps = ReadonlyMap<string, SourceMap>;

export function loadSourceMaps(directory: string): SourceMaps {
  const maps = new Map<string, SourceMap>();
  for (const bundle of BUNDLES) {
    const path = join(directory, `${bundle}.map`);
    if (existsSync(path))
      maps.set(bundle, new SourceMap(JSON.parse(readFileSync(path, 'utf8'))));
  }
  if (maps.size === 0) throw new Error(`No klex source maps in ${directory}`);
  return maps;
}

/** `../../../node_modules/.pnpm/x@1/node_modules/x/a.js` → `x/a.js`. */
export function displaySource(source: string): string {
  const path = source.replace(/^[a-z]+:\/\//, '').replace(/\\/g, '/');
  const dependency = path.lastIndexOf('/node_modules/');
  if (dependency >= 0) return path.slice(dependency + '/node_modules/'.length);
  return path.replace(/^(\.\.?\/)+/, '');
}

export function symbolicate(text: string, maps: SourceMaps): string {
  return text.replace(
    FRAME_PATTERN,
    (frame, bundle: string, line: string, column: string) => {
      const origin = maps
        .get(
          bundle.startsWith('javascript-sandbox-worker')
            ? 'javascript-sandbox-worker.js'
            : 'main.mjs',
        )
        ?.findOrigin(Number(line), Number(column)) as
        | { fileName?: string; lineNumber?: number; columnNumber?: number }
        | undefined;
      if (!origin?.fileName) return frame;
      return `${displaySource(origin.fileName)}:${origin.lineNumber}:${origin.columnNumber}`;
    },
  );
}

function downloadSourceMaps(
  version: string,
  target: string,
  repository: string,
): string {
  const directory = join(
    tmpdir(),
    'klex-sourcemaps',
    `${version}-${target}`.replace(/[^\w.-]/g, '_'),
  );
  if (existsSync(join(directory, 'main.mjs.map'))) return directory;
  mkdirSync(directory, { recursive: true });
  const asset = `klex-${version}-${target}.sourcemaps.zip`;
  // `gh` reaches draft and private releases; the public URL needs no login.
  try {
    execFileSync(
      'gh',
      [
        'release',
        'download',
        `v${version}`,
        '--repo',
        repository,
        '--pattern',
        asset,
        '--dir',
        directory,
        '--clobber',
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
  } catch {
    execFileSync('curl', [
      '-fsSL',
      '-o',
      join(directory, asset),
      `https://github.com/${repository}/releases/download/v${version}/${asset}`,
    ]);
  }
  // Windows 10+ ships bsdtar, which reads zip archives; it has no `unzip`.
  if (process.platform === 'win32')
    execFileSync('tar', ['-xf', join(directory, asset), '-C', directory]);
  else
    execFileSync('unzip', [
      '-o',
      '-q',
      join(directory, asset),
      '-d',
      directory,
    ]);
  return directory;
}

async function readInput(file: string | undefined): Promise<string> {
  if (file && file !== '-') return readFileSync(file, 'utf8');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: 'string' },
      target: { type: 'string', default: 'linux-x64-gnu' },
      maps: { type: 'string' },
      repository: { type: 'string', default: 'stagewise-io/klex' },
      output: { type: 'string' },
    },
  });
  if (!values.maps && !values.version) {
    throw new Error(
      'Usage: symbolicate-stack --version <klex version> [--target linux-x64-gnu] [file|-]\n' +
        '       symbolicate-stack --maps <directory with main.mjs.map> [file|-]',
    );
  }
  const directory =
    values.maps ??
    downloadSourceMaps(
      values.version as string,
      values.target,
      values.repository,
    );
  const result = symbolicate(
    await readInput(positionals[0]),
    loadSourceMaps(directory),
  );
  if (values.output) writeFileSync(values.output, result);
  else process.stdout.write(result);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
