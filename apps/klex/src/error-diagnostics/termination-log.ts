import { existsSync, writeFileSync } from 'node:fs';

import {
  describeErrorChain,
  type ErrorCauseEntry,
  fingerprintIssue,
} from './error-diagnostics';

/** Kubelet keeps at most 4 KiB of `/dev/termination-log`. */
export const TERMINATION_LOG_MAX_BYTES = 4_096;
export const DEFAULT_TERMINATION_LOG_PATH = '/dev/termination-log';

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

function truncateMessage(
  entry: ErrorCauseEntry,
  maxLength: number,
): ErrorCauseEntry {
  if (!entry.message || entry.message.length <= maxLength) return entry;
  // Cut at a code point so the JSON stays valid UTF-8.
  const message = Array.from(entry.message).slice(0, maxLength).join('');
  return { ...entry, message: `${message}…` };
}

/** Shrinks frames, then messages, then outer causes until the cap holds. */
function fitDocument(
  document: TerminationIssueDocument,
): TerminationIssueDocument {
  if (byteLength(document) <= TERMINATION_LOG_MAX_BYTES) return document;
  const shrinkSteps: ((cause: ErrorCauseEntry[]) => ErrorCauseEntry[])[] = [
    (cause) =>
      cause.map((entry) => ({ ...entry, frames: entry.frames.slice(0, 3) })),
    (cause) => cause.map((entry) => truncateMessage(entry, 512)),
    (cause) => cause.slice(-2),
    (cause) =>
      cause.map((entry) => ({ ...entry, frames: entry.frames.slice(0, 1) })),
    (cause) => cause.map((entry) => truncateMessage(entry, 128)),
    (cause) => cause.slice(-1),
    (cause) => cause.map(({ message: _message, ...entry }) => entry),
    () => [],
  ];
  let fitted = document;
  for (const shrink of shrinkSteps) {
    fitted = { ...fitted, cause: shrink(fitted.cause) };
    if (byteLength(fitted) <= TERMINATION_LOG_MAX_BYTES) return fitted;
  }
  return fitted;
}

export function buildTerminationDocument(
  issue: TerminationIssue,
): TerminationIssueDocument {
  const cause = describeErrorChain(issue.error);
  return fitDocument({
    schema: 1,
    fingerprint:
      issue.fingerprint ??
      fingerprintIssue({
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
