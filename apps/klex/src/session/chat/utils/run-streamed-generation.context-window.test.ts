import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { APICallError, jsonSchema, type ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { assembleInferenceInstructions } from '@/session/interaction';
import { isContextOverflowError } from '@/utils/llm';

import { testLogger as logger } from '../test-helpers';
import type { AgentTools } from '../tools';
import { runStreamedGeneration } from './run-streamed-generation';

function replyModel(inputTokens = 100) {
  const parts: LanguageModelV4StreamPart[] = [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'ok' },
    { type: 'text-end', id: 't' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: {
          total: inputTokens,
          noCache: inputTokens,
          cacheRead: 0,
          cacheWrite: 0,
        },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    },
  ];
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    }),
  });
}

/** A tool whose JSON schema serializes to about `chars` characters. */
function bigTool(chars: number, asPromise = false) {
  const schema = {
    type: 'object' as const,
    properties: {
      value: { type: 'string' as const, description: 'x'.repeat(chars) },
    },
  };
  return {
    description: 'A tool with a long schema.',
    inputSchema: jsonSchema(asPromise ? Promise.resolve(schema) : schema),
  };
}

async function send(options: {
  tools: Record<string, unknown>;
  contextSize: number;
  messages?: ModelMessage[];
  model?: MockLanguageModelV4;
}) {
  const model = options.model ?? replyModel();
  const outcome = await runStreamedGeneration({
    model,
    tools: options.tools as AgentTools,
    modelMessages: options.messages ?? [{ role: 'user', content: 'Hello.' }],
    onUpdate: () => undefined,
    abortSignal: new AbortController().signal,
    logger,
    modelContext: { providerType: 'test', providerId: 'test', modelId: 'm' },
    sessionId: 'context-window-test',
    compacted: false,
    basePrompt: 'You are a test bot.',
    contextSize: options.contextSize,
  }).then(
    (result) => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  );
  return { ...outcome, calls: model.doStreamCalls.length };
}

describe('pre-send size check counts tool definitions (step 2)', () => {
  it('does not send a request whose tool definitions alone exceed the window (T9)', async () => {
    const sent = await send({
      tools: { lookup: bigTool(40_000) },
      contextSize: 8_000,
    });

    expect(sent.calls).toBe(0);
    expect(APICallError.isInstance(sent.error)).toBe(true);
    expect(isContextOverflowError(sent.error)).toBe(true);
  });

  it('counts a tool schema given as a promise (T9)', async () => {
    const sent = await send({
      tools: { lookup: bigTool(40_000, true) },
      contextSize: 8_000,
    });

    expect(sent.calls).toBe(0);
    expect(isContextOverflowError(sent.error)).toBe(true);
  });

  it('refuses a request whose 200 KB schema cannot fit (O41)', async () => {
    const sent = await send({
      tools: { huge: bigTool(200_000) },
      contextSize: 32_768,
    });

    expect(sent.calls).toBe(0);
    expect(isContextOverflowError(sent.error)).toBe(true);
  });

  it('sends a request with no tools that fits (O40)', async () => {
    const sent = await send({ tools: {}, contextSize: 8_000 });

    expect(sent.error).toBeUndefined();
    expect(sent.calls).toBe(1);
  });

  it('sends a request whose tools fit with room to spare', async () => {
    const sent = await send({
      tools: { lookup: bigTool(4_000) },
      contextSize: 8_000,
    });

    expect(sent.error).toBeUndefined();
    expect(sent.calls).toBe(1);
  });

  it('counts a tool whose schema cannot be turned into JSON by its description, without throwing (O42)', async () => {
    const cyclic: Record<string, unknown> = { type: 'object' };
    cyclic.self = cyclic;
    const sent = await send({
      tools: {
        odd: {
          description: 'd'.repeat(40_000),
          inputSchema: jsonSchema(cyclic as never),
        },
      },
      contextSize: 8_000,
    });

    expect(sent.calls).toBe(0);
    expect(isContextOverflowError(sent.error)).toBe(true);
  });
});

async function sendWithPrompt(options: {
  basePrompt: string;
  contextSize: number;
  tools?: Record<string, unknown>;
  contextSizeRemediation?: string;
  maxContextSize?: number;
}) {
  const model = replyModel();
  const outcome = await runStreamedGeneration({
    model,
    tools: (options.tools ?? {}) as AgentTools,
    modelMessages: [{ role: 'user', content: 'Hello.' }],
    onUpdate: () => undefined,
    abortSignal: new AbortController().signal,
    logger,
    modelContext: { providerType: 'test', providerId: 'test', modelId: 'm' },
    sessionId: 'context-window-test',
    compacted: false,
    basePrompt: options.basePrompt,
    contextSize: options.contextSize,
    ...(options.contextSizeRemediation !== undefined && {
      contextSizeRemediation: options.contextSizeRemediation,
    }),
    ...(options.maxContextSize !== undefined && {
      maxContextSize: options.maxContextSize,
    }),
  } as Parameters<typeof runStreamedGeneration>[0]).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { error: outcome, calls: model.doStreamCalls.length };
}

/** A base prompt whose assembled instructions are exactly `tokens` long. */
function promptOfTokens(tokens: number): string {
  let prompt = 'x'.repeat(tokens * 4);
  while (
    Math.ceil(assembleInferenceInstructions(prompt, []).length / 4) > tokens
  )
    prompt = prompt.slice(0, -4);
  return prompt;
}

describe('fixed part too big for the window (step 8)', () => {
  it('does not send a request whose system prompt and tools leave no room, and says how big a window is needed (T14)', async () => {
    const sent = await sendWithPrompt({
      basePrompt: promptOfTokens(7_000),
      contextSize: 7_000,
      contextSizeRemediation:
        'Set OLLAMA_CONTEXT_LENGTH before starting Ollama.',
    });

    expect(sent.calls).toBe(0);
    expect(isContextOverflowError(sent.error)).toBe(true);
    const message = (sent.error as Error).message;
    expect(message).toMatch(/system prompt and tools/);
    expect(message).toMatch(/16384|16,384/);
    expect(message).toContain(
      'Set OLLAMA_CONTEXT_LENGTH before starting Ollama.',
    );
  });

  it('suggests a window of at least twice the fixed part, as a power of two', async () => {
    const sent = await sendWithPrompt({
      basePrompt: promptOfTokens(13_500),
      contextSize: 4_096,
    });

    expect(sent.calls).toBe(0);
    expect((sent.error as Error).message).toMatch(/32768|32,768/);
  });

  it('sends a request whose fixed part leaves exactly the minimum room (O47)', async () => {
    let fixed = 6_000;
    while ((fixed + 2_048) % 6 !== 0) fixed += 1;
    const contextSize = ((fixed + 2_048) * 5) / 6;

    const atLimit = await sendWithPrompt({
      basePrompt: promptOfTokens(fixed),
      contextSize,
    });
    const overLimit = await sendWithPrompt({
      basePrompt: promptOfTokens(fixed + 6),
      contextSize,
    });

    expect(atLimit.error).toBeUndefined();
    expect(atLimit.calls).toBe(1);
    expect(overLimit.calls).toBe(0);
    expect(isContextOverflowError(overLimit.error)).toBe(true);
  });

  it('says to choose a bigger model when even its maximum is too small (O48)', async () => {
    const sent = await sendWithPrompt({
      basePrompt: promptOfTokens(7_000),
      contextSize: 4_096,
      maxContextSize: 8_192,
      contextSizeRemediation:
        'Set OLLAMA_CONTEXT_LENGTH before starting Ollama.',
    });

    expect(sent.calls).toBe(0);
    const message = (sent.error as Error).message;
    expect(message).toMatch(/at most 8192|at most 8,192/);
    expect(message).toMatch(/bigger window/);
    expect(message).not.toContain('OLLAMA_CONTEXT_LENGTH');
  });

  it('counts tools in the fixed part', async () => {
    const sent = await sendWithPrompt({
      basePrompt: 'Short prompt.',
      contextSize: 7_000,
      tools: { lookup: bigTool(28_000) },
    });

    expect(sent.calls).toBe(0);
    expect((sent.error as Error).message).toMatch(/system prompt and tools/);
  });
});

async function sendLong(options: {
  reportedInputTokens: number | undefined;
  silentlyTruncatesInput?: boolean;
  promptTokens?: number;
}) {
  const model = replyModel(options.reportedInputTokens ?? 0);
  if (options.reportedInputTokens === undefined)
    model.doStream = async () => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'text-start', id: 't' });
          controller.enqueue({ type: 'text-delta', id: 't', delta: 'ok' });
          controller.enqueue({ type: 'text-end', id: 't' });
          controller.enqueue({
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: {
                total: undefined,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    });
  const outcome = await runStreamedGeneration({
    model,
    tools: {} as AgentTools,
    modelMessages: [
      {
        role: 'user',
        content: 'y'.repeat((options.promptTokens ?? 13_500) * 4),
      },
    ],
    onUpdate: () => undefined,
    abortSignal: new AbortController().signal,
    logger,
    modelContext: { providerType: 'test', providerId: 'test', modelId: 'm' },
    sessionId: 'context-window-test',
    compacted: false,
    basePrompt: 'You are a test bot.',
    contextSize: 200_000,
    ...(options.silentlyTruncatesInput !== undefined && {
      silentlyTruncatesInput: options.silentlyTruncatesInput,
    }),
  } as Parameters<typeof runStreamedGeneration>[0]).then(
    () => undefined,
    (error: unknown) => error,
  );
  return outcome;
}

describe('a request the provider cut without saying so (step 9)', () => {
  it('is a context overflow, not a success, for a provider that cuts silently (T8)', async () => {
    const error = await sendLong({
      reportedInputTokens: 2_050,
      silentlyTruncatesInput: true,
    });

    expect(isContextOverflowError(error)).toBe(true);
    expect((error as Error).message).toMatch(/2050/);
  });

  it('is left alone for a provider that reports overflows itself', async () => {
    expect(await sendLong({ reportedInputTokens: 2_050 })).toBeUndefined();
  });

  it.each([
    ['no input tokens reported (O44)', undefined],
    ['zero input tokens reported (O44)', 0],
    ['more input tokens than estimated (O45)', 20_000],
    ['a count close to the estimate', 9_000],
    ['a count half the estimate, as JSON-heavy prompts measure live', 7_100],
  ])('is not a cut with %s', async (_name, reportedInputTokens) => {
    expect(
      await sendLong({ reportedInputTokens, silentlyTruncatesInput: true }),
    ).toBeUndefined();
  });

  it('does not call a small request cut when the gap is under 1,000 tokens', async () => {
    expect(
      await sendLong({
        reportedInputTokens: 50,
        promptTokens: 100,
        silentlyTruncatesInput: true,
      }),
    ).toBeUndefined();
  });
});

function cutReplyModel(options: {
  cacheRead: number | undefined;
  toolCall?: boolean;
}) {
  const parts: LanguageModelV4StreamPart[] = [
    ...(options.toolCall
      ? [
          {
            type: 'tool-call' as const,
            toolCallId: 'call-1',
            toolName: 'send',
            input: JSON.stringify({ text: 'hi' }),
          },
        ]
      : [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'ok' },
          { type: 'text-end' as const, id: 't' },
        ]),
    {
      type: 'finish',
      finishReason: options.toolCall
        ? { unified: 'tool-calls', raw: 'tool_calls' }
        : { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: {
          total: 2_050,
          noCache: 2_050,
          cacheRead: options.cacheRead,
          cacheWrite: undefined,
        },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    },
  ];
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    }),
  });
}

const sendTool = {
  send: {
    description: 'Send a message.',
    inputSchema: jsonSchema({
      type: 'object',
      properties: { text: { type: 'string' } },
    }),
  },
};

async function sendCut(
  model: MockLanguageModelV4,
  tools = {},
  hasStartedToolCalls?: () => boolean,
) {
  return runStreamedGeneration({
    model,
    tools: tools as AgentTools,
    modelMessages: [{ role: 'user', content: 'y'.repeat(13_500 * 4) }],
    onUpdate: () => undefined,
    abortSignal: new AbortController().signal,
    logger,
    modelContext: { providerType: 'test', providerId: 'test', modelId: 'm' },
    sessionId: 'context-window-test',
    compacted: false,
    basePrompt: 'You are a test bot.',
    contextSize: 200_000,
    silentlyTruncatesInput: true,
    hasStartedToolCalls,
  } as Parameters<typeof runStreamedGeneration>[0]).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe('self-review: when a low input count can be trusted (step 9)', () => {
  it('does not call a reply cut when the provider does not say how much of the prompt it served from cache', async () => {
    expect(
      await sendCut(cutReplyModel({ cacheRead: undefined })),
    ).toBeUndefined();
  });

  it('keeps a cut reply whose tool calls already ran, so they do not run again on a retry', async () => {
    expect(
      await sendCut(
        cutReplyModel({ cacheRead: 0, toolCall: true }),
        sendTool,
        () => true,
      ),
    ).toBeUndefined();
  });

  it('calls a reply cut when none of its tool calls ran', async () => {
    expect(
      isContextOverflowError(
        await sendCut(
          cutReplyModel({ cacheRead: 0, toolCall: true }),
          sendTool,
          () => false,
        ),
      ),
    ).toBe(true);
  });

  it('still calls a reply without tool calls cut when the cache count is reported', async () => {
    expect(
      isContextOverflowError(await sendCut(cutReplyModel({ cacheRead: 0 }))),
    ).toBe(true);
  });
});
