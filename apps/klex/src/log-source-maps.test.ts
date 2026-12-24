import fs from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attachDiagnosticLogTransport,
  createLogger,
  type DiagnosticLogEntry,
} from '@stagewise/logger';

function logOnce(): DiagnosticLogEntry[] {
  const entries: DiagnosticLogEntry[] = [];
  const logger = createLogger({ name: 'klex', console: false });
  attachDiagnosticLogTransport(logger, (entry) => entries.push(entry));
  logger.info('Provider registry started');
  return entries;
}

describe('log source maps', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('TSLOG_SOURCE_MAPS', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('logs without reading the running program file', async () => {
    const readFile = vi.spyOn(fs, 'readFileSync');
    await import('./log-source-maps');
    expect(logOnce()).toHaveLength(1);
    expect(readFile).not.toHaveBeenCalled();

    // Control: the same log line reads the file once the lookup is on.
    vi.stubEnv('TSLOG_SOURCE_MAPS', 'on');
    logOnce();
    expect(readFile).toHaveBeenCalledWith(import.meta.filename, 'utf8');
  });

  it('keeps an explicit setting', async () => {
    vi.stubEnv('TSLOG_SOURCE_MAPS', 'on');
    await import('./log-source-maps');
    expect(process.env.TSLOG_SOURCE_MAPS).toBe('on');
  });
});
