import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  boundToolInputErrorText,
  MAX_REPLAYED_TOOL_INPUT_LENGTH,
  MAX_REPLAYED_TOOL_RESULT_LENGTH,
  repairReplayedToolCalls,
  repairToolCallInput,
  shortenText,
} from './tool-call-input';

describe('repairToolCallInput', () => {
  it('keeps JSON objects', () => {
    expect(repairToolCallInput({ question: 'a', nested: [1] })).toBeNull();
    expect(repairToolCallInput({})).toBeNull();
  });

  it('parses object-shaped JSON text', () => {
    expect(repairToolCallInput('{"question":"a"}')).toEqual({
      input: { question: 'a' },
      reason: 'invalid',
    });
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty text', ''],
    ['truncated JSON', '{"question": "a'],
    ['non-object JSON', '"a"'],
    ['array', [1, 2]],
    ['number', 3],
    ['date', new Date(0)],
    ['BigInt value', { n: 1n }],
  ])('replaces %s with an empty object', (_name, input) => {
    expect(repairToolCallInput(input)).toEqual({
      input: {},
      reason: 'invalid',
    });
  });

  it('replaces cyclic objects', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(repairToolCallInput(cyclic)).toEqual({
      input: {},
      reason: 'invalid',
    });
  });

  it('bounds parsed JSON text by its serialized length', () => {
    const expanding = `{"n":[${Array(13_000).fill('1e20').join(',')}]}`;
    expect(expanding.length).toBeLessThan(MAX_REPLAYED_TOOL_INPUT_LENGTH);
    expect(repairToolCallInput(expanding)?.reason).toBe('oversized');
  });

  it('keeps an object at the length limit', () => {
    const atLimit = {
      a: 'x'.repeat(MAX_REPLAYED_TOOL_INPUT_LENGTH - '{"a":""}'.length),
    };
    expect(JSON.stringify(atLimit)).toHaveLength(
      MAX_REPLAYED_TOOL_INPUT_LENGTH,
    );
    expect(repairToolCallInput(atLimit)).toBeNull();
  });

  it.each([
    ['an object', { content: 'y'.repeat(1_100_000) }],
    ['JSON text', JSON.stringify({ content: 'y'.repeat(1_100_000) })],
    ['unparseable text', `{"content": "${'y'.repeat(1_100_000)}`],
  ])('replaces %s over 1 MiB with a short note', (_name, input) => {
    const repair = repairToolCallInput(input);
    expect(repair?.reason).toBe('oversized');
    const note = repair?.input.klexOmittedInput as Record<string, unknown>;
    expect(note.originalLength).toBeGreaterThan(1_100_000);
    expect(String(note.preview)).toMatch(
      /^\{"content": ?"y+\n…\[\d+ characters omitted\]…\ny+/,
    );
    expect(String(note.preview).length).toBeLessThan(1_100);
    expect(JSON.stringify(repair?.input).length).toBeLessThan(2_000);
  });
});

describe('repairReplayedToolCalls', () => {
  it('repairs client tool calls and keeps unchanged messages', () => {
    const user: ModelMessage = { role: 'user', content: 'hi' };
    const valid: ModelMessage = {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'ok', toolName: 't', input: {} },
      ],
    };
    const broken: ModelMessage = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'calling' },
        { type: 'tool-call', toolCallId: 'bad', toolName: 't', input: '{"a' },
        {
          type: 'tool-call',
          toolCallId: 'provider',
          toolName: 'web_search',
          input: 'raw',
          providerExecuted: true,
        },
      ],
    };
    const { messages, repairedToolCallIds } = repairReplayedToolCalls([
      user,
      valid,
      broken,
    ]);
    expect(repairedToolCallIds).toEqual(['bad']);
    expect(messages[0]).toBe(user);
    expect(messages[1]).toBe(valid);
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'calling' },
        { type: 'tool-call', toolCallId: 'bad', toolName: 't', input: {} },
        {
          type: 'tool-call',
          toolCallId: 'provider',
          toolName: 'web_search',
          input: 'raw',
          providerExecuted: true,
        },
      ],
    });
  });

  it('returns the same array when nothing changed', () => {
    const input: ModelMessage[] = [{ role: 'user', content: 'hi' }];
    expect(repairReplayedToolCalls(input).messages).toBe(input);
  });
});

describe('shortenText', () => {
  it('keeps text up to the limit', () => {
    expect(shortenText('abc', 3)).toBeNull();
  });

  it('keeps the start and the end', () => {
    const text = `start${'x'.repeat(100)}end`;
    expect(shortenText(text, 50, 20)).toBe(
      `start${'x'.repeat(10)}\n…[88 characters omitted]…\nxxend`,
    );
  });

  it('bounds tool-input error text at creation', () => {
    const text = `Invalid input for tool t: ${'y'.repeat(2_000_000)}`;
    expect(boundToolInputErrorText(text).length).toBeLessThan(4_100);
    expect(boundToolInputErrorText('short')).toBe('short');
  });
});

describe('repairReplayedToolCalls tool results', () => {
  const huge = 'z'.repeat(MAX_REPLAYED_TOOL_RESULT_LENGTH + 1);
  const result = (
    output: Extract<
      Extract<ModelMessage, { role: 'tool' }>['content'][number],
      { type: 'tool-result' }
    >['output'],
  ): ModelMessage => ({
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: 'c', toolName: 't', output }],
  });
  const outputOf = (message: ModelMessage | undefined) =>
    (message?.content as { output: { type: string; value: unknown } }[])[0]
      ?.output;

  it.each([
    ['error text', { type: 'error-text' as const, value: huge }, 'error-text'],
    ['text', { type: 'text' as const, value: huge }, 'text'],
    ['JSON', { type: 'json' as const, value: { huge } }, 'text'],
    [
      'error JSON',
      { type: 'error-json' as const, value: { huge } },
      'error-text',
    ],
  ])('shortens oversized %s', (_name, output, type) => {
    const { messages, repairedToolCallIds } = repairReplayedToolCalls([
      result(output),
    ]);
    expect(repairedToolCallIds).toEqual(['c']);
    const repaired = outputOf(messages[0]);
    expect(repaired?.type).toBe(type);
    expect(String(repaired?.value).length).toBeLessThan(10_000);
  });

  it('shortens text content and keeps media', () => {
    const image = {
      type: 'image-data' as const,
      data: 'i'.repeat(2_000_000),
      mediaType: 'image/png',
    };
    const { messages } = repairReplayedToolCalls([
      result({ type: 'content', value: [{ type: 'text', text: huge }, image] }),
    ]);
    const value = outputOf(messages[0])?.value as unknown[];
    expect(String((value[0] as { text: string }).text).length).toBeLessThan(
      10_000,
    );
    expect(value[1]).toBe(image);
  });

  it('bounds text content items together', () => {
    const part = 'w'.repeat(MAX_REPLAYED_TOOL_RESULT_LENGTH / 2);
    const { messages } = repairReplayedToolCalls([
      result({
        type: 'content',
        value: [0, 1, 2, 3].map(() => ({ type: 'text' as const, text: part })),
      }),
    ]);
    const value = outputOf(messages[0])?.value as { text: string }[];
    expect(
      value.reduce((total, { text }) => total + text.length, 0),
    ).toBeLessThan(MAX_REPLAYED_TOOL_RESULT_LENGTH);
  });

  it('keeps results within the limit', () => {
    const input = [result({ type: 'text', value: 'ok' })];
    expect(repairReplayedToolCalls(input).messages).toBe(input);
  });
});
