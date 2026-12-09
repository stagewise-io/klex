import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { MAX_INLINE_MEDIA_BYTES } from '@/shared-utilities/inline-media';

import {
  guardOutgoingMessages,
  isReadableInlineMedia,
  MAX_OUTGOING_TEXT_LENGTH,
} from './outgoing-request-guard';

/** A 1x1 grayscale PNG. */
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
const TRUNCATED = PNG.slice(0, 30) + PNG.slice(31);
const NOTE = `[Image omitted: the image/png data is unreadable (invalid base64 (${TRUNCATED.length} characters)), so it was not sent to the model.]`;

describe('guardOutgoingMessages', () => {
  it('checks media tool items and percent-encoded data URLs', () => {
    const guard = guardOutgoingMessages([
      {
        role: 'user',
        content: [
          { type: 'image', image: 'data:image/png,not-a-png' },
          { type: 'image', image: 'data:image/svg+xml,%3Csvg%2F%3E' },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call',
            toolName: 'screenshot',
            output: {
              type: 'content',
              value: [
                { type: 'media', data: TRUNCATED, mediaType: 'image/png' },
              ],
            },
          } as never,
        ],
      },
    ]);
    expect(guard.omittedMedia).toEqual([
      expect.stringContaining('not a PNG image'),
      NOTE,
    ]);
    expect(JSON.stringify(guard.messages)).toContain('svg+xml');
  });

  it('stops decoding a percent-encoded data URL past the media limit', () => {
    const image = `data:image/png,${'%00'.repeat(MAX_INLINE_MEDIA_BYTES + 10)}`;
    const guard = guardOutgoingMessages([
      { role: 'user', content: [{ type: 'image', image }] },
    ]);
    expect(guard.omittedMedia).toEqual([
      expect.stringContaining('exceeds the 20 MB limit'),
    ]);
  });

  it('bounds tool-call inputs and JSON tool results too', () => {
    const huge = 'a'.repeat(MAX_OUTGOING_TEXT_LENGTH + 1);
    const guard = guardOutgoingMessages([
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call',
            toolName: 'runInSandbox',
            input: { code: huge },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call',
            toolName: 'runInSandbox',
            output: { type: 'json', value: { image: huge } },
          },
        ],
      },
    ]);
    expect(guard.repairedToolCallIds).toEqual(['call', 'call']);
    expect(JSON.stringify(guard.messages).length).toBeLessThan(
      MAX_OUTGOING_TEXT_LENGTH,
    );
  });

  it('strips terminal controls from text and tool outputs but not reasoning', () => {
    const pty = 'ls\u001b[?2004l\r\nfile\u0007\u0000\n';
    const messages: ModelMessage[] = [
      { role: 'user', content: [{ type: 'text', text: pty }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: pty },
          {
            type: 'tool-call',
            toolCallId: 'call',
            toolName: 'runInSandbox',
            input: { code: 'x' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call',
            toolName: 'runInSandbox',
            output: {
              type: 'json',
              value: { result: { output: pty, cursor: 7 }, logs: [pty] },
            },
          },
          {
            type: 'tool-result',
            toolCallId: 'call',
            toolName: 'runInSandbox',
            output: { type: 'error-text', value: pty },
          },
          {
            type: 'tool-result',
            toolCallId: 'call',
            toolName: 'runInSandbox',
            output: {
              type: 'content',
              value: [{ type: 'text', text: pty }],
            },
          },
        ],
      },
    ];
    const guard = guardOutgoingMessages(messages);
    const clean = 'ls\r\nfile\n';
    expect(guard.strippedControlTexts).toBe(5);
    expect(guard.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: clean }],
    });
    expect(guard.messages[1]).toBe(messages[1]);
    expect(guard.messages[2]?.content).toEqual([
      expect.objectContaining({
        output: {
          type: 'json',
          value: { result: { output: clean, cursor: 7 }, logs: [clean] },
        },
      }),
      expect.objectContaining({
        output: { type: 'error-text', value: clean },
      }),
      expect.objectContaining({
        output: { type: 'content', value: [{ type: 'text', text: clean }] },
      }),
    ]);
    expect(JSON.stringify(messages)).toContain('\\u0000');
  });

  it('strips terminal controls from string message content', () => {
    const guard = guardOutgoingMessages([
      { role: 'system', content: 'Be brief.\u0000' },
      { role: 'user', content: '\u001b[31mred\u001b[0m\u0007' },
    ]);
    expect(guard.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'red' },
    ]);
    expect(guard.strippedControlTexts).toBe(2);
  });

  it('keeps a request without problems untouched', () => {
    const messages: ModelMessage[] = [
      { role: 'system', content: 'Be brief.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'image', image: PNG, mediaType: 'image/png' },
          { type: 'image', image: new URL('https://example.test/a.png') },
        ],
      },
    ];
    const guard = guardOutgoingMessages(messages);
    expect(guard.messages).toBe(messages);
    expect(guard.omittedMedia).toEqual([]);
    expect(guard.shortenedTexts).toBe(0);
    expect(guard.strippedControlTexts).toBe(0);
  });

  it('replaces unreadable inline media wherever a request carries it', () => {
    const dataUrl = `data:image/png;base64,${TRUNCATED}`;
    const intact: ModelMessage = { role: 'user', content: 'unchanged' };
    const messages: ModelMessage[] = [
      intact,
      {
        role: 'user',
        content: [
          { type: 'image', image: TRUNCATED, mediaType: 'image/png' },
          { type: 'image', image: dataUrl },
          { type: 'file', data: dataUrl, mediaType: 'image/png' },
          {
            type: 'file',
            data: { type: 'data', data: TRUNCATED },
            mediaType: 'image/png',
          } as never,
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'sandbox',
            toolName: 'runInSandbox',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: 'chart' },
                { type: 'image-data', mediaType: 'image/png', data: TRUNCATED },
                { type: 'image-data', mediaType: 'image/png', data: PNG },
              ],
            },
          },
        ],
      },
    ];
    const before = structuredClone(messages);
    const guard = guardOutgoingMessages(messages);
    expect(guard.omittedMedia).toEqual([NOTE, NOTE, NOTE, NOTE, NOTE]);
    expect(guard.messages[0]).toBe(intact);
    expect(guard.messages[1]?.content).toEqual(
      Array.from({ length: 4 }, () => ({ type: 'text', text: NOTE })),
    );
    expect(guard.messages[2]?.content).toEqual([
      expect.objectContaining({
        output: {
          type: 'content',
          value: [
            { type: 'text', text: 'chart' },
            { type: 'text', text: NOTE },
            { type: 'image-data', mediaType: 'image/png', data: PNG },
          ],
        },
      }),
    ]);
    expect(JSON.stringify(guard.messages)).not.toContain(TRUNCATED);
    expect(messages).toEqual(before);
  });

  it('shortens every oversized text string and keeps both ends', () => {
    const long = `HEAD${'x'.repeat(MAX_OUTGOING_TEXT_LENGTH)}TAIL`;
    const guard = guardOutgoingMessages([
      { role: 'user', content: long },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: long },
          { type: 'text', text: long },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'a',
            toolName: 'read',
            output: { type: 'error-text', value: long },
          },
        ],
      },
    ]);
    expect(guard.shortenedTexts).toBe(3);
    expect(guard.repairedToolCallIds).toEqual(['a']);
    const strings = JSON.stringify(guard.messages).match(/HEADx+[^"]*TAIL/g);
    expect(strings).toHaveLength(4);
    for (const text of strings ?? [])
      expect(text.length).toBeLessThan(MAX_OUTGOING_TEXT_LENGTH);
  });

  it('estimates tokens from text and a fixed allowance per media item', () => {
    const guard = guardOutgoingMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'x'.repeat(4000) },
          { type: 'image', image: PNG, mediaType: 'image/png' },
        ],
      },
    ]);
    expect(guard.estimatedTokens).toBe(1000 + 1500);
  });
});

describe('isReadableInlineMedia', () => {
  it('rejects only inline payloads that cannot be decoded', () => {
    expect(
      isReadableInlineMedia({
        type: 'file',
        mediaType: 'image/png',
        data: PNG,
      }),
    ).toBe(true);
    expect(
      isReadableInlineMedia({
        type: 'file',
        mediaType: 'image/png',
        data: TRUNCATED,
      }),
    ).toBe(false);
    expect(
      isReadableInlineMedia({
        type: 'image',
        image: new URL('https://example.test/remote.png'),
      }),
    ).toBe(true);
  });
});
