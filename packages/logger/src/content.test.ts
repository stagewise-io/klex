import { describe, expect, it } from 'vitest';

import { describeShape, redactText } from './content';
import {
  attachDiagnosticLogTransport,
  createLogger,
  type DiagnosticLogEntry,
} from './index';

const SECRET = 'Lena starts chemo on Friday';

function log(write: (logger: ReturnType<typeof createLogger>) => void) {
  const console: string[] = [];
  const debug: DiagnosticLogEntry[] = [];
  const logger = createLogger({
    name: 'klex',
    type: 'json',
    consoleSink: {
      write: (line) => {
        console.push(line);
        return true;
      },
      flush: async () => undefined,
    },
  });
  attachDiagnosticLogTransport(logger, (entry) => debug.push(entry));
  write(logger);
  return {
    fields: debug[0]?.fields ?? {},
    all: console.join() + JSON.stringify(debug),
  };
}

describe('describeShape', () => {
  it('lists names, types and lengths, and keeps numbers and generated IDs', () => {
    expect(
      describeShape({
        text: SECRET,
        chatId: 42,
        silent: false,
        replyTo: null,
        messageId: 'msg_01HZX4T9B2K7QWERTY55',
        contactId: 'lena-chemo-2026',
        tags: ['health', 'friends'],
        nested: { [SECRET]: SECRET },
      }),
    ).toEqual({
      text: 'string(27)',
      chatId: 42,
      silent: false,
      replyTo: null,
      messageId: 'msg_01HZX4T9B2K7QWERTY55',
      contactId: 'string(15)',
      tags: ['string(6)', 'string(7)'],
      nested: { 'key(27)': 'string(27)' },
    });
  });

  it('bounds large values and does not change a shape', () => {
    const shape = describeShape({
      items: Array.from({ length: 50 }, () => SECRET),
      data: new Uint8Array(9),
    });
    expect(shape).toEqual({
      items: [...Array(10).fill('string(27)'), '… 40 more'],
      data: 'bytes(9)',
    });
    expect(describeShape(shape)).toEqual(shape);

    const wide = describeShape({
      [SECRET]: 1,
      [`${SECRET}!`]: 2,
      ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, i])),
    });
    expect(wide).toMatchObject({
      'key(27)': 1,
      'key(28)': 2,
      '…': '… 10 more',
    });
    expect(describeShape(wide)).toEqual(wide);
  });
});

describe('redactText', () => {
  it.each([
    [
      `Type validation failed: Value: {"text":"${SECRET}"}.\nError message: Invalid input`,
      'Type validation failed: Value: [38 characters].\nError message: Invalid input',
    ],
    [
      `Invalid input for tool x: JSON parsing failed: Text: ${SECRET}`,
      'Invalid input for tool x: JSON parsing failed: Text: [27 characters]',
    ],
    [
      `Unexpected token 'L', "Lena "star"... is not valid JSON`,
      'Unexpected token [1 characters], [10 characters] is not valid JSON',
    ],
    [
      `Call with token=abc123 failed: Value: ${SECRET}`,
      'Call with [REDACTED] failed: Value: [27 characters]',
    ],
    [`Contact "${SECRET}" not found`, 'Contact [27 characters] not found'],
    [`Can't find 'Lena's note'`, `Can't find [11 characters]`],
    [`Rejected "${SECRET}`, 'Rejected [27 characters]'],
    [
      'Identity belongs to both "HIV_positive" and "therapyNotes"',
      'Identity belongs to both [12 characters] and [12 characters]',
    ],
    [
      `ENOENT: no such file or directory, open '/data/entities/Lena Chemo.md'`,
      `ENOENT: no such file or directory, open '/data/entities/[10 characters].md'`,
    ],
  ])('cuts quoted input: %s', (message, expected) => {
    expect(redactText(message)).toBe(expected);
  });

  it.each([
    'Bad Gateway: upstream connect error or disconnect/reset before headers',
    `Invalid 'input[57].arguments': expected an object`,
    `Unsupported parameter: 'max_tokens' is not supported with this model`,
    'messages.0.content: `tool_use` ids were found without `tool_result` blocks',
    `Cannot read properties of undefined (reading 'foo')`,
    `ENOENT: no such file or directory, open '/data/agent/config.json'`,
  ])('keeps technical text: %s', (message) => {
    expect(redactText(message)).toBe(message);
  });

  it('removes a credential that crosses the length cut', () => {
    const key = `sk-${'a1'.repeat(20)}`;
    const text = redactText(`${'x'.repeat(1_990)} ${key} ${'y'.repeat(100)}`);
    expect(text).not.toContain('sk-');
    expect(text).toContain('[REDACTED');
  });

  it('summarizes a Zod issue list', () => {
    const issues = [
      {
        code: 'invalid_type',
        expected: 'string',
        path: ['message'],
        message: 'Invalid input: expected string, received number',
      },
    ];
    expect(redactText(JSON.stringify(issues, null, 2))).toBe(
      'message: Invalid input: expected string, received number (invalid_type)',
    );
  });
});

describe('logger', () => {
  it('replaces content fields in every sink, at any depth', () => {
    const { fields, all } = log((logger) =>
      logger.debug(
        {
          toolName: 'brandNewTool',
          input: { note: SECRET, count: 3 },
          nested: { result: { answer: SECRET } },
          sessionId: 'default',
          inputTokens: 12,
        },
        'Tool execution started',
      ),
    );
    expect(all).not.toContain('Lena');
    expect(fields).toMatchObject({
      'gen_ai.tool.name': 'brandNewTool',
      input: { note: 'string(27)', count: 3 },
      nested: { result: { answer: 'string(27)' } },
      'klex.session.id': 'default',
      'gen_ai.usage.input_tokens': 12,
    });
  });

  it('keeps type, code, status, stack and cause of a provider error', () => {
    const cause = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
    });
    const error = Object.assign(
      new Error(`Bad Gateway for "${SECRET}"`, { cause }),
      {
        name: 'AI_APICallError',
        statusCode: 502,
        url: 'https://gateway.example.test/v1/responses',
        requestBodyValues: { input: SECRET },
        responseBody: JSON.stringify({
          error: { message: 'Upstream unavailable', code: 'bad_gateway' },
          echo: { text: SECRET },
        }),
        text: SECRET,
        toolInput: SECRET,
      },
    );
    error.stack = `AI_APICallError: ${error.message}\n    at send (/app/main.js:1:2)`;
    const { fields, all } = log((logger) =>
      logger.warn({ error }, 'Model failed'),
    );
    expect(all).not.toContain('Lena');
    expect(fields.error).toMatchObject({
      name: 'AI_APICallError',
      message: 'Bad Gateway for [27 characters]',
      statusCode: 502,
      url: 'https://gateway.example.test/v1/responses',
      responseBody: {
        error: { message: 'Upstream unavailable', code: 'bad_gateway' },
        echo: { text: 'string(27)' },
      },
      stack: expect.stringContaining('at send (/app/main.js:1:2)'),
      cause: { message: 'socket hang up', code: 'ECONNRESET' },
    });
    expect(error.message).toContain(SECRET);
  });

  it('redacts error text in dotted and plural fields and in error names', () => {
    const error = Object.assign(new Error('failed'), { name: SECRET });
    const { fields, all } = log((logger) =>
      logger.warn(
        {
          'error.message': `Rejected "${SECRET}"`,
          errors: [`Unknown note "${SECRET}"`],
          thrown: error,
        },
        'Failed',
      ),
    );
    expect(all).not.toContain('Lena');
    expect(fields).toMatchObject({
      'error.message': 'Rejected [27 characters]',
      errors: ['Unknown note [27 characters]'],
      thrown: { name: 'Error' },
    });
  });

  it('redacts errors passed as an argument and survives cycles', () => {
    const error = new Error(`Unknown note "${SECRET}"`);
    error.cause = error;
    const { all } = log((logger) =>
      logger.error({ attempt: 1 }, 'Failed', error),
    );
    expect(all).not.toContain('Lena');
  });

  it('never throws or logs a value whose getter fails', () => {
    const hostile = {
      input: SECRET,
      get reason(): string {
        throw new Error(SECRET);
      },
    };
    const { all } = log((logger) => logger.info({ hostile }, 'Hostile'));
    expect(all).toContain('log.redaction_failed');
    expect(all).not.toContain('Lena');
  });
});
