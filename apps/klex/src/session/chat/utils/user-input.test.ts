import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { ExtendedUIMessage } from '../message-types';
import { latestUserInputIndex } from './user-input';

function message(
  role: 'user' | 'assistant',
  parts: unknown[],
): ExtendedUIMessage {
  return { id: randomUUID(), role, parts } as ExtendedUIMessage;
}
const text = (role: 'user' | 'assistant', value: string) =>
  message(role, [{ type: 'text', text: value }]);

describe('latestUserInputIndex', () => {
  it('finds the latest user text and ignores later assistant messages', () => {
    const window = [
      text('user', 'First'),
      text('assistant', 'Reply'),
      text('user', 'Second'),
      text('assistant', 'Reply'),
    ];
    expect(latestUserInputIndex(window)).toBe(2);
  });

  it.each([
    '<time>2026-12-03T10:00:00Z</time>',
    '<timezone>Europe/Berlin</timezone>',
    '<todo-reminder>continue</todo-reminder>',
    '<resource>file.txt</resource>',
  ])('skips a metadata-only user note: %s', (note) => {
    const window = [text('user', 'Real input'), text('user', note)];
    expect(latestUserInputIndex(window)).toBe(0);
  });

  it.each([
    ['file', { type: 'file', mediaType: 'image/png', url: 'https://x/a.png' }],
    ['data-context', { type: 'data-context', data: {} }],
  ])('counts a %s part as input', (_, part) => {
    const window = [text('user', 'Earlier'), message('user', [part])];
    expect(latestUserInputIndex(window)).toBe(1);
  });

  it('skips a leading checkpoint header', () => {
    const header = message('user', [
      { type: 'data-context-summary', data: { summary: 'Earlier work' } },
      { type: 'text', text: 'Carried text' },
    ]);
    expect(latestUserInputIndex([header, text('assistant', 'Reply')])).toBe(-1);
  });

  it('returns -1 when the window has no user input', () => {
    expect(latestUserInputIndex([])).toBe(-1);
    expect(latestUserInputIndex([text('assistant', 'Hello')])).toBe(-1);
  });
});
