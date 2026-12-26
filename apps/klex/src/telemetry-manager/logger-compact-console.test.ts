import { APICallError } from 'ai';
import { describe, expect, it } from 'vitest';

import { createLogger, type LineSink } from '@stagewise/logger';

/** Lines a headless (non-verbose console) logger prints. */
function captureConsole(): { lines: string[]; consoleSink: LineSink } {
  const lines: string[] = [];
  return {
    lines,
    consoleSink: {
      write: (line) => {
        lines.push(line);
        return true;
      },
      flush: async () => undefined,
    },
  };
}

describe('compact console log line', () => {
  it('keeps provider errors whole with credentials masked', () => {
    const { lines, consoleSink } = captureConsole();
    const logger = createLogger({ name: 'klex', verbose: false, consoleSink });
    const responseBody = JSON.stringify({
      error: {
        message: `Invalid body: failed to parse JSON value. ${'x'.repeat(400)}`,
        code: 'invalid_json',
      },
      echoed: { api_key: 'SECRET_ECHO', access_token: 'SECRET_TOKEN' },
    });
    const error = new APICallError({
      message: 'Invalid body: failed to parse JSON value.',
      url: 'https://gateway.example.test/v1/responses?key=SECRET_QUERY',
      requestBodyValues: { input: 'PROMPT_CONTENT' },
      statusCode: 400,
      responseHeaders: { 'x-request-id': 'req_123', authorization: 'SECRET' },
      responseBody,
      isRetryable: false,
    });
    error.message += ' Bearer SECRET_BEARER sk-proj-SECRETSECRETSECRET1234';

    logger.warn(
      { error, modelId: 'gpt' },
      'Extension generateText model failed',
    );

    const line = lines.at(-1) ?? '';
    expect(line.length).toBeGreaterThan(600);
    expect(line).toContain('"statusCode":400');
    expect(line).toContain('gateway.example.test/v1/responses');
    expect(line).toContain('invalid_json');
    expect(line).toContain('x'.repeat(400));
    expect(line).not.toContain('SECRET');
    expect(line).not.toContain('PROMPT_CONTENT');
    expect(line).toContain('api_key\\":\\"[REDACTED]');
  });

  it('still caps non-error fields', () => {
    const { lines, consoleSink } = captureConsole();
    const logger = createLogger({ name: 'klex', verbose: false, consoleSink });

    logger.warn({ detail: 'y'.repeat(1_000) }, 'Long detail');

    const line = lines.at(-1) ?? '';
    expect(line).toContain('…');
    expect(line).not.toContain('y'.repeat(300));
  });
});
