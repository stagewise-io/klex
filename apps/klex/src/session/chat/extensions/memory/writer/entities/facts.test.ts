import { describe, expect, it } from 'vitest';

import { factText, formatFacts, parseFacts } from './facts';

describe('fact text', () => {
  it('accepts sentences that contain the word history', () => {
    for (const text of [
      'Payment history: always pays invoices within 10 days',
      'Payment history:always pays invoices within 10 days',
      'Wants to keep chat history: only the last 90 days',
      'Teaches prehistory: focuses on the Bronze Age',
      'history: unknown',
    ])
      expect(factText(text)).toBe(text);
  });

  it('rejects citation links anywhere in the text', () => {
    for (const text of [
      'Owns Atlas [2026-12-07 · slack](history:abc123)',
      'Owns Atlas [x](history:abc) and also Hera',
      '[source](history:abc123) Owns Atlas',
    ])
      expect(() => factText(text)).toThrow('Citation links are tool-managed');
  });

  it('rejects headings', () => {
    expect(() => factText('## Owns Atlas')).toThrow(
      'Headings are tool-managed',
    );
  });

  it('loads a stored fact whose text contains history: and keeps its citation', () => {
    const fact = {
      text: 'Release history: v1.0 in May',
      sources: [{ label: '2026-12-07 · slack', id: 'abc' }],
      history: [],
    };
    const line =
      '- Release history: v1.0 in May [2026-12-07 · slack](history:abc)';
    expect(formatFacts([fact])).toBe(line);
    expect(parseFacts(line)).toEqual([fact]);
  });
});
