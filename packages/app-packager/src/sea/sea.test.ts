import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  CommandRunner,
  CommandRunOptions,
} from '../command-runner/index.js';
import type { NormalizedAppPackagerConfig } from '../config/index.js';
import { createSeaExecutable, createSeaWorkspace } from './sea.js';

class SeaRunner implements CommandRunner {
  readonly events: string[] = [];

  constructor(private readonly blobPath: string) {}

  run(
    command: string,
    arguments_: readonly string[],
    _options?: CommandRunOptions,
  ) {
    if (arguments_[0] === '--experimental-sea-config') {
      this.events.push('generate');
      writeFileSync(this.blobPath, 'blob');
    } else if (arguments_[0] === '--build-sea') {
      const { output, executable } = JSON.parse(
        readFileSync(arguments_[1]!, 'utf8'),
      ) as { output: string; executable: string };
      this.events.push(existsSync(executable) ? 'build' : 'missing runtime');
      writeFileSync(output, 'executable');
    } else {
      this.events.push('inject');
    }
    return { command, arguments: arguments_, stdout: '', stderr: '' };
  }
}

describe('createSeaExecutable', () => {
  it.each([
    ['darwin', ['generate', 'prepare', 'inject']],
    ['win32', ['generate', 'prepare', 'inject']],
    ['linux', ['prepare', 'build']],
  ] as const)(
    'prepares the runtime before injecting on %s',
    (platform, events) => {
      const directory = mkdtempSync(join(tmpdir(), 'app-packager-sea-test-'));
      try {
        const entry = join(directory, 'entry.cjs');
        writeFileSync(entry, 'console.log("ok")');
        const config = {
          name: 'order-test',
          entry,
          outputDirectory: directory,
          outputPath: join(directory, 'order-test'),
          assets: [],
          useCodeCache: false,
          mainFormat: 'commonjs',
          signingMode: 'optional',
          macos: {},
          platform,
          architecture: process.arch,
          nodeVersion: process.version,
        } satisfies NormalizedAppPackagerConfig;
        const workspace = createSeaWorkspace(config, join(directory, 'work'));
        const runner = new SeaRunner(workspace.blobPath);

        createSeaExecutable({
          config,
          workspace,
          runner,
          prepareRuntime: () => runner.events.push('prepare'),
        });

        expect(runner.events).toEqual(events);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
