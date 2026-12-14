import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenResponses } from '@ai-sdk/open-responses';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { isToolUIPart, type LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { recallInputSchema } from '../extensions/memory/retrieval/retrieval';
import type { ExtendedUIMessage } from '../message-types';
import { testLogger as logger } from '../test-helpers';
import { checkAndFixHistory } from './check-and-fix-history';
import { convertToModelMessagesExtended } from './convert-to-model-messages';
import { runStreamedGeneration } from './run-streamed-generation';

const tools = {
  recall: {
    inputSchema: recallInputSchema,
    execute: vi.fn(async () => 'Recalling...'),
  },
  writeFile: {
    inputSchema: z.object({ content: z.string() }),
    execute: vi.fn(async () => 'Written.'),
  },
};

function toolCallModel(input: string, toolName: keyof typeof tools) {
  const parts: LanguageModelV4StreamPart[] = [
    { type: 'tool-call', toolCallId: 'call-1', toolName, input },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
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

function generate(model: LanguageModel, history: ExtendedUIMessage[]) {
  return convertToModelMessagesExtended(history, {}).then((modelMessages) =>
    runStreamedGeneration({
      model,
      tools,
      modelMessages,
      onUpdate: () => {},
      abortSignal: new AbortController().signal,
      logger,
      modelContext: {
        providerType: 'test',
        providerId: 'test',
        modelId: 'test',
      },
      sessionId: 'tool-call-input-test',
      compacted: false,
      basePrompt: 'Test tool-call replay.',
    }),
  );
}

/** A real tool call, as the model stream turns it into history. */
async function toolCallHistory(
  rawArguments: string,
  toolName: keyof typeof tools = 'recall',
): Promise<ExtendedUIMessage[]> {
  const user: ExtendedUIMessage = {
    id: 'user-1',
    role: 'user',
    parts: [{ type: 'text', text: 'Recall yesterday.' }],
  };
  const { message } = await generate(toolCallModel(rawArguments, toolName), [
    user,
  ]);
  const part = message.parts.find(isToolUIPart);
  if (toolName === 'recall') {
    expect(part?.state).toBe('output-error');
  } else {
    // ToolDispatcher runs valid calls; record its result.
    expect(part?.state).toBe('input-available');
    Object.assign(part ?? {}, {
      state: 'output-available',
      output: 'Written.',
    });
  }
  // Persisted history is JSON; replay what a restarted pod restores.
  return JSON.parse(JSON.stringify([user, message])) as ExtendedUIMessage[];
}

/** Captures request bodies and answers like a provider rejecting them. */
function capturingFetch() {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({ error: { message: 'captured', type: 'test' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  });
  return { bodies, fetch: fetch as unknown as typeof globalThis.fetch };
}

async function replay(model: LanguageModel, history: ExtendedUIMessage[]) {
  await generate(model, history).catch(() => undefined);
}

const responsesAdapters = [
  [
    'open-responses (Klex Cloud)',
    (fetch: typeof globalThis.fetch) =>
      createOpenResponses({
        name: 'klex-cloud',
        url: 'https://gateway.test/v1/responses',
        apiKey: 'test',
        fetch,
      }).languageModel('gpt-test'),
  ],
  [
    'openai (OpenAI provider)',
    (fetch: typeof globalThis.fetch) =>
      createOpenAI({
        baseURL: 'https://gateway.test/v1',
        apiKey: 'test',
        fetch,
      }).languageModel('gpt-test'),
  ],
] as const;

describe.each([
  ['truncated JSON', '{"question": "Yesterd'],
  ['empty arguments', ''],
  ['non-object JSON', '"just a string"'],
  ['concatenated objects', '{"question":"a"}{"question":"b"}'],
])('replaying a malformed tool call (%s)', (_name, rawArguments) => {
  it.each(responsesAdapters)(
    'sends %s function_call arguments that parse as a JSON object',
    async (_adapter, createModel) => {
      const history = await toolCallHistory(rawArguments);
      const { bodies, fetch } = capturingFetch();
      await replay(createModel(fetch), history);

      const input = bodies[0]?.input as Record<string, unknown>[];
      const calls = input.filter((item) => item.type === 'function_call');
      expect(calls).toHaveLength(1);
      const args = calls[0]?.arguments;
      expect(typeof args).toBe('string');
      const parsed: unknown = JSON.parse(args as string);
      expect(parsed).toBeTypeOf('object');
      expect(Array.isArray(parsed)).toBe(false);
      expect(parsed).not.toBeNull();
      // Pairing stays valid: the call keeps its failed result.
      expect(input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_output',
          call_id: calls[0]?.call_id,
        }),
      );
    },
  );

  it('sends Anthropic tool_use input as an object', async () => {
    const history = await toolCallHistory(rawArguments);
    const { bodies, fetch } = capturingFetch();
    await replay(
      createAnthropic({
        baseURL: 'https://gateway.test/v1',
        apiKey: 'test',
        fetch,
      }).languageModel('claude-test'),
      history,
    );

    const messages = bodies[0]?.messages as {
      content: Record<string, unknown>[] | string;
    }[];
    const toolUses = messages
      .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
      .filter((block) => block.type === 'tool_use');
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]?.input).toBeTypeOf('object');
    expect(Array.isArray(toolUses[0]?.input)).toBe(false);
  });

  it('heals the stored tool part so the repaired history is persisted', async () => {
    const history = await toolCallHistory(rawArguments);
    const { repaired } = checkAndFixHistory(history);
    expect(repaired).toContainEqual(
      expect.objectContaining({ toolCallId: 'call-1', kind: 'invalid_input' }),
    );
    const part = history[1]?.parts.find(isToolUIPart);
    expect(part?.input).toBeTypeOf('object');
    expect(part).not.toHaveProperty('rawInput');
    expect(part?.state).toBe('output-error');
    expect(checkAndFixHistory(history).repaired).toEqual([]);
  });
});

/** OpenAI's `function_call.arguments` limit (`string_above_max_length`). */
const OPENAI_MAX_ARGUMENTS_LENGTH = 1_048_576;

describe('replaying valid tool-call arguments above the provider limit', () => {
  // The stuck bot's `input[57].arguments` was 1,976,143 characters.
  const hugeArguments = JSON.stringify({
    content: 'x'.repeat(1_976_143 - '{"content":""}'.length),
  });

  it('starts from valid JSON over 1 MiB', () => {
    expect(hugeArguments.length).toBe(1_976_143);
    expect(() => JSON.parse(hugeArguments)).not.toThrow();
  });

  it.each(responsesAdapters)(
    'sends %s arguments below the limit and keeps the result',
    async (_adapter, createModel) => {
      const history = await toolCallHistory(hugeArguments, 'writeFile');
      const { bodies, fetch } = capturingFetch();
      await replay(createModel(fetch), history);

      const input = bodies[0]?.input as Record<string, unknown>[];
      const calls = input.filter((item) => item.type === 'function_call');
      expect(calls).toHaveLength(1);
      const args = calls[0]?.arguments as string;
      expect(args.length).toBeLessThan(OPENAI_MAX_ARGUMENTS_LENGTH);
      expect(JSON.parse(args)).toMatchObject({
        klexOmittedInput: { originalLength: 1_976_143 },
      });
      expect(input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_output',
          call_id: calls[0]?.call_id,
        }),
      );
    },
  );

  it('heals the stored tool part so the repaired history is persisted', async () => {
    const history = await toolCallHistory(hugeArguments, 'writeFile');
    const { repaired } = checkAndFixHistory(history);
    expect(repaired).toContainEqual(
      expect.objectContaining({
        toolCallId: 'call-1',
        kind: 'oversized_input',
      }),
    );
    const part = history[1]?.parts.find(isToolUIPart);
    expect(part?.state).toBe('output-available');
    expect(JSON.stringify(part?.input).length).toBeLessThan(2_000);
    expect(checkAndFixHistory(history).repaired).toEqual([]);
  });
});

describe('the stuck bot: a malformed runInSandbox call over 1 MiB', () => {
  // Stored as found: the raw text as input, no rawInput, and the SDK's
  // error text embedding the whole payload.
  const rawArguments = `{"code": "${'a'.repeat(1_065_724 - 10)}`;
  const errorText = `Invalid input for tool runInSandbox: AI_JSONParseError: JSON parsing failed: Text: ${rawArguments}`;
  const stuckHistory = (): ExtendedUIMessage[] =>
    JSON.parse(
      JSON.stringify([
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Run it.' }],
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-runInSandbox',
              toolCallId: 'call-57',
              state: 'output-error',
              input: rawArguments,
              rawInput: null,
              errorText,
            },
          ],
        },
      ]),
    ) as ExtendedUIMessage[];

  it('matches the stored shape', () => {
    expect(rawArguments).toHaveLength(1_065_724);
    expect(errorText.length).toBeGreaterThan(OPENAI_MAX_ARGUMENTS_LENGTH);
  });

  it.each(responsesAdapters)(
    'sends %s arguments and output below the limit, still paired',
    async (_adapter, createModel) => {
      const { bodies, fetch } = capturingFetch();
      await replay(createModel(fetch), stuckHistory());

      const input = bodies[0]?.input as Record<string, unknown>[];
      const call = input.find((item) => item.type === 'function_call');
      const result = input.find((item) => item.type === 'function_call_output');
      expect(call?.call_id).toBe('call-57');
      expect(result?.call_id).toBe('call-57');
      const args = call?.arguments as string;
      expect(args.length).toBeLessThan(OPENAI_MAX_ARGUMENTS_LENGTH);
      expect(JSON.parse(args)).toBeTypeOf('object');
      const output = JSON.stringify(result?.output);
      expect(output.length).toBeLessThan(OPENAI_MAX_ARGUMENTS_LENGTH);
      expect(output).toContain('Invalid input for tool runInSandbox');
      expect(output).toContain('characters omitted');
    },
  );

  it('heals the stored part once, keeping it an errored call', () => {
    const history = stuckHistory();
    const { repaired } = checkAndFixHistory(history);
    expect(repaired.map(({ kind }) => kind)).toEqual([
      'oversized_result',
      'oversized_input',
    ]);
    const part = history[1]?.parts[0] as Record<string, unknown>;
    expect(part.state).toBe('output-error');
    expect(JSON.stringify(part.input).length).toBeLessThan(2_000);
    expect(String(part.errorText).length).toBeLessThan(10_000);
    expect(String(part.errorText)).toMatch(
      /^Invalid input for tool runInSandbox: AI_JSONParseError/,
    );
    expect(checkAndFixHistory(history).repaired).toEqual([]);
  });

  it('is also repaired when the history has no user message', async () => {
    const [, assistant] = stuckHistory();
    const messages = await convertToModelMessagesExtended(
      assistant ? [assistant] : [],
      {},
    );
    const call = messages
      .flatMap(({ content }) =>
        typeof content === 'string' ? [] : (content as { type: string }[]),
      )
      .find((part) => part.type === 'tool-call') as
      | { input: unknown }
      | undefined;
    expect(call?.input).toBeTypeOf('object');
    expect(JSON.stringify(call?.input).length).toBeLessThan(2_000);
  });

  it('records a short error text when the model emits such a call', async () => {
    const history = await toolCallHistory(rawArguments);
    const part = history[1]?.parts.find(isToolUIPart);
    expect(part?.state).toBe('output-error');
    const text = (part as { errorText: string }).errorText;
    expect(text.length).toBeLessThanOrEqual(4_100);
    expect(text).toMatch(/^Invalid input for tool recall/);
    expect(text).toContain('characters omitted');
  });
});
