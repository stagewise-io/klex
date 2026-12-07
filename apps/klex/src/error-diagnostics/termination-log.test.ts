import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildTerminationDocument,
  TERMINATION_LOG_MAX_BYTES,
  writeTerminationLog,
} from './termination-log';

/** Mirrors the Cloud bot reconciler's parser (cloud#691). */
function reconcilerFingerprint(message: string): string | null {
  const bounded = message.slice(0, 4096);
  try {
    const issue = JSON.parse(bounded) as {
      schema?: unknown;
      fingerprint?: unknown;
    };
    if (
      issue.schema === 1 &&
      typeof issue.fingerprint === 'string' &&
      /^[0-9a-f]{16}$/.test(issue.fingerprint)
    )
      return issue.fingerprint;
  } catch {
    // Not a Klex document.
  }
  return null;
}

function tempLog(): string {
  const path = join(
    mkdtempSync(join(tmpdir(), 'klex-term-')),
    'termination-log',
  );
  writeFileSync(path, 'stale content that must be replaced');
  return path;
}

describe('termination log', () => {
  it('writes a schema 1 document the reconciler accepts', () => {
    const path = tempLog();
    const cause = new Error('Bearer sk-abcdefghijklmnopqrstuvwx rejected');
    const written = writeTerminationLog(
      {
        kind: 'process_crashed',
        component: 'process',
        error: new Error('startup failed', { cause }),
      },
      { KLEX_TERMINATION_LOG_PATH: path },
    );
    expect(written).toBe(true);
    const message = readFileSync(path, 'utf8');
    expect(reconcilerFingerprint(message)).toMatch(/^[0-9a-f]{16}$/);
    const document = JSON.parse(message);
    expect(document).toMatchObject({
      schema: 1,
      kind: 'process_crashed',
      severity: 'blocking',
      component: 'process',
    });
    expect(document.cause).toHaveLength(2);
    expect(message).not.toContain('sk-abcdefghijklmnopqrstuvwx');
  });

  it('keeps a precomputed fingerprint', () => {
    const document = buildTerminationDocument({
      kind: 'process_crashed',
      component: 'process',
      error: new Error('boom'),
      fingerprint: '0123456789abcdef',
    });
    expect(document.fingerprint).toBe('0123456789abcdef');
    expect(
      buildTerminationDocument({
        kind: 'process_crashed',
        component: 'process',
        error: new Error('boom'),
        fingerprint: 'NOT-A-FINGERPRINT'.repeat(400),
      }).fingerprint,
    ).toMatch(/^[0-9a-f]{16}$/);
  });

  it('stays valid JSON within 4 KiB for huge multi-byte causes', () => {
    let error: Error = new Error('ü'.repeat(5_000));
    for (let depth = 0; depth < 6; depth += 1)
      error = new Error(`level ${depth} ${'€'.repeat(3_000)}`, {
        cause: error,
      });
    const message = JSON.stringify(
      buildTerminationDocument({
        kind: 'process_crashed',
        component: 'process',
        error,
      }),
    );
    expect(Buffer.byteLength(message, 'utf8')).toBeLessThanOrEqual(
      TERMINATION_LOG_MAX_BYTES,
    );
    expect(reconcilerFingerprint(message)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('fingerprints the same failure identically across processes', () => {
    const build = () =>
      buildTerminationDocument({
        kind: 'process_crashed',
        component: 'process',
        error: Object.assign(new Error(`ENOSPC at ${Math.random()}`), {
          code: 'ENOSPC',
        }),
      }).fingerprint;
    expect(build()).toBe(build());
  });

  it.skipIf(existsSync('/dev/termination-log'))(
    'is a no-op outside a pod',
    () => {
      expect(
        writeTerminationLog(
          {
            kind: 'process_crashed',
            component: 'process',
            error: new Error('x'),
          },
          {},
        ),
      ).toBe(false);
    },
  );
});
