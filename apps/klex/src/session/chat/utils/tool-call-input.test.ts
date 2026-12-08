import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  repairModelToolCallInputs,
  repairToolCallInput,
} from './tool-call-input';

describe('repairToolCallInput', () => {
  it('keeps JSON objects', () => {
    expect(repairToolCallInput({ question: 'a', nested: [1] })).toBeNull();
    expect(repairToolCallInput({})).toBeNull();
  });

  it('parses object-shaped JSON text', () => {
    expect(repairToolCallInput('{"question":"a"}')).toEqual({ question: 'a' });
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
    expect(repairToolCallInput(input)).toEqual({});
  });

  it('replaces cyclic objects', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(repairToolCallInput(cyclic)).toEqual({});
  });
});

describe('repairModelToolCallInputs', () => {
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
    const { messages, repairedToolCallIds } = repairModelToolCallInputs([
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
    expect(repairModelToolCallInputs(input).messages).toBe(input);
  });
});
