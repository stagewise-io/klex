import { APICallError } from '@ai-sdk/provider';
import { INVALID_SPAN_CONTEXT, trace } from '@opentelemetry/api';
import {
  EmptyResponseBodyError,
  InvalidToolInputError,
  type LanguageModel,
  NoOutputGeneratedError,
  readUIMessageStream,
  streamText,
  toUIMessageStream,
} from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { assembleInferenceInstructions } from '@/session/interaction';
import { classifyGenerationError } from '@/utils/llm';

import type { ExtendedUIMessage } from '../message-types';
import { testLogger as logger } from '../test-helpers';
import type { AgentTools } from '../tools';
import { EmptyStopError } from './empty-stop-error';
import {
  attachStreamError,
  runStreamedGeneration,
} from './run-streamed-generation';

// --- mocks (hoisted by vitest) ---

vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>();
  return {
    ...actual,
    streamText: vi.fn(),
    toUIMessageStream: vi.fn(),
    readUIMessageStream: vi.fn(),
  };
});

vi.mock('./tools-without-execute', () => ({
  toolsWithoutExecute: vi.fn((tools: unknown) => tools),
}));

// --- fixtures ---

const model = {} as LanguageModel;
const tools = {} as AgentTools;
const abortSignal = new AbortController().signal;
const modelContext = {
  providerType: 'openai',
  providerId: 'work',
  modelId: 'test:model',
};

async function* fromArray<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

function setupSuccessResult(opts: {
  messages?: ExtendedUIMessage[];
  finishReason?: string;
  usage?: { inputTokens: number; outputTokens: number };
}) {
  const messages = opts.messages ?? [];
  const finishReason = opts.finishReason ?? 'stop';
  const usage = opts.usage ?? { inputTokens: 10, outputTokens: 5 };
  const mockStream = Symbol('mock-stream');

  vi.mocked(streamText).mockReturnValue({
    stream: mockStream,
    finishReason: Promise.resolve(finishReason as never),
    rawFinishReason: Promise.resolve(undefined),
    usage: Promise.resolve(usage as never),
  } as never);
  vi.mocked(toUIMessageStream).mockReturnValue(mockStream as never);
  vi.mocked(readUIMessageStream).mockImplementation((({
    message,
  }: {
    message: ExtendedUIMessage;
  }) => fromArray(messages.length > 0 ? messages : [message])) as never);
}

// --- tests ---

it.each([1, 128_000])(
  'reports context budget before preflight for a %i token window',
  async (contextSize) => {
    vi.clearAllMocks();
    const span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    const event = vi.spyOn(span, 'addEvent');
    const current = vi.spyOn(trace, 'getActiveSpan').mockReturnValue(span);
    const basePrompt = 'Reply briefly.';
    try {
      setupSuccessResult({
        messages: [
          {
            id: 'response',
            role: 'assistant',
            parts: [{ type: 'text', text: 'ok' }],
          },
        ],
      });
      const attempt = runStreamedGeneration({
        model,
        tools,
        abortSignal,
        logger,
        modelContext,
        contextSize,
        basePrompt,
        sessionId: 'test-session',
        compacted: false,
        onUpdate: vi.fn(),
        modelMessages: [{ role: 'user', content: 'hello' }],
      });
      if (contextSize === 1) {
        await expect(attempt).rejects.toThrow('Request not sent');
        expect(streamText).not.toHaveBeenCalled();
      } else {
        await attempt;
        expect(streamText).toHaveBeenCalledOnce();
      }
      expect(event).toHaveBeenCalledWith('step.context_budget', {
        'context.estimatedSystemTokens': Math.ceil(
          assembleInferenceInstructions(basePrompt, []).length / 4,
        ),
        'context.estimatedHistoryTokens': 2,
        'context.estimatedMediaTokens': 0,
        'context.toolPayloadChars': 0,
        'context.otherHistoryChars': 5,
        'context.toolCount': 0,
        'context.windowTokens': contextSize,
      });
    } finally {
      current.mockRestore();
      event.mockRestore();
    }
  },
);

describe('runStreamedGeneration — success', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the final message, finishReason, and usage', async () => {
    const msg = {
      id: 'msg-1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'hello' }],
    } as ExtendedUIMessage;

    setupSuccessResult({
      messages: [msg],
      finishReason: 'stop',
      usage: { inputTokens: 15, outputTokens: 8 },
    });

    const result = await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
    });

    expect(result.message).toBe(msg);
    expect(result.finishReason).toBe('stop');
    expect(result.usage.inputTokens).toBe(15);
    expect(result.usage.outputTokens).toBe(8);
  });

  it('only preserves typed input errors and their exact SDK string within one generation', async () => {
    const inputError = new InvalidToolInputError({
      toolName: 'recall',
      toolInput: '{"scope":""}',
      cause: new Error('scope must name an app'),
    });
    const formatters = [];
    for (let generation = 0; generation < 2; generation++) {
      setupSuccessResult({
        messages: [
          {
            id: 'msg-1',
            role: 'assistant',
            parts: [{ type: 'text', text: 'hello' }],
          },
        ],
      });
      await runStreamedGeneration({
        model,
        modelMessages: [],
        tools,
        onUpdate: vi.fn(),
        abortSignal,
        logger,
        modelContext,
        sessionId: 'test-session',
        compacted: false,
        basePrompt: 'mock system prompt',
      });
      const onError = vi
        .mocked(toUIMessageStream)
        .mock.calls.at(-1)?.[0].onError;
      if (!onError) throw new Error('Expected a stream error formatter');
      formatters.push(onError);
      // A string alone is not evidence of a validation error, even if another
      // generation has already encountered the corresponding typed error.
      expect(onError(inputError.toString())).toBe('An error occurred.');
      expect(onError(inputError)).toBe(inputError.message);
      expect(onError(inputError.toString())).toBe(inputError.message);
      for (const error of [
        new Error('private provider response'),
        'private provider response',
        `${inputError.toString()} with private provider details`,
        { message: inputError.message },
        null,
        undefined,
      ]) {
        expect(onError(error)).toBe('An error occurred.');
      }
    }
    expect(formatters[0]).not.toBe(formatters[1]);
  });

  it('calls onUpdate for each UI message chunk from the stream', async () => {
    const msg1 = {
      id: 'msg-1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'hel' }],
    } as ExtendedUIMessage;
    const msg2 = {
      id: 'msg-1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'hello' }],
    } as ExtendedUIMessage;

    setupSuccessResult({ messages: [msg1, msg2] });

    const onUpdate = vi.fn();
    await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate,
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
    });

    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onUpdate).toHaveBeenNthCalledWith(1, msg1);
    expect(onUpdate).toHaveBeenNthCalledWith(2, msg2);
  });

  it('passes model, tools, messages, and abortSignal to streamText', async () => {
    setupSuccessResult({
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'hello' }],
        } as ExtendedUIMessage,
      ],
    });

    const modelMessages = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ] as never;

    await runStreamedGeneration({
      model,
      modelMessages,
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
    });

    expect(streamText).toHaveBeenCalledOnce();
    const calls = vi.mocked(streamText).mock.calls;
    const call = calls[calls.length - 1] as unknown as [
      Record<string, unknown>,
    ];
    const arg = call[0];
    expect(arg.model).toBe(model);
    expect(arg.messages).toBe(modelMessages);
    expect(arg.abortSignal).toBe(abortSignal);
    // No chunk timeout — it kills long generations when the model
    // pauses between chunks.
    expect(arg.timeout).toBeUndefined();
  });

  it('passes providerOptions to streamText when provided', async () => {
    setupSuccessResult({
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'hello' }],
        } as ExtendedUIMessage,
      ],
    });

    const providerOptions = {
      openai: { reasoningEffort: 'high' },
    } as never;

    await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
      providerOptions,
    });

    const calls = vi.mocked(streamText).mock.calls;
    const call = calls[calls.length - 1] as unknown as [
      Record<string, unknown>,
    ];
    const arg = call[0];
    expect(arg.providerOptions).toEqual(providerOptions);
  });

  it('does not pass providerOptions to streamText when undefined', async () => {
    setupSuccessResult({
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'hello' }],
        } as ExtendedUIMessage,
      ],
    });

    await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
    });

    const calls = vi.mocked(streamText).mock.calls;
    const call = calls[calls.length - 1] as unknown as [
      Record<string, unknown>,
    ];
    const arg = call[0];
    expect(arg.providerOptions).toBeUndefined();
  });

  it('passes sessionId and compacted via runtimeContext to streamText', async () => {
    setupSuccessResult({
      messages: [
        {
          id: 'msg-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'hello' }],
        } as ExtendedUIMessage,
      ],
    });

    await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'session-uuid-123',
      compacted: true,
      basePrompt: 'mock system prompt',
    });

    const calls = vi.mocked(streamText).mock.calls;
    const call = calls[calls.length - 1] as unknown as [
      Record<string, unknown>,
    ];
    const arg = call[0];
    expect(arg.runtimeContext).toEqual({
      'conversation.id': 'session-uuid-123',
      'conversation.compacted': true,
      'conversation.providerType': 'openai',
      'conversation.providerId': 'work',
      'conversation.modelId': 'test:model',
    });
  });

  it('sets error to rawFinishReason when finishReason is "error"', async () => {
    const mockStream = Symbol('mock-stream');
    vi.mocked(streamText).mockReturnValue({
      stream: mockStream,
      finishReason: Promise.resolve('error' as never),
      rawFinishReason: Promise.resolve('rate-limited' as never),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 0 } as never),
    } as never);
    vi.mocked(toUIMessageStream).mockReturnValue(mockStream as never);
    vi.mocked(readUIMessageStream).mockImplementation((({
      message,
    }: {
      message: ExtendedUIMessage;
    }) =>
      fromArray([
        {
          ...message,
          parts: [{ type: 'text' as const, text: 'partial' }],
        },
      ])) as never);

    const result = await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
    });

    expect(result.finishReason).toBe('error');
    expect(result.error).toBe('rate-limited');
  });
});

describe('runStreamedGeneration — empty response', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { allowEmptyStop: undefined, finishReason: 'stop' },
    { allowEmptyStop: false, finishReason: 'stop' },
    { allowEmptyStop: true, finishReason: 'other' },
    { allowEmptyStop: true, finishReason: 'length' },
    { allowEmptyStop: true, finishReason: 'error' },
  ])('rejects empty responses with %j', async (options) => {
    setupSuccessResult({ finishReason: options.finishReason });
    const error = await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: '',
      compacted: false,
      basePrompt: 'mock system prompt',
      allowEmptyStop: options.allowEmptyStop,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmptyResponseBodyError);
    expect(error instanceof EmptyStopError).toBe(
      options.finishReason === 'stop',
    );
  });

  it('preserves provider errors consumed by the UI stream instead of reporting an empty response', async () => {
    setupSuccessResult({ finishReason: 'error' });
    const providerError = new Error('Provider rejected tool schema');
    const implementation = vi.mocked(streamText).getMockImplementation();
    if (implementation === undefined) throw new Error('Missing stream mock');
    vi.mocked(streamText).mockImplementationOnce((options) => {
      void options.onError?.({ error: providerError });
      return implementation(options);
    });
    await expect(
      runStreamedGeneration({
        model,
        modelMessages: [],
        tools,
        abortSignal,
        logger,
        modelContext,
        onUpdate: vi.fn(),
        sessionId: 'provider-error',
        compacted: false,
        basePrompt: 'mock system prompt',
      }),
    ).rejects.toBe(providerError);
  });

  it('returns an empty stop and usage when allowed', async () => {
    const usage = { inputTokens: 15, outputTokens: 0 };
    setupSuccessResult({ usage });
    const result = await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: '',
      compacted: false,
      basePrompt: 'mock system prompt',
      allowEmptyStop: true,
    });
    expect(result).toMatchObject({
      message: { role: 'assistant', parts: [] },
      finishReason: 'stop',
      usage,
    });
  });

  it('throws EmptyResponseBodyError when message has no parts', async () => {
    const mockStream = Symbol('mock-stream');
    vi.mocked(streamText).mockReturnValue({
      stream: mockStream,
      finishReason: Promise.resolve('stop' as never),
      rawFinishReason: Promise.resolve(undefined),
      usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 } as never),
    } as never);
    vi.mocked(toUIMessageStream).mockReturnValue(mockStream as never);
    // readUIMessageStream returns the initial empty message (no parts)
    vi.mocked(readUIMessageStream).mockImplementation((({
      message,
    }: {
      message: ExtendedUIMessage;
    }) => fromArray([message])) as never);

    await expect(
      runStreamedGeneration({
        model,
        modelMessages: [],
        tools,
        onUpdate: vi.fn(),
        abortSignal,
        logger,
        modelContext,
        sessionId: 'test-session',
        compacted: false,
        basePrompt: 'mock system prompt',
      }),
    ).rejects.toThrow('No content received during generation.');
  });
});

describe('runStreamedGeneration — error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('re-throws errors thrown by streamText', async () => {
    vi.mocked(streamText).mockImplementation(() => {
      throw new Error('Model unavailable');
    });

    await expect(
      runStreamedGeneration({
        model,
        modelMessages: [],
        tools,
        onUpdate: vi.fn(),
        abortSignal,
        logger,
        modelContext,
        sessionId: 'test-session',
        compacted: false,
        basePrompt: 'mock system prompt',
      }),
    ).rejects.toThrow('Model unavailable');
  });

  it('re-throws errors from the stream processing loop', async () => {
    vi.mocked(streamText).mockReturnValue({
      stream: Symbol('stream'),
      finishReason: Promise.resolve('stop' as never),
      rawFinishReason: Promise.resolve(undefined),
      usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 } as never),
    } as never);
    vi.mocked(toUIMessageStream).mockReturnValue(Symbol('stream') as never);
    vi.mocked(readUIMessageStream).mockImplementation(() => {
      throw new Error('Stream processing failed');
    });

    await expect(
      runStreamedGeneration({
        model,
        modelMessages: [],
        tools,
        onUpdate: vi.fn(),
        abortSignal,
        logger,
        modelContext,
        sessionId: 'test-session',
        compacted: false,
        basePrompt: 'mock system prompt',
      }),
    ).rejects.toThrow('Stream processing failed');
  });
});

describe('runStreamedGeneration — stream errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const notFound = () =>
    new APICallError({
      message: 'Requested entity was not found.',
      url: 'https://generativelanguage.googleapis.com',
      requestBodyValues: {},
      statusCode: 404,
      isRetryable: false,
    });

  it('attaches the onError provider error to a cause-less NoOutputGeneratedError', async () => {
    const providerError = notFound();
    const mockStream = Symbol('mock-stream');
    vi.mocked(streamText).mockImplementation(((opts: {
      onError?: (e: { error: unknown }) => void;
    }) => {
      opts.onError?.({ error: providerError });
      const noOutput = Promise.reject(new NoOutputGeneratedError());
      noOutput.catch(() => {});
      return {
        stream: mockStream,
        finishReason: noOutput,
        rawFinishReason: noOutput,
        usage: noOutput,
      };
    }) as never);
    vi.mocked(toUIMessageStream).mockReturnValue(mockStream as never);
    vi.mocked(readUIMessageStream).mockImplementation((({
      message,
    }: {
      message: ExtendedUIMessage;
    }) => fromArray([message])) as never);

    const error = await runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
    }).catch((e: unknown) => e);

    expect(NoOutputGeneratedError.isInstance(error)).toBe(true);
    expect((error as Error).cause).toBe(providerError);
    expect(classifyGenerationError(error).isRequestRejected).toBe(true);
  });

  it('leaves errors without a captured stream error unchanged', () => {
    const thrown = new NoOutputGeneratedError();
    expect(attachStreamError(thrown, undefined)).toBe(thrown);
  });

  it('does not replace an existing cause', () => {
    const thrown = new NoOutputGeneratedError({ cause: new Error('original') });
    expect(attachStreamError(thrown, notFound())).toBe(thrown);
  });

  it('leaves non-NoOutputGeneratedError errors unchanged', () => {
    const thrown = new Error('boom');
    expect(attachStreamError(thrown, notFound())).toBe(thrown);
  });
});

describe('runStreamedGeneration — progress and stalls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function start(
    overrides: Partial<Parameters<typeof runStreamedGeneration>[0]> = {},
  ) {
    return runStreamedGeneration({
      model,
      modelMessages: [],
      tools,
      onUpdate: vi.fn(),
      abortSignal,
      logger,
      modelContext,
      sessionId: 'test-session',
      compacted: false,
      basePrompt: 'mock system prompt',
      ...overrides,
    });
  }

  it('reports the response start and only usable output chunks', async () => {
    setupSuccessResult({
      messages: [
        { id: 'm', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] },
      ],
    });
    const onProgress = vi.fn();
    await start({ onProgress });
    const onChunk = vi.mocked(streamText).mock.calls.at(-1)![0].onChunk!;
    const chunks = [
      { type: 'start' },
      { type: 'start-step' },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', text: '' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', text: '' },
      { type: 'text-delta', id: 't', text: 'hi' },
      { type: 'reasoning-delta', id: 'r', text: 'hm' },
      { type: 'tool-input-start', id: 'c', toolName: 'x' },
      { type: 'tool-input-delta', id: 'c', delta: '' },
      { type: 'tool-input-delta', id: 'c', delta: '{' },
      { type: 'tool-call', toolCallId: 'c', toolName: 'x', input: {} },
      { type: 'finish-step' },
    ];
    for (const chunk of chunks) await onChunk({ chunk: chunk as never });
    expect(onProgress.mock.calls).toEqual([
      ['response'],
      ['output'],
      ['output'],
      ['output'],
      ['output'],
    ]);
  });

  it('does not observe chunks without a progress listener', async () => {
    setupSuccessResult({
      messages: [
        { id: 'm', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] },
      ],
    });
    await start();
    expect(vi.mocked(streamText).mock.calls.at(-1)![0].onChunk).toBeUndefined();
  });

  it('rejects a read the provider never settles once the stall signal fires', async () => {
    setupSuccessResult({});
    const close = vi.fn(() => new Promise<never>(() => {}));
    vi.mocked(readUIMessageStream).mockReturnValue({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<never>(() => {}),
        return: close,
      }),
    } as never);
    const stall = new AbortController();
    const reason = new Error('stalled');
    const outcome = start({ stallSignal: stall.signal }).catch(
      (error: unknown) => error,
    );
    await Promise.resolve();
    stall.abort(reason);
    expect(await outcome).toBe(reason);
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects a pending finish once the stall signal fires', async () => {
    setupSuccessResult({
      messages: [
        { id: 'm', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] },
      ],
    });
    vi.mocked(streamText).mockReturnValue({
      stream: Symbol('stream'),
      finishReason: new Promise(() => {}),
    } as never);
    const stall = new AbortController();
    const outcome = start({ stallSignal: stall.signal }).catch(
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    stall.abort(new Error('stalled'));
    expect(await outcome).toEqual(new Error('stalled'));
  });
});
