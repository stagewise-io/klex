import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { APICallError, jsonSchema, type ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';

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
