import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { RealtimeMediaSessionContextSchema } from '@stagewise/mcp-extension-realtime-media';

import {
  appendExternalInteractionContext,
  type PreparedInferenceContext,
} from '@/session/interaction';

import { createGPTLiveProtocolState } from './gpt-live';
import {
  buildGPTLiveSessionConfig,
  DEFAULT_MAX_HISTORY_TOKENS,
  GPT_LIVE_MAX_INITIAL_ITEM_TOKENS,
} from './session-config';
import {
  GPT_LIVE_MAX_AUDIO_DELTA_BYTES,
  GPT_LIVE_MAX_FUNCTION_ARGUMENT_CHARACTERS,
  GPTLiveWireEventError,
  parseLiveServerEvent,
  providerErrorLogView,
} from './wire-events';

const delegation = {
  type: 'session.delegation.created',
  event_id: 'evt-delegation',
  offset_ms: 120,
  delegation: {
    id: 'delegation-1',
    type: 'delegation',
    target: 'responses',
    response_id: 'response-1',
  },
};

function responseEvent(event: Record<string, unknown>) {
  return {
    type: 'response.event',
    event_id: 'evt-response',
    delegation_id: 'delegation-1',
    event,
  };
}

describe('GPT-Live wire events', () => {
  it('parses lifecycle, transcript, audio, usage, and delegation events', () => {
    expect(
      parseLiveServerEvent({
        type: 'session.started',
        event_id: 'evt-start',
        session: { id: 'live-1' },
      }),
    ).toEqual({ type: 'session-started', sessionId: 'live-1' });
    expect(
      parseLiveServerEvent({
        type: 'session.input_transcript.delta',
        event_id: 'transcript-1',
        delta: 'hello ',
        start_ms: 10,
        end_ms: 20,
      }),
    ).toEqual({
      type: 'transcript-delta',
      speaker: 'user',
      eventId: 'transcript-1',
      delta: 'hello ',
      startMs: 10,
      endMs: 20,
    });
    expect(
      parseLiveServerEvent({
        type: 'session.output_audio.delta',
        delta: 'AAE=',
      }),
    ).toEqual({ type: 'output-audio-delta', delta: 'AAE=' });
    expect(
      parseLiveServerEvent({
        type: 'session.usage.updated',
        event_id: 'usage-1',
        usage: { seconds: 2.5 },
        context_window: { usage_ratio: 0.25 },
      }),
    ).toEqual({
      type: 'usage-updated',
      usageSeconds: 2.5,
      contextWindowRatio: 0.25,
    });
    expect(parseLiveServerEvent(delegation)).toEqual({
      type: 'delegation-created',
      delegationId: 'delegation-1',
      responseId: 'response-1',
      offsetMs: 120,
    });
  });

  it('parses completed function items and terminal Responses snapshots', () => {
    expect(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.created',
          sequence_number: 0,
          response: { id: 'response-actual' },
        }),
      ),
    ).toEqual({
      type: 'response-started',
      delegationId: 'delegation-1',
      responseId: 'response-actual',
    });
    expect(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          sequence_number: 2,
          output_index: 0,
          item: {
            id: 'item-1',
            type: 'function_call',
            call_id: 'call-1',
            name: 'lookup',
            arguments: '{"query":"x"}',
          },
        }),
      ),
    ).toEqual({
      type: 'response-function-call',
      delegationId: 'delegation-1',
      call: {
        itemId: 'item-1',
        callId: 'call-1',
        name: 'lookup',
        argumentsJson: '{"query":"x"}',
      },
    });
    expect(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'call-without-arguments',
            name: 'lookup',
          },
        }),
      ),
    ).toMatchObject({
      type: 'response-function-call',
      call: { argumentsJson: '{}' },
    });
    expect(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'call-with-empty-arguments',
            name: 'lookup',
            arguments: '',
          },
        }),
      ),
    ).toMatchObject({
      type: 'response-function-call',
      call: { argumentsJson: '{}' },
    });
    expect(() =>
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'call-with-invalid-arguments',
            name: 'lookup',
            arguments: 3,
          },
        }),
      ),
    ).toThrow('item.arguments');
    expect(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.completed',
          sequence_number: 3,
          response: {
            id: 'response-1',
            usage: { input_tokens: 12, output_tokens: 7 },
          },
        }),
      ),
    ).toEqual({
      type: 'response-terminal',
      delegationId: 'delegation-1',
      responseId: 'response-1',
      status: 'completed',
      inputTokens: 12,
      outputTokens: 7,
    });
  });

  it('bounds encoded audio and nested function arguments', () => {
    const exactAudio = Buffer.alloc(GPT_LIVE_MAX_AUDIO_DELTA_BYTES).toString(
      'base64',
    );
    expect(
      parseLiveServerEvent({
        type: 'session.output_audio.delta',
        delta: exactAudio,
      }),
    ).toEqual({ type: 'output-audio-delta', delta: exactAudio });
    expect(() =>
      parseLiveServerEvent({
        type: 'session.output_audio.delta',
        delta: Buffer.alloc(GPT_LIVE_MAX_AUDIO_DELTA_BYTES + 1).toString(
          'base64',
        ),
      }),
    ).toThrow('oversized base64 delta');

    const exactArguments = 'x'.repeat(
      GPT_LIVE_MAX_FUNCTION_ARGUMENT_CHARACTERS,
    );
    expect(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'bounded-call',
            name: 'bounded',
            arguments: exactArguments,
          },
        }),
      ),
    ).toMatchObject({ call: { argumentsJson: exactArguments } });
    expect(() =>
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'oversized-call',
            name: 'oversized',
            arguments: `${exactArguments}x`,
          },
        }),
      ),
    ).toThrow('oversized item.arguments');
  });

  it('ignores unknown outer, nested, and non-function output events', () => {
    expect(parseLiveServerEvent({ type: 'session.future' })).toEqual({
      type: 'ignored',
      name: 'session.future',
    });
    expect(
      parseLiveServerEvent(
        responseEvent({ type: 'response.future', value: 'preserved outside' }),
      ),
    ).toEqual({ type: 'ignored', name: 'response.event:response.future' });
    expect(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: { type: 'message' },
        }),
      ),
    ).toEqual({
      type: 'ignored',
      name: 'response.event:response.output_item.done',
    });
  });

  it('rejects malformed known events that affect correlation or media', () => {
    expect(() => parseLiveServerEvent('{')).toThrow(GPTLiveWireEventError);
    expect(() =>
      parseLiveServerEvent({
        type: 'session.output_audio.delta',
        delta: 4,
      }),
    ).toThrow('malformed delta');
    expect(() =>
      parseLiveServerEvent({
        type: 'session.output_audio.delta',
        delta: 'not base64',
      }),
    ).toThrow('malformed base64');
    expect(() =>
      parseLiveServerEvent({
        type: 'session.output_audio.delta',
        delta: 'AB==',
      }),
    ).toThrow('malformed base64');
    expect(() =>
      parseLiveServerEvent({
        type: 'session.input_transcript.delta',
        event_id: 'oversized-transcript',
        delta: 'x'.repeat(32_001),
        start_ms: 0,
        end_ms: 1,
      }),
    ).toThrow('oversized delta');
    expect(() =>
      parseLiveServerEvent({
        type: 'session.input_transcript.delta',
        event_id: 'transcript-1',
        delta: 'invalid interval',
        start_ms: 20,
        end_ms: 10,
      }),
    ).toThrow('end_ms before start_ms');
    expect(() =>
      parseLiveServerEvent({
        ...delegation,
        delegation: { ...delegation.delegation, response_id: undefined },
      }),
    ).toThrow('delegation.response_id');
    expect(() =>
      parseLiveServerEvent({
        ...responseEvent({ type: 'response.completed', response: {} }),
        delegation_id: null,
      }),
    ).toThrow('delegation_id');
  });

  it('parses final closure and bounded provider errors', () => {
    expect(
      parseLiveServerEvent({
        type: 'session.closed',
        event_id: 'close-1',
        reason: 'close_requested',
        session: { id: 'live-1' },
        usage: { seconds: 11 },
      }),
    ).toEqual({
      type: 'session-closed',
      sessionId: 'live-1',
      reason: 'close_requested',
      usageSeconds: 11,
    });
    const parsed = parseLiveServerEvent({
      type: 'error',
      event_id: 'error-1',
      error: {
        type: 'invalid_request_error',
        code: 'bad_input',
        message: 'x'.repeat(2_000),
      },
    });
    expect(parsed).toMatchObject({
      type: 'provider-error',
      error: { code: 'bad_input' },
    });
    if (parsed.type !== 'provider-error') throw new Error('unexpected event');
    expect(parsed.error.message).toHaveLength(1_000);
  });

  it.each([
    ['a number', { type: 'server_error', code: 503, message: 'busy' }, '503'],
    [
      'a nested object',
      { type: 'server_error', code: { code: 'overloaded' }, message: 'busy' },
      'overloaded',
    ],
    ['missing', { type: 'server_error', message: 'busy' }, 'unknown'],
    ['null', { code: null, message: 'busy' }, 'unknown'],
    ['an array', { code: ['x'], message: 'busy' }, 'unknown'],
  ])('parses provider errors whose code is %s', (_shape, error, code) => {
    expect(parseLiveServerEvent({ type: 'error', error })).toMatchObject({
      type: 'provider-error',
      error: { code, message: 'busy' },
    });
  });

  it('reads flat provider error fields when there is no error record', () => {
    expect(
      parseLiveServerEvent({
        type: 'error',
        code: 503,
        message: 'upstream unavailable',
        param: 'session',
        client_event_id: 'client-1',
      }),
    ).toMatchObject({
      type: 'provider-error',
      error: {
        code: '503',
        message: 'upstream unavailable',
        param: 'session',
        clientEventId: 'client-1',
      },
    });
    expect(
      parseLiveServerEvent({ type: 'error', error: 'socket reset' }),
    ).toMatchObject({
      type: 'provider-error',
      error: { code: 'unknown', message: 'socket reset' },
    });
    expect(
      parseLiveServerEvent({
        type: 'response.event',
        delegation_id: 'delegation-1',
        event: { type: 'error', code: 'flat', error: { message: 'nested' } },
      }),
    ).toEqual({
      type: 'response-error',
      delegationId: 'delegation-1',
      code: 'flat',
      message: 'nested',
    });
  });

  it('parses provider errors without any usable error detail', () => {
    for (const error of [undefined, null, 'boom', 7, { message: 42 }]) {
      expect(parseLiveServerEvent({ type: 'error', error })).toMatchObject({
        type: 'provider-error',
        error: { type: 'unknown', code: 'unknown' },
      });
    }
  });

  it('parses delegated response errors with nested or numeric details', () => {
    expect(
      parseLiveServerEvent({
        type: 'response.event',
        delegation_id: 'delegation-1',
        event: {
          type: 'error',
          error: { code: { type: 'rate_limit' }, message: 'slow down' },
        },
      }),
    ).toEqual({
      type: 'response-error',
      delegationId: 'delegation-1',
      code: 'rate_limit',
      message: 'slow down',
    });
    expect(
      parseLiveServerEvent({
        type: 'response.event',
        delegation_id: 'delegation-1',
        event: { type: 'error', code: 429 },
      }),
    ).toEqual({
      type: 'response-error',
      delegationId: 'delegation-1',
      code: '429',
      message: 'GPT-Live delegated response failed',
    });
  });

  it('redacts provider error events for logs and ignores other events', () => {
    expect(
      providerErrorLogView({
        type: 'error',
        event_id: 'error-1',
        error: {
          code: { code: 'bad', api_key: 'sk-secret' },
          message: 'm'.repeat(800),
          authorization: 'Bearer secret',
          audio: 'AAAA',
        },
      }),
    ).toEqual({
      type: 'error',
      event_id: 'error-1',
      error: {
        code: { code: 'bad', api_key: '[REDACTED]' },
        message: 'm'.repeat(500),
        authorization: '[REDACTED]',
        audio: '[REDACTED]',
      },
    });
    expect(
      providerErrorLogView({
        type: 'response.event',
        delegation_id: 'delegation-1',
        event: { type: 'error', code: 429, text: 'private' },
      }),
    ).toEqual({
      type: 'response.event',
      delegation_id: 'delegation-1',
      event: { type: 'error', code: 429, text: '[REDACTED]' },
    });
    expect(
      providerErrorLogView({ type: 'response.output_audio.delta', delta: 'x' }),
    ).toBeUndefined();
    expect(providerErrorLogView('not an event')).toBeUndefined();
  });
});

describe('GPT-Live startup configuration', () => {
  const context: PreparedInferenceContext = {
    instructions: 'backend business policy',
    messages: [
      { role: 'system', content: 'prior developer context' },
      { role: 'user', content: 'first question' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'first answer' },
          {
            type: 'tool-call',
            toolCallId: 'lookup-1',
            toolName: 'lookup',
            input: { query: 'first' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'lookup-1',
            toolName: 'lookup',
            output: { type: 'json', value: { found: true } },
          },
        ],
      },
      { role: 'user', content: 'latest question' },
    ],
    tools: [
      {
        name: 'lookup',
        description: 'Looks up data',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
      },
    ],
    model: {
      modelId: 'gpt-live-1',
      contextSize: 128_000,
      inputCapabilities: {},
    },
    historyRevision: 3,
    updateWatermark: 4,
  };

  it('includes assembled context instructions alongside frontend voice policy while keeping tools on the Responses backend', () => {
    const prepared = buildGPTLiveSessionConfig(context, {
      responsesModel: 'gpt-5.2',
      frontendInstructions: 'frontend voice policy',
      voice: 'alloy',
    });

    expect(prepared.session).toMatchObject({
      model: 'gpt-live-1.1',
      instructions: `frontend voice policy\n\n${context.instructions}`,
      audio: {
        format: { type: 'audio/pcm', rate: 24_000 },
        output: { voice: 'alloy' },
      },
      delegation: {
        type: 'responses',
        responses: {
          model: 'gpt-5.2',
          instructions: context.instructions,
          tools: [
            {
              type: 'function',
              name: 'lookup',
              description: 'Looks up data',
              strict: false,
            },
          ],
        },
      },
    });
    expect(context.instructions).toBe('backend business policy');
  });

  it.each(['gpt-live-1', 'gpt-live-1-2026-10-01', 'gpt-live-1.1'])(
    'preserves an explicit %s model without changing the Responses model',
    (modelId) => {
      const prepared = buildGPTLiveSessionConfig(context, {
        modelId,
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'frontend voice policy',
      });
      expect(prepared.session.model).toBe(modelId);
      expect(prepared.session.delegation.responses.model).toBe('gpt-5.2');
    },
  );

  it('does not require optional tool parameters through strict mode', () => {
    const prepared = buildGPTLiveSessionConfig(
      {
        ...context,
        tools: [
          {
            name: 'getTime',
            inputSchema: {
              type: 'object',
              properties: {
                timezone: { type: ['string', 'null'], default: null },
              },
            },
          },
        ],
      },
      {
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'voice policy',
      },
    );

    expect(prepared.session.delegation).toMatchObject({
      type: 'responses',
      responses: {
        tools: [
          {
            name: 'getTime',
            strict: false,
            parameters: {
              properties: { timezone: { default: null } },
            },
          },
        ],
      },
    });
  });

  it('projects only representable text history in canonical order', () => {
    const prepared = buildGPTLiveSessionConfig(context, {
      responsesModel: 'gpt-5.2',
      frontendInstructions: 'voice policy',
    });

    expect(prepared.session.input).toEqual([
      {
        type: 'message',
        role: 'developer',
        status: 'completed',
        content: [{ type: 'input_text', text: 'prior developer context' }],
      },
      {
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text: 'first question' }],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'first answer\n[Prior tool call lookup (lookup-1): {"query":"first"}]',
          },
        ],
      },
      {
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [
          {
            type: 'input_text',
            text: '[Prior tool result lookup (lookup-1): {"type":"json","value":{"found":true}}]',
          },
        ],
      },
      {
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [{ type: 'input_text', text: 'latest question' }],
      },
    ]);
  });

  it('retains the newest representable messages within explicit bounds', () => {
    const prepared = buildGPTLiveSessionConfig(context, {
      responsesModel: 'gpt-5.2',
      frontendInstructions: 'voice policy',
      maxHistoryTokens: 45,
    });

    expect(prepared.omittedHistoryMessages).toBe(3);
    expect(prepared.session.input?.map((item) => item.role)).toEqual([
      'user',
      'user',
    ]);
  });

  it('retains more than 128 messages within the 7,000-token default budget', () => {
    const messages: ModelMessage[] = Array.from({ length: 150 }, () => ({
      role: 'user',
      content: 'history '.repeat(25),
    }));
    const prepared = buildGPTLiveSessionConfig(
      { ...context, messages },
      { responsesModel: 'gpt-5.2', frontendInstructions: 'voice' },
    );
    expect(prepared.session.input).toHaveLength(150);
    expect(prepared.omittedHistoryMessages).toBe(0);
  });

  it('caps >8,192-token history below the provider initial-items limit while retaining summary and newest tail', () => {
    const summary = '# summary\ncontent: |\n~ Earlier context summary';
    const messages: ModelMessage[] = [
      { role: 'user', content: summary },
      ...Array.from({ length: 120 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `turn-${index} ${'history '.repeat(100)}`,
      })),
      { role: 'user', content: 'latest user turn' },
    ];

    const defaultPrepared = buildGPTLiveSessionConfig(
      { ...context, messages },
      { responsesModel: 'gpt-5.2', frontendInstructions: 'voice' },
    );
    expect(defaultPrepared.omittedHistoryMessages).toBeGreaterThan(0);
    expect(defaultPrepared.session.input[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'input_text', text: summary }],
    });
    expect(defaultPrepared.session.input.at(-1)).toMatchObject({
      role: 'user',
      content: [{ type: 'input_text', text: 'latest user turn' }],
    });
    // Default 7,000-token budget retains the summary + newest ~65 turns (~109 tokens each) < 7,000 tokens
    expect(defaultPrepared.session.input.length).toBeLessThan(70);

    expect(DEFAULT_MAX_HISTORY_TOKENS).toBe(7_000);
    expect(GPT_LIVE_MAX_INITIAL_ITEM_TOKENS).toBe(7_000);

    for (const override of [8_192, 32_000]) {
      const cappedOverridePrepared = buildGPTLiveSessionConfig(
        { ...context, messages },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
          maxHistoryTokens: override,
        },
      );
      expect(cappedOverridePrepared.omittedHistoryMessages).toBe(
        defaultPrepared.omittedHistoryMessages,
      );
      expect(cappedOverridePrepared.session.input).toEqual(
        defaultPrepared.session.input,
      );
    }
  });

  it('fails closed when the newest history message alone exceeds the 7,000-token initial-items cap', () => {
    for (const override of [8_192, 32_000]) {
      expect(() =>
        buildGPTLiveSessionConfig(
          {
            ...context,
            messages: [{ role: 'user', content: 'token '.repeat(7_100) }],
          },
          {
            responsesModel: 'gpt-5.2',
            frontendInstructions: 'voice',
            maxHistoryTokens: override,
          },
        ),
      ).toThrow('Newest GPT-Live history message exceeds token budget');
    }
  });

  it.each([false, true])(
    'retains a contiguous newest tail with summary pinning %j',
    (withSummary) => {
      const summary = '<summary>Earlier context</summary>';
      const messages: ModelMessage[] = [
        ...(withSummary
          ? [{ role: 'assistant' as const, content: summary }]
          : []),
        { role: 'user', content: 'older small message' },
        { role: 'assistant', content: 'large middle message '.repeat(100) },
        { role: 'user', content: 'recent question' },
        { role: 'assistant', content: 'newest answer' },
      ];
      const prepared = buildGPTLiveSessionConfig(
        { ...context, messages },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
          maxHistoryTokens: 60,
        },
      );
      expect(
        prepared.session.input.map((item) => item.content[0].text),
      ).toEqual([
        ...(withSummary ? [summary] : []),
        'recent question',
        'newest answer',
      ]);
      if (withSummary)
        expect(prepared.session.input[0]?.role).toBe('assistant');
      expect(prepared.omittedHistoryMessages).toBe(2);
    },
  );

  it('pins compaction summary when prepended with transformer context', () => {
    const summary =
      'time\n¦Saturday, 17.10.2026, 11:35\n\ntimezone\n¦UTC, UTC, +00:00\n\nsummary\n¦Earlier context';
    const messages: ModelMessage[] = [
      { role: 'assistant', content: summary },
      { role: 'user', content: 'older small message' },
      { role: 'assistant', content: 'large middle message '.repeat(100) },
      { role: 'user', content: 'recent question' },
      { role: 'assistant', content: 'newest answer' },
    ];
    const prepared = buildGPTLiveSessionConfig(
      { ...context, messages },
      {
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'voice',
        maxHistoryTokens: 90,
      },
    );
    expect(prepared.session.input.map((item) => item.content[0].text)).toEqual([
      summary,
      'recent question',
      'newest answer',
    ]);
    expect(prepared.session.input[0]?.role).toBe('assistant');
    expect(prepared.omittedHistoryMessages).toBe(2);
  });

  it.each(['context '.repeat(20), 'x'.repeat(131_073)])(
    'retains the newest message when the summary cannot fit (%#)',
    (summaryText) => {
      const prepared = buildGPTLiveSessionConfig(
        {
          ...context,
          messages: [
            { role: 'assistant', content: `<summary>${summaryText}</summary>` },
            { role: 'user', content: 'newest' },
          ],
        },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
          maxHistoryTokens: 40,
        },
      );
      expect(prepared.session.input).toMatchObject([
        { role: 'user', content: [{ text: 'newest' }] },
      ]);
      expect(prepared.omittedHistoryMessages).toBe(1);
    },
  );

  it('bounds ordinary history text before tokenization', () => {
    const oversized = 'x'.repeat(131_073);
    const prepared = buildGPTLiveSessionConfig(
      {
        ...context,
        messages: [
          { role: 'user', content: 'older small message' },
          { role: 'user', content: oversized },
          { role: 'user', content: 'newest' },
        ],
      },
      {
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'voice',
      },
    );
    expect(prepared.omittedHistoryMessages).toBe(2);
    expect(prepared.session.input).toMatchObject([
      { content: [{ text: 'newest' }] },
    ]);

    expect(() =>
      buildGPTLiveSessionConfig(
        { ...context, messages: [{ role: 'user', content: oversized }] },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
        },
      ),
    ).toThrow('Newest GPT-Live history message');
  });

  it('uses compact tool value serialization and bounds text before tokenization', () => {
    const prepared = buildGPTLiveSessionConfig(
      {
        ...context,
        messages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'large-call',
                toolName: 'large',
                input: { value: 'x'.repeat(1_000_000) },
              },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'large-call',
                toolName: 'large',
                output: {
                  type: 'json',
                  value: { first: 'a'.repeat(600), second: 'b'.repeat(600) },
                },
              },
            ],
          },
        ],
      },
      {
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'voice',
      },
    );

    expect(prepared.session.input[0]?.content[0].text).toBe(
      `[Prior tool call large (large-call): {"value":"${'x'.repeat(600)}"}]`,
    );
    const compactOutput = JSON.stringify({
      type: 'json',
      value: { first: 'a'.repeat(600), second: 'b'.repeat(600) },
    });
    expect(prepared.session.input[1]?.content[0].text).toBe(
      `[Prior tool result large (large-call): ${compactOutput.slice(0, 1_000)}…]`,
    );
  });

  it('preserves own prototype keys in bounded tool history values', () => {
    const input = JSON.parse('{"__proto__":"preserved"}') as Record<
      string,
      unknown
    >;
    const prepared = buildGPTLiveSessionConfig(
      {
        ...context,
        messages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'prototype-call',
                toolName: 'prototype',
                input,
              },
            ],
          },
        ],
      },
      {
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'voice',
      },
    );

    expect(prepared.session.input[0]?.content[0].text).toContain(
      '"__proto__":"preserved"',
    );
  });

  it.each(['a', 'é', '"', '\n'])(
    'retains maximum-size %j context after long history under the default budget',
    (character) => {
      // Repeat until adding another character would cross the 4096-byte boundary.
      let text = 'x';
      while (
        new TextEncoder().encode(JSON.stringify({ text: text + character }))
          .length <= 4096
      )
        text += character;
      const externalContext = RealtimeMediaSessionContextSchema.parse({ text });
      const history: ModelMessage[] = Array.from({ length: 200 }, () => ({
        role: 'user',
        content: 'old history '.repeat(100),
      }));
      const messages = appendExternalInteractionContext(history, {
        namespace: 'n'.repeat(300),
        externalSessionId: 's'.repeat(300),
        externalContext,
      });
      const prepared = buildGPTLiveSessionConfig(
        { ...context, messages },
        { responsesModel: 'gpt-5.2', frontendInstructions: 'voice' },
      );
      expect(prepared.omittedHistoryMessages).toBeGreaterThan(0);
      expect(prepared.session.input.at(-1)).toEqual({
        status: 'completed',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: messages.at(-1)?.content }],
      });
      expect(prepared.session.delegation.responses.instructions).toBe(
        context.instructions,
      );
    },
    15_000,
  );

  it('fails closed when the newest history message exceeds its budget', () => {
    expect(() =>
      buildGPTLiveSessionConfig(
        {
          ...context,
          messages: [{ role: 'user', content: 'newest message is too large' }],
        },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
          maxHistoryTokens: 1,
        },
      ),
    ).toThrow('Newest GPT-Live history message');
  });

  it('fails closed when instruction budgets are exceeded', () => {
    expect(() =>
      buildGPTLiveSessionConfig(context, {
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'too many words',
        maxFrontendInstructionTokens: 1,
      }),
    ).toThrow('frontend instructions');
    expect(() =>
      buildGPTLiveSessionConfig(
        {
          ...context,
          instructions: 'too many context words for speaking session',
        },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
          maxFrontendInstructionTokens: 2,
        },
      ),
    ).toThrow('frontend instructions');
    expect(() =>
      buildGPTLiveSessionConfig(
        {
          ...context,
          instructions: 'too many backend words',
        },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
          maxBackendInstructionTokens: 1,
        },
      ),
    ).toThrow('backend instructions');
  });

  it.each([
    ['maxFrontendInstructionTokens', 'frontend instructions'],
    ['maxBackendInstructionTokens', 'backend instructions'],
  ] as const)('counts assembled instructions toward %s', (budget, error) => {
    expect(() =>
      buildGPTLiveSessionConfig(
        { ...context, instructions: 'instruction '.repeat(100) },
        {
          responsesModel: 'gpt-5.2',
          frontendInstructions: 'voice',
          [budget]: 20,
        },
      ),
    ).toThrow(error);
  });

  it('collects text while dropping unsupported history content', () => {
    const messages: ModelMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'visible' },
          { type: 'file', data: 'ignored', mediaType: 'text/plain' },
        ],
      },
    ];
    const prepared = buildGPTLiveSessionConfig(
      { ...context, messages },
      {
        responsesModel: 'gpt-5.2',
        frontendInstructions: 'voice',
      },
    );
    expect(prepared.session.input?.[0]?.content).toEqual([
      { type: 'input_text', text: 'visible' },
    ]);
  });
});

describe('GPT-Live protocol state', () => {
  it('retains granular calls when a terminal snapshot has no output', () => {
    const state = createGPTLiveProtocolState();
    state.apply(parseLiveServerEvent(delegation));
    state.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'call-1',
            name: 'lookup',
            arguments: '{}',
          },
        }),
      ),
    );
    state.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.completed',
          response: { id: 'response-1', output: [] },
        }),
      ),
    );

    expect(state.response('response-1')).toEqual({
      delegationId: 'delegation-1',
      responseId: 'response-1',
      offsetMs: 120,
      status: 'completed',
      calls: [
        {
          callId: 'call-1',
          name: 'lookup',
          argumentsJson: '{}',
        },
      ],
    });
  });

  it('uses the nested Responses lifecycle ID as the authoritative ID', () => {
    const state = createGPTLiveProtocolState();
    state.apply(parseLiveServerEvent(delegation));
    state.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.created',
          response: { id: 'response-actual' },
        }),
      ),
    );
    state.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.completed',
          response: { id: 'response-actual' },
        }),
      ),
    );

    expect(state.response('response-1')).toBeUndefined();
    expect(state.response('response-actual')).toMatchObject({
      delegationId: 'delegation-1',
      responseId: 'response-actual',
      status: 'completed',
    });
  });

  it('deduplicates exact events and rejects changed opaque associations', () => {
    const state = createGPTLiveProtocolState();
    const parsedDelegation = parseLiveServerEvent(delegation);
    state.apply(parsedDelegation);
    state.apply(parsedDelegation);
    expect(() =>
      state.apply(
        parseLiveServerEvent({
          ...delegation,
          delegation: {
            ...delegation.delegation,
            response_id: 'response-other',
          },
        }),
      ),
    ).toThrow('changed response association');
    expect(() =>
      state.apply(
        parseLiveServerEvent(
          responseEvent({
            type: 'response.completed',
            response: { id: 'response-other' },
          }),
        ),
      ),
    ).toThrow('does not match delegation');
  });

  it('records failed response errors and terminal snapshots', () => {
    const errorState = createGPTLiveProtocolState();
    errorState.apply(parseLiveServerEvent(delegation));
    errorState.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'error',
          code: 'backend_error',
          message: 'failed',
        }),
      ),
    );
    expect(errorState.response('response-1')?.status).toBe('failed');

    const terminalState = createGPTLiveProtocolState();
    terminalState.apply(parseLiveServerEvent(delegation));
    terminalState.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.failed',
          response: { id: 'response-1' },
        }),
      ),
    );
    expect(terminalState.response('response-1')?.status).toBe('failed');
  });

  it('keeps a terminal status when a conflicting later error arrives', () => {
    const state = createGPTLiveProtocolState();
    state.apply(parseLiveServerEvent(delegation));
    state.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.completed',
          response: { id: 'response-1' },
        }),
      ),
    );
    state.apply(
      parseLiveServerEvent(
        responseEvent({ type: 'error', code: 'late', message: 'late error' }),
      ),
    );
    expect(state.response('response-1')?.status).toBe('completed');
  });

  it('rejects unknown delegations and bounded-state overflow', () => {
    const state = createGPTLiveProtocolState({
      maxResponses: 1,
      maxCallsPerResponse: 1,
    });
    expect(() =>
      state.apply(
        parseLiveServerEvent(
          responseEvent({
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              call_id: 'call-1',
              name: 'lookup',
              arguments: '{}',
            },
          }),
        ),
      ),
    ).toThrow('unknown delegation');
    state.apply(parseLiveServerEvent(delegation));
    state.apply(
      parseLiveServerEvent(
        responseEvent({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'call-1',
            name: 'lookup',
            arguments: '{}',
          },
        }),
      ),
    );
    expect(() =>
      state.apply(
        parseLiveServerEvent(
          responseEvent({
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              call_id: 'call-2',
              name: 'lookup',
              arguments: '{}',
            },
          }),
        ),
      ),
    ).toThrow('function call state limit');
    expect(() =>
      state.apply(
        parseLiveServerEvent({
          ...delegation,
          delegation: {
            ...delegation.delegation,
            id: 'delegation-2',
            response_id: 'response-2',
          },
        }),
      ),
    ).toThrow('response state limit');
  });
});
