import type {
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { trace } from '@opentelemetry/api';
import { APICallError, jsonSchema, type ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';

import type { ExtendedUIMessage } from '../message-types';
import { testLogger as logger } from '../test-helpers';
import type { AgentTools } from '../tools';
import { ModelFallbackManager } from '../utils/model-fallback-manager';
import { GenerationRunner } from './generation-runner';

const SENT_TOKENS = 13_500;
const CUT_INPUT_TOKENS = 2_050;

const text: LanguageModelV4StreamPart[] = [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'half an answer' },
  { type: 'text-end', id: 't' },
];
const reasoning: LanguageModelV4StreamPart[] = [
  { type: 'reasoning-start', id: 'r' },
  { type: 'reasoning-delta', id: 'r', delta: 'thinking' },
  { type: 'reasoning-end', id: 'r' },
];
const call = (id: string, input = '{"text":"hi"}') =>
  ({
    type: 'tool-call',
    toolCallId: id,
    toolName: 'send',
    input,
  }) satisfies LanguageModelV4StreamPart;
const unfinishedCall = (id: string): LanguageModelV4StreamPart[] => [
  { type: 'tool-input-start', id, toolName: 'send' },
  { type: 'tool-input-delta', id, delta: '{"text":"h' },
];
const providerCall = (id: string): LanguageModelV4StreamPart => ({
  ...call(id),
  providerExecuted: true,
});
const unfinishedProviderCall = (id: string): LanguageModelV4StreamPart[] => [
  { type: 'tool-input-start', id, toolName: 'send', providerExecuted: true },
  { type: 'tool-input-delta', id, delta: '{"text":"h' },
];

/** Runs one step against a provider that streams `parts`, then finishes. */
async function run(
  parts: LanguageModelV4StreamPart[],
  options: {
    inputTokens?: number;
    finish?: LanguageModelV4FinishReason['unified'];
  } = {},
) {
  const inputTokens = options.inputTokens ?? CUT_INPUT_TOKENS;
  const stream: LanguageModelV4StreamPart[] = [
    ...parts,
    {
      type: 'finish',
      finishReason: { unified: options.finish ?? 'stop', raw: undefined },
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
  const execute = vi.fn(async (_input: unknown) => 'sent');
  const tools = {
    send: {
      description: 'Send a message.',
      inputSchema: jsonSchema({
        type: 'object',
        properties: { text: { type: 'string' } },
      }),
      execute,
    },
  } as unknown as AgentTools;
  const messages: ExtendedUIMessage[] = [];
  const stepSpan = trace.getTracer('test').startSpan('step');
  const result = await new GenerationRunner({
    logger,
    sessionId: 'cut-input-test',
    stepSpan,
    modelMessages: [
      { role: 'user', content: 'y'.repeat(SENT_TOKENS * 4) },
    ] as ModelMessage[],
    messages,
    tools,
    fallbackManager: new ModelFallbackManager({
      logger,
      span: stepSpan,
      sessionId: 'cut-input-test',
      getChatModels: () => ['model-a', 'model-b'] as never,
    }),
    turnInitialFallbackIndex: 0,
    compacted: false,
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const part of stream) controller.enqueue(part);
            controller.close();
          },
        }),
      }),
    }),
    modelContext: { providerType: 'ollama', providerId: 'o', modelId: 'm' },
    extensionSystemPromptParts: [],
    basePrompt: 'You are a test bot.',
    contextSize: 200_000,
    silentlyTruncatesInput: true,
  }).run();
  return { result, messages, execute };
}

describe('a reply to a silently cut prompt, from the stream to the history', () => {
  it.each([
    ['only text', text],
    ['only reasoning', reasoning],
    ['a call still being written', unfinishedCall('a')],
    ['text and a call still being written', [...text, ...unfinishedCall('a')]],
    ['a call whose input is not JSON', [call('a', '{"text":')]],
    ['text and a call to an unknown tool', [...text, unknownTool()]],
    ['a provider call still being written', unfinishedProviderCall('a')],
  ])(
    'drops %s, which ran no tool, and asks for compaction',
    async (_name, parts) => {
      const { result, messages, execute } = await run(parts);

      expect(messages).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        requestRejected: true,
        contextOverflow: true,
        forceNextStep: false,
        toolCalls: [],
      });
    },
  );

  it.each([
    ['one call', [call('a')], 1],
    ['text and one call', [...text, call('a')], 1],
    ['two calls', [call('a'), call('b')], 2],
    [
      'one call and one still being written',
      [call('a'), ...unfinishedCall('b')],
      1,
    ],
    [
      'one call and one whose input is not JSON',
      [call('a'), call('b', '{"text":')],
      1,
    ],
  ])(
    'keeps %s that ran, and runs each only once',
    async (_name, parts, runs) => {
      const { result, messages, execute } = await run(parts, {
        finish: 'tool-calls',
      });

      expect(messages).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(runs);
      expect(
        result.toolCalls.filter(({ state }) => state === 'output-available'),
      ).toHaveLength(runs);
      expect(result.requestRejected).toBe(false);
      expect(result.contextOverflow).toBeUndefined();
    },
  );

  it('keeps a call the provider ran itself (odd input)', async () => {
    const { messages, execute, result } = await run([
      providerCall('a'),
      {
        type: 'tool-result',
        toolCallId: 'a',
        toolName: 'send',
        result: 'sent',
      },
      ...text,
    ]);

    expect(messages).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    expect(result.requestRejected).toBe(false);
  });

  it.each([
    ['text', text, 0],
    ['a call', [call('a')], 1],
  ])(
    'keeps %s when the whole prompt was counted',
    async (_name, parts, runs) => {
      const { result, messages, execute } = await run(parts, {
        inputTokens: SENT_TOKENS,
      });

      expect(messages).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(runs);
      expect(result.requestRejected).toBe(false);
      expect(result.contextOverflow).toBeUndefined();
    },
  );
});

describe('a failure the provider reports itself, with a low token count', () => {
  const failure = (statusCode: number) =>
    new APICallError({
      message: 'The provider failed.',
      url: 'http://ollama.test',
      requestBodyValues: {},
      statusCode,
      isRetryable: false,
    });

  // A provider may end a failed stream with any finish reason.
  const finishes = ['error', 'stop'] as const;

  it.each(
    [401, 429, 500].flatMap((status) =>
      finishes.map((finish) => ({ status, finish })),
    ),
  )(
    'moves to the next model after a $status that finished with $finish',
    async ({ status, finish }) => {
      const { result, messages } = await run(
        [{ type: 'error', error: failure(status) }],
        { finish },
      );

      expect(messages).toEqual([]);
      expect(result.contextOverflow).toBeUndefined();
      expect(result).toMatchObject({
        modelFallbackOccurred: true,
        requestRejected: false,
      });
    },
  );

  it.each(finishes)(
    'does not call a rejected request an overflow (400, %s)',
    async (finish) => {
      const { result } = await run([{ type: 'error', error: failure(400) }], {
        finish,
      });

      expect(result.contextOverflow).toBeUndefined();
      expect(result.requestRejected).toBe(true);
    },
  );

  it('handles a failure after some text like any other provider failure', async () => {
    const { result, messages } = await run(
      [...text, { type: 'error', error: failure(500) }],
      { finish: 'error' },
    );

    expect(messages).toHaveLength(1);
    expect(result.contextOverflow).toBeUndefined();
    expect(result.modelFallbackOccurred).toBe(true);
  });

  it('does not call a failure without details an overflow', async () => {
    const { result } = await run([], { finish: 'error' });

    expect(result.contextOverflow).toBeUndefined();
    expect(result.modelFallbackOccurred).toBe(true);
  });
});

function unknownTool(): LanguageModelV4StreamPart {
  return { ...call('a'), toolName: 'nope' };
}
