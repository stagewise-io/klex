import {
  CommandExecutionError,
  type CommandResult,
  type CommandRunner,
  type CommandRunOptions,
} from '../../command-runner/index.js';
import { resolveWindowsSigningConfiguration } from '../../config/index.js';
import type {
  PlatformSigningOptions,
  SigningResult,
} from '../../signing/signing.js';

const SIGNTOOL_TIMEOUT_MS = 5 * 60_000;

// Validating SHA-384 Authenticode digests needs Windows 11 or Windows 10 with
// the November 2022 update.
const SIGNING_DIGEST = 'sha384';

const SIGNTOOL_RUN_OPTIONS = {
  captureOutput: false,
  logCommand: true,
  timeoutMs: SIGNTOOL_TIMEOUT_MS,
} as const;

export function prepareWindowsRuntime(
  file: string,
  runner: CommandRunner,
  environment: NodeJS.ProcessEnv,
): void {
  const signTool = environment.SIGNTOOL_PATH?.trim();
  if (signTool)
    runner.run(signTool, ['remove', '/s', file], SIGNTOOL_RUN_OPTIONS);
}

export function signWindowsExecutable(
  options: PlatformSigningOptions,
): SigningResult {
  const configuration =
    options.windowsSigning ??
    resolveWindowsSigningConfiguration(options.environment, options.mode);
  if (!configuration) return { signed: false, verified: false };

  options.runner.run(
    configuration.signToolPath,
    [
      'sign',
      '/v',
      '/debug',
      '/fd',
      SIGNING_DIGEST,
      '/tr',
      'http://timestamp.acs.microsoft.com',
      '/td',
      SIGNING_DIGEST,
      '/dlib',
      configuration.dlibPath,
      '/dmdf',
      configuration.metadataPath,
      options.file,
    ],
    SIGNTOOL_RUN_OPTIONS,
  );
  let verification: CommandResult;
  try {
    verification = runVerify(
      options.runner,
      configuration.signToolPath,
      options.file,
      { ...SIGNTOOL_RUN_OPTIONS, captureOutput: true },
    );
  } catch (error) {
    if (error instanceof CommandExecutionError) writeSignToolOutput(error);
    throw error;
  }
  writeSignToolOutput(verification);
  assertSigningDigest(verification.stdout, options.file);
  return {
    signed: true,
    verified: true,
    provider: 'azure-trusted-signing',
  };
}

export function verifyWindowsExecutable(
  options: PlatformSigningOptions,
  configuredSignTool?: string,
): SigningResult {
  const signTool =
    configuredSignTool ?? options.environment.SIGNTOOL_PATH?.trim();
  if (!signTool) {
    throw new Error('SIGNTOOL_PATH is required to verify a Windows signature');
  }
  runVerify(options.runner, signTool, options.file, SIGNTOOL_RUN_OPTIONS);
  return {
    signed: true,
    verified: true,
    provider: 'azure-trusted-signing',
  };
}

function runVerify(
  runner: CommandRunner,
  signTool: string,
  file: string,
  runOptions: CommandRunOptions,
) {
  return runner.run(
    signTool,
    ['verify', '/pa', '/all', '/v', file],
    runOptions,
  );
}

function writeSignToolOutput(output: {
  readonly stdout: string;
  readonly stderr: string;
}): void {
  process.stdout.write(output.stdout);
  process.stderr.write(output.stderr);
}

function assertSigningDigest(verifyOutput: string, file: string): void {
  const digests = [...verifyOutput.matchAll(/Hash of file \(([^)]+)\)/gi)].map(
    (match) => match[1]?.toLowerCase(),
  );
  if (
    digests.length === 0 ||
    digests.some((digest) => digest !== SIGNING_DIGEST)
  ) {
    throw new Error(
      `signtool verify did not report a ${SIGNING_DIGEST} file digest for ${file}`,
    );
  }
}
