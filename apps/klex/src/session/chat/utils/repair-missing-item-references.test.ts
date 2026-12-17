import { APICallError, type ModelMessage, NoOutputGeneratedError } from 'ai';
import { describe, expect, it } from 'vitest';

import type { ExtendedUIMessage } from '../message-types';
import { messageRevision } from './message-revision';
import {
  extractMissingOpenAIItemId,
  extractReplayFailureCode,
  stripOpenAIItemReferences,
  stripOpenAIItemReferencesFromMessages,
  stripOpenAIItemReferencesFromModelMessages,
  stripResponsesReplay,
} from './repair-missing-item-references';

const missing = "Item with id 'rs_missing' not found.";
const ui = (parts: unknown[]): ExtendedUIMessage =>
  ({ id: 'history', role: 'assistant', parts }) as ExtendedUIMessage;

describe('extractMissingOpenAIItemId', () => {
  const apiError = new APICallError({
    message: missing,
    statusCode: 404,
    url: 'https://example.com',
    requestBodyValues: {},
  });
  it.each([
    apiError,
    new NoOutputGeneratedError({ cause: apiError }),
    {
      message: 'failed',
      statusCode: 400,
      responseBody: JSON.stringify({ message: missing }),
    },
    { lastError: { cause: apiError } },
    'Item with id "rs_missing" not found.',
    { statusCode: 500, message: missing, cause: apiError },
  ])('extracts from errors and nested wrappers (%#)', (error) => {
    expect(extractMissingOpenAIItemId(error)).toBe('rs_missing');
  });
  it.each([
    { statusCode: 404, message: 'Requested entity was not found.' },
    { statusCode: 500, message: missing },
    null,
    { responseBody: { message: missing } },
  ])('ignores unrelated errors (%#)', (error) => {
    expect(extractMissingOpenAIItemId(error)).toBeNull();
  });
  it('bounds traversal and avoids cycles while checking both branches', () => {
    const cycle: Record<string, unknown> = {};
    cycle.lastError = cycle;
    cycle.cause = apiError;
    expect(extractMissingOpenAIItemId(cycle)).toBe('rs_missing');
    let deep: unknown = apiError;
    for (let i = 0; i < 11; i++) deep = { cause: deep };
    expect(extractMissingOpenAIItemId(deep)).toBeNull();
  });
});

describe('stripOpenAIItemReferences', () => {
  it.each(['openai', 'azure', 'klex-cloud', 'codex'])(
    'repairs UI history for %s and preserves inline content',
    (provider) => {
      const messages = [
        ui([
          {
            type: 'reasoning',
            text: 'lost',
            providerMetadata: { [provider]: { itemId: 'rs_lost' } },
          },
          {
            type: 'reasoning',
            text: 'encrypted',
            providerMetadata: {
              [provider]: {
                itemId: 'rs_kept',
                reasoningEncryptedContent: 'cipher',
              },
            },
          },
          {
            type: 'reasoning',
            text: 'other',
            providerMetadata: { other: { signature: 'sig' } },
          },
          {
            type: 'text',
            text: 'hello',
            providerMetadata: { [provider]: { itemId: 'msg_lost' } },
          },
          {
            type: 'dynamic-tool',
            toolName: 'test',
            toolCallId: 'call',
            state: 'output-available',
            input: {},
            output: 'ok',
            callProviderMetadata: {
              [provider]: {
                itemId: 'fc_lost',
                parallelToolCall: { itemId: 'parallel' },
              },
            },
            resultProviderMetadata: { [provider]: { itemId: 'result_lost' } },
          },
          {
            type: 'custom',
            kind: 'openai.compaction',
            providerMetadata: { [provider]: { itemId: 'cmp_lost' } },
          },
        ]),
      ];
      expect(stripOpenAIItemReferencesFromMessages(messages)).toBe(true);
      expect(messages[0]!.parts).toEqual([
        {
          type: 'reasoning',
          text: 'encrypted',
          providerMetadata: {
            [provider]: { reasoningEncryptedContent: 'cipher' },
          },
        },
        {
          type: 'reasoning',
          text: 'other',
          providerMetadata: { other: { signature: 'sig' } },
        },
        { type: 'text', text: 'hello' },
        {
          type: 'dynamic-tool',
          toolName: 'test',
          toolCallId: 'call',
          state: 'output-available',
          input: {},
          output: 'ok',
          callProviderMetadata: {
            [provider]: { parallelToolCall: { itemId: 'parallel' } },
          },
        },
      ]);
      expect(stripOpenAIItemReferencesFromMessages(messages)).toBe(false);
    },
  );

  it.each(['providerOptions', 'providerMetadata'])(
    'repairs model content in %s',
    (field) => {
      const messages = [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'lost',
              [field]: { openai: { itemId: 'rs_lost' } },
            },
            {
              type: 'reasoning',
              text: 'kept',
              [field]: {
                azure: {
                  itemId: 'rs_kept',
                  reasoningEncryptedContent: 'cipher',
                },
              },
            },
            {
              type: 'text',
              text: 'hello',
              [field]: { openai: { itemId: 'msg_lost' } },
            },
            {
              type: 'tool-call',
              toolCallId: 'call',
              toolName: 'test',
              input: {},
              [field]: {
                openai: {
                  itemId: 'fc_lost',
                  parallelToolCall: { itemId: 'parallel' },
                },
              },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call',
              toolName: 'test',
              output: { type: 'text', value: 'ok' },
              [field]: { azure: { itemId: 'result' } },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'custom',
              kind: 'openai.compaction',
              [field]: { openai: { itemId: 'cmp' } },
            },
          ],
        },
      ] as ModelMessage[];
      expect(stripOpenAIItemReferencesFromModelMessages(messages)).toBe(true);
      expect(messages).toEqual([
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'kept',
              [field]: { azure: { reasoningEncryptedContent: 'cipher' } },
            },
            { type: 'text', text: 'hello' },
            {
              type: 'tool-call',
              toolCallId: 'call',
              toolName: 'test',
              input: {},
              [field]: { openai: { parallelToolCall: { itemId: 'parallel' } } },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call',
              toolName: 'test',
              output: { type: 'text', value: 'ok' },
            },
          ],
        },
      ]);
      expect(stripOpenAIItemReferencesFromModelMessages(messages)).toBe(false);
    },
  );

  it('repairs both arrays and removes only newly emptied messages', () => {
    const messages = [
      ui([
        { type: 'step-start' },
        {
          type: 'reasoning',
          text: '',
          providerMetadata: { openai: { itemId: 'rs' } },
        },
      ]),
      ui([]),
    ];
    const modelMessages: ModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: '',
            providerOptions: { openai: { itemId: 'rs' } },
          },
        ],
      },
      { role: 'assistant', content: [] },
    ];
    const kept = messages[1]!;
    expect(stripOpenAIItemReferences(messages, modelMessages)).toBe(true);
    expect(messages).toEqual([ui([])]);
    expect(modelMessages).toEqual([{ role: 'assistant', content: [] }]);
    expect(stripOpenAIItemReferences(messages, modelMessages)).toBe(false);
    expect(messageRevision(kept)).toBe(0);
  });

  it('marks stripped messages as changed in place', () => {
    const message = ui([
      { type: 'text', text: 'kept' },
      {
        type: 'reasoning',
        text: '',
        providerMetadata: { openai: { itemId: 'rs' } },
      },
    ]);
    expect(stripOpenAIItemReferencesFromMessages([message])).toBe(true);
    expect(messageRevision(message)).toBe(1);
    expect(stripOpenAIItemReferencesFromMessages([message])).toBe(false);
    expect(messageRevision(message)).toBe(1);
  });

  it('keeps other provider metadata and reasoning without references', () => {
    const messages = [
      ui([
        {
          type: 'reasoning',
          text: 'other',
          providerMetadata: {
            openai: { itemId: 'rs', reasoningEncryptedContent: '' },
            other: { signature: 'sig' },
          },
        },
        { type: 'reasoning', text: 'plain' },
      ]),
    ];
    stripOpenAIItemReferencesFromMessages(messages);
    expect(messages[0]!.parts).toEqual([
      {
        type: 'reasoning',
        text: 'other',
        providerMetadata: { other: { signature: 'sig' } },
      },
      { type: 'reasoning', text: 'plain' },
    ]);
  });
});

describe('extractReplayFailureCode', () => {
  it.each([
    [
      'response.failed stream error',
      {
        message: 'Provider returned an empty response',
        type: 'response.failed',
        code: 'server_error',
        data: {},
      },
      'server_error',
    ],
    [
      'error event payload',
      { type: 'error', data: { error: { code: 'invalid_encrypted_content' } } },
      'invalid_encrypted_content',
    ],
    [
      'API response body',
      new APICallError({
        message: 'Bad request',
        statusCode: 400,
        url: 'https://example.com',
        requestBodyValues: {},
        responseBody: JSON.stringify({
          error: { type: 'invalid_request_error', code: null },
        }),
      }),
      'invalid_request_error',
    ],
    [
      'Klex Cloud gateway 502 carrying the upstream code',
      new NoOutputGeneratedError({
        cause: new APICallError({
          message: 'Provider returned an empty response',
          statusCode: 502,
          url: 'https://example.com',
          requestBodyValues: {},
          responseBody: JSON.stringify({
            error: {
              message: 'Provider returned an empty response',
              type: 'upstream_error',
              code: 'upstream_error',
              upstream_code: 'server_error',
            },
          }),
        }),
      }),
      'server_error',
    ],
    [
      'wrapped cause',
      new NoOutputGeneratedError({
        cause: Object.assign(new Error('x'), { code: 'server_error' }),
      }),
      'server_error',
    ],
    ['raw finish reason', 'server_error', 'server_error'],
    [
      'message naming the code',
      { message: 'invalid_encrypted_content: could not decrypt' },
      'invalid_encrypted_content',
    ],
  ])('detects a %s', (_name, error, code) => {
    expect(extractReplayFailureCode(error)).toBe(code);
  });

  it.each([
    null,
    'error',
    { code: 'rate_limit_exceeded', statusCode: 429 },
    { type: 'error', data: { error: { code: 'context_length_exceeded' } } },
    new APICallError({
      message: 'Unavailable',
      statusCode: 503,
      url: 'https://example.com',
      requestBodyValues: {},
      responseBody: 'not json',
    }),
  ])('ignores unrelated errors (%#)', (error) => {
    expect(extractReplayFailureCode(error)).toBeNull();
  });

  it.each([
    [
      'overflow code',
      { error: { code: 'context_length_exceeded', message: 'Too big.' } },
    ],
    ['invalid API key', { error: { code: 'invalid_api_key' } }],
    [
      'gateway-reported rate limit',
      {
        error: { code: 'upstream_error', upstream_code: 'rate_limit_exceeded' },
      },
    ],
    ['quota', { error: { code: 'insufficient_quota' } }],
    ['auth status', { statusCode: 401 }],
  ])('ignores a nested %s under a generic code', (_name, nested) => {
    expect(
      extractReplayFailureCode({
        code: 'server_error',
        type: 'invalid_request_error',
        data: { response: nested },
      }),
    ).toBeNull();
  });

  it('ignores a context overflow nested under a generic code', () => {
    expect(
      extractReplayFailureCode({
        code: 'server_error',
        data: {
          response: {
            error: {
              code: 'context_length_exceeded',
              message: 'Your input exceeds the context window of this model.',
            },
          },
        },
      }),
    ).toBeNull();
  });

  it('bounds traversal and avoids cycles', () => {
    const cycle: Record<string, unknown> = {};
    cycle.cause = cycle;
    expect(extractReplayFailureCode(cycle)).toBeNull();
    let deep: unknown = { code: 'server_error' };
    for (let i = 0; i < 11; i++) deep = { cause: deep };
    expect(extractReplayFailureCode(deep)).toBeNull();
  });
});

describe('stripResponsesReplay', () => {
  it('drops replayable reasoning in every namespace and keeps visible content', () => {
    const messages = [
      ui([
        { type: 'step-start' },
        {
          type: 'reasoning',
          text: 'encrypted',
          providerMetadata: {
            'klex-cloud': {
              itemId: 'rs_a',
              reasoningEncryptedContent: 'cipher',
            },
          },
        },
        {
          type: 'reasoning',
          text: 'inline only',
          providerMetadata: { azure: { reasoningEncryptedContent: 'cipher' } },
        },
        {
          type: 'reasoning',
          text: 'anthropic',
          providerMetadata: { anthropic: { signature: 'sig' } },
        },
        { type: 'reasoning', text: 'plain' },
        {
          type: 'text',
          text: 'hello',
          providerMetadata: {
            'klex-cloud': { itemId: 'msg_a', annotations: [] },
          },
        },
        {
          type: 'dynamic-tool',
          toolName: 'test',
          toolCallId: 'call',
          state: 'output-available',
          input: {},
          output: 'ok',
          callProviderMetadata: { 'klex-cloud': { itemId: 'fc_a' } },
        },
      ]),
      ui([
        {
          type: 'reasoning',
          text: 'only reasoning',
          providerMetadata: { openai: { itemId: 'rs_b' } },
        },
      ]),
    ];
    expect(stripResponsesReplay(messages, [])).toBe(true);
    expect(messages).toEqual([
      ui([
        { type: 'step-start' },
        {
          type: 'reasoning',
          text: 'anthropic',
          providerMetadata: { anthropic: { signature: 'sig' } },
        },
        { type: 'reasoning', text: 'plain' },
        {
          type: 'text',
          text: 'hello',
          providerMetadata: { 'klex-cloud': { annotations: [] } },
        },
        {
          type: 'dynamic-tool',
          toolName: 'test',
          toolCallId: 'call',
          state: 'output-available',
          input: {},
          output: 'ok',
        },
      ]),
    ]);
    expect(stripResponsesReplay(messages, [])).toBe(false);
  });

  it('keeps reasoning whose ciphertext is empty and has no item id', () => {
    const part = {
      type: 'reasoning',
      text: 'visible',
      providerMetadata: {
        openai: { reasoningEncryptedContent: '' },
        anthropic: { signature: 'sig' },
      },
    };
    const messages = [ui([structuredClone(part)])];
    expect(stripResponsesReplay(messages, [])).toBe(false);
    expect(messages[0]!.parts).toEqual([part]);
  });

  it('repairs model messages', () => {
    const modelMessages = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'r',
            providerOptions: {
              'klex-cloud': {
                itemId: 'rs',
                reasoningEncryptedContent: 'cipher',
              },
            },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call',
            toolName: 'test',
            input: {},
            providerOptions: { 'klex-cloud': { itemId: 'fc' } },
          },
        ],
      },
    ] as ModelMessage[];
    expect(stripResponsesReplay([], modelMessages)).toBe(true);
    expect(modelMessages).toEqual([
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call',
            toolName: 'test',
            input: {},
          },
        ],
      },
    ]);
    expect(stripResponsesReplay([], modelMessages)).toBe(false);
  });
});
