import { existsSync, writeFileSync } from 'node:fs';

import {
  describeErrorChain,
  type ErrorCauseEntry,
  fingerprintIssue,
  fitCauseChain,
} from './error-diagnostics';

/** Kubelet keeps at most 4 KiB of `/dev/termination-log`. */
export const TERMINATION_LOG_MAX_BYTES = 4_096;
export const DEFAULT_TERMINATION_LOG_PATH = '/dev/termination-log';
const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;

/**
 * Schema 1 is the contract with the Cloud bot reconciler: it parses the whole
 * message as JSON and takes `fingerprint` (16 lowercase hex characters) as the
 * crash fingerprint. The document must therefore stay valid JSON within the
 * byte cap; it is shrunk field by field, never cut.
 */
export interface TerminationIssueDocument {
  schema: 1;
  fingerprint: string;
  kind: string;
  severity: 'blocking';
  component: string;
  at: string;
  cause: ErrorCauseEntry[];
}

export interface TerminationIssue {
  kind: string;
  component: string;
  error: unknown;
  /** Precomputed issue fingerprint; derived from the cause chain otherwise. */
  fingerprint?: string;
  at?: Date;
}

function byteLength(document: TerminationIssueDocument): number {
  return Buffer.byteLength(JSON.stringify(document), 'utf8');
}

function fitDocument(
  document: TerminationIssueDocument,
): TerminationIssueDocument {
  const cause = fitCauseChain(
    document.cause,
    (candidate) =>
      byteLength({ ...document, cause: candidate }) <=
      TERMINATION_LOG_MAX_BYTES,
  );
  return { ...document, cause };
}

export function buildTerminationDocument(
  issue: TerminationIssue,
): TerminationIssueDocument {
  const cause = describeErrorChain(issue.error);
  return fitDocument({
    schema: 1,
    fingerprint:
      issue.fingerprint && FINGERPRINT_PATTERN.test(issue.fingerprint)
        ? issue.fingerprint
        : fingerprintIssue({
            kind: issue.kind,
            component: issue.component,
            causes: cause,
          }),
    kind: issue.kind.slice(0, 64),
    severity: 'blocking',
    component: issue.component.slice(0, 64),
    at: (issue.at ?? new Date()).toISOString(),
    cause,
  });
}

/**
 * Writes the crash cause where Kubernetes surfaces it in the pod status.
 * Synchronous so it completes inside `uncaughtExceptionMonitor`; a no-op
 * outside a pod unless `KLEX_TERMINATION_LOG_PATH` names a file.
 */
export function writeTerminationLog(
  issue: TerminationIssue,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const configured = env.KLEX_TERMINATION_LOG_PATH;
  const path = configured || DEFAULT_TERMINATION_LOG_PATH;
  if (!configured && !existsSync(path)) return false;
  try {
    writeFileSync(path, JSON.stringify(buildTerminationDocument(issue)), {
      encoding: 'utf8',
    });
    return true;
  } catch {
    // Crash reporting must never mask the original failure.
    return false;
  }
}
