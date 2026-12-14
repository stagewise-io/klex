import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CommandExecutionError,
  type CommandRunner,
  type CommandRunOptions,
} from '../../command-runner/index.js';
import type { PlatformSigningOptions } from '../../signing/signing.js';
import { prepareWindowsRuntime, signWindowsExecutable } from './windows.js';

const SHA384_VERIFY_OUTPUT = [
  'Verifying: app.exe',
  'Signature Index: 0 (Primary Signature)',
  'Hash of file (sha384): 0123456789ABCDEF',
  'Successfully verified: app.exe',
  '',
].join('\n');

class RecordingRunner implements CommandRunner {
  readonly calls: string[][] = [];
  readonly options: Array<CommandRunOptions | undefined> = [];

  constructor(private readonly verifyOutput = SHA384_VERIFY_OUTPUT) {}

  run(
    command: string,
    arguments_: readonly string[],
    options?: CommandRunOptions,
  ) {
    this.calls.push([command, ...arguments_]);
    this.options.push(options);
    const stdout = arguments_[0] === 'verify' ? this.verifyOutput : '';
    return { command, arguments: arguments_, stdout, stderr: '' };
  }
}

function signingOptions(runner: CommandRunner): PlatformSigningOptions {
  return {
    file: 'app.exe',
    mode: 'required',
    macos: {},
    environment: {},
    runner,
    windowsSigning: {
      signToolPath: 'signtool.exe',
      dlibPath: 'trusted-signing.dll',
      metadataPath: 'metadata.json',
    },
  };
}

describe('Windows signing adapter', () => {
  let stdout: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('removes the inherited signature before signing and verification', () => {
    const runner = new RecordingRunner();
    const environment = {
      SIGNTOOL_PATH: 'signtool.exe',
      AZURE_TRUSTED_SIGNING_DLIB_PATH: 'trusted-signing.dll',
      AZURE_TRUSTED_SIGNING_METADATA_PATH: 'metadata.json',
    };
    prepareWindowsRuntime('app.exe', runner, environment);
    const result = signWindowsExecutable({
      ...signingOptions(runner),
      environment,
    });
    expect(stdout).toHaveBeenCalledWith(SHA384_VERIFY_OUTPUT);

    expect(runner.calls).toEqual([
      ['signtool.exe', 'remove', '/s', 'app.exe'],
      [
        'signtool.exe',
        'sign',
        '/v',
        '/debug',
        '/fd',
        'sha384',
        '/tr',
        'http://timestamp.acs.microsoft.com',
        '/td',
        'sha384',
        '/dlib',
        'trusted-signing.dll',
        '/dmdf',
        'metadata.json',
        'app.exe',
      ],
      ['signtool.exe', 'verify', '/pa', '/all', '/v', 'app.exe'],
    ]);
    expect(runner.options).toEqual([
      { captureOutput: false, logCommand: true, timeoutMs: 300_000 },
      { captureOutput: false, logCommand: true, timeoutMs: 300_000 },
      { captureOutput: true, logCommand: true, timeoutMs: 300_000 },
    ]);
    expect(result).toEqual({
      signed: true,
      verified: true,
      provider: 'azure-trusted-signing',
    });
  });

  it.each([
    ['a SHA-256 digest', 'Hash of file (sha256): 0123456789ABCDEF\n'],
    [
      'a second SHA-256 signature',
      `${SHA384_VERIFY_OUTPUT}Signature Index: 1\nHash of file (sha256): 01\n`,
    ],
    ['no digest', 'Successfully verified: app.exe\n'],
  ])('rejects a signature verified with %s', (_name, verifyOutput) => {
    expect(() =>
      signWindowsExecutable(signingOptions(new RecordingRunner(verifyOutput))),
    ).toThrow(
      'signtool verify did not report a sha384 file digest for app.exe',
    );
  });

  it('prints signtool output when verification fails', () => {
    const failure = new CommandExecutionError('Command failed', {
      command: 'signtool.exe verify',
      stdout: 'Verifying: app.exe\n',
      stderr: 'SignTool Error: No signature found.\n',
    });
    const runner: CommandRunner = {
      run(command, arguments_) {
        if (arguments_[0] === 'verify') throw failure;
        return { command, arguments: arguments_, stdout: '', stderr: '' };
      },
    };

    expect(() => signWindowsExecutable(signingOptions(runner))).toThrow(
      failure,
    );
    expect(stdout).toHaveBeenCalledWith('Verifying: app.exe\n');
    expect(stderr).toHaveBeenCalledWith(
      'SignTool Error: No signature found.\n',
    );
  });
});
