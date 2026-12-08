import { describe, expect, it } from 'vitest';

import {
  describeErrorChain,
  describeProviderError,
  fingerprintIssue,
} from './error-diagnostics';

function withStack(error: Error, stack: string): Error {
  error.stack = `${error.name}: ${error.message}\n${stack}`;
  return error;
}

describe('describeErrorChain', () => {
  it('follows cause, lastError and AggregateError, bounded and cycle-safe', () => {
    const root = Object.assign(new Error('429 Too Many Requests'), {
      name: 'AI_APICallError',
      statusCode: 429,
    });
    const retry = Object.assign(new Error('Failed after 3 attempts'), {
      name: 'AI_RetryError',
      lastError: new AggregateError([root], 'all failed'),
    });
    const outer = new Error('turn failed', { cause: retry });
    const chain = describeErrorChain(outer);
    expect(chain.map((entry) => entry.type)).toEqual([
      'Error',
      'AI_RetryError',
      'AggregateError',
      'AI_APICallError',
    ]);
    expect(chain.at(-1)?.statusCode).toBe(429);

    expect(
      describeErrorChain(new Error('outer', { cause: null })).map(
        (entry) => entry.type,
      ),
    ).toEqual(['Error']);

    const loop = new Error('loop') as Error & { cause?: unknown };
    loop.cause = loop;
    expect(describeErrorChain(loop)).toHaveLength(1);
  });

  it('keeps klex frames, drops node internals and reduces paths to base names', () => {
    const error = withStack(
      new Error('boom'),
      [
        '    at Object.parse (/app/node_modules/zod/index.js:1:2)',
        '    at async ChatSession.runTurn (/Users/someone/klex/src/chat-session.ts:10:5)',
        '    at processTicksAndRejections (node:internal/process/task_queues:105:5)',
        '    at Object.load (C:\\klex\\node_modules\\dep\\index.js:5:6)',
        '    at /srv/klex/main.mjs:3:4',
      ].join('\n'),
    );
    expect(describeErrorChain(error)[0]?.frames).toEqual([
      'ChatSession.runTurn (chat-session.ts:10:5)',
      '<anonymous> (main.mjs:3:4)',
    ]);
  });

  it('falls back to dependency frames when there are no klex frames', () => {
    const error = withStack(
      new Error('boom'),
      '    at Object.parse (/app/node_modules/zod/index.js:1:2)',
    );
    expect(describeErrorChain(error)[0]?.frames).toEqual([
      'Object.parse (index.js:1:2)',
    ]);
  });
});

describe('message scrubbing', () => {
  it('redacts MCP-style credentials in cause messages', () => {
    const [entry] = describeErrorChain(
      new Error(
        'authorization: Basic dXNlcjpwYXNz client_assertion=eyJ.a.b failed 😀',
      ),
    );
    expect(entry?.message).toBe(
      'authorization: [REDACTED] [REDACTED] failed 😀',
    );
  });
});

describe('fingerprintIssue', () => {
  it('ignores line numbers and messages but not function names', () => {
    const base = { kind: 'turn_failed', component: 'generation' };
    const frames = (line: number, fn = 'run') => [
      {
        type: 'TypeError',
        message: `m${line}`,
        frames: [`${fn} (main.mjs:${line}:1)`],
      },
    ];
    expect(fingerprintIssue({ ...base, causes: frames(1) })).toBe(
      fingerprintIssue({ ...base, causes: frames(99) }),
    );
    expect(fingerprintIssue({ ...base, causes: frames(1) })).not.toBe(
      fingerprintIssue({ ...base, causes: frames(1, 'other') }),
    );
  });
});

describe('describeProviderError', () => {
  const apiCallError = (fields: Record<string, unknown>) =>
    Object.assign(new Error('Bad Request'), {
      name: 'AI_APICallError',
      statusCode: 400,
      ...fields,
    });

  it('reads the parsed envelope behind a retry wrapper', () => {
    const cause = apiCallError({
      data: {
        error: {
          message: "Invalid 'input[57].arguments': expected an object",
          type: 'invalid_request_error',
          code: null,
          param: 'input[57].arguments',
        },
      },
    });
    expect(
      describeProviderError(new Error('Failed after 3 attempts', { cause })),
    ).toEqual({
      statusCode: 400,
      type: 'invalid_request_error',
      param: 'input[57].arguments',
      message: "Invalid 'input[57].arguments': expected an object",
    });
  });

  it('falls back to the raw response body', () => {
    expect(
      describeProviderError(
        apiCallError({
          responseBody: JSON.stringify({
            error: { code: 400, status: 'INVALID_ARGUMENT', message: 'bad' },
          }),
        }),
      ),
    ).toEqual({
      statusCode: 400,
      code: 400,
      type: 'INVALID_ARGUMENT',
      message: 'bad',
    });
    expect(
      describeProviderError(apiCallError({ responseBody: 'upstream timeout' })),
    ).toEqual({ statusCode: 400, message: 'upstream timeout' });
  });

  it('scrubs credentials, drops non-token fields and ignores plain errors', () => {
    expect(
      describeProviderError(
        apiCallError({
          data: {
            error: {
              message: 'key sk-abcdefghijklmnopqrstuvwx is invalid',
              param: 'not a path; with spaces',
            },
          },
        }),
      ),
    ).toEqual({ statusCode: 400, message: 'key [REDACTED] is invalid' });
    expect(describeProviderError(new Error('boom'))).toBeUndefined();
  });

  it('drops credential-shaped fields', () => {
    const token = 'sk-abcdefghijklmnopqrstuvwx';
    expect(
      describeProviderError(
        apiCallError({ data: { error: { code: token, param: token } } }),
      ),
    ).toEqual({ statusCode: 400 });
  });

  it('keeps the exported JSON within the log field limit', () => {
    const details = describeProviderError(
      apiCallError({ data: { error: { message: '"\\'.repeat(4_000) } } }),
    );
    const json = JSON.stringify(details);
    expect(json.length).toBeLessThan(8_192);
    expect(() => JSON.parse(json)).not.toThrow();
  });
});
