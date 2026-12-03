import { describe, expect, it } from 'vitest';

import { normalizeRecallQuestion } from './normalize-question';

describe('normalizeRecallQuestion', () => {
  it.each([
    ['Who is Ada?', 'who is ada'],
    ['Who is Ada?', 'Who  is\tAda ?'],
    ['Who is Ada?', '  Who is\nAda?!  '],
    ['Who is Ａda?', 'Who is Ada?'],
  ])('treats %j and %j as the same question', (a, b) => {
    expect(normalizeRecallQuestion(a)).toBe(normalizeRecallQuestion(b));
  });

  it.each([
    ['Who reports to Ada?', 'Who does Ada report to?'],
    ["Ada's team", "Ada's teams"],
    ['Who is the owner?', 'Who is owner?'],
  ])('keeps %j and %j as different questions', (a, b) => {
    expect(normalizeRecallQuestion(a)).not.toBe(normalizeRecallQuestion(b));
  });

  it('applies NFKC, en-US lowercase, whitespace collapse, trailing punctuation removal and trim', () => {
    expect(normalizeRecallQuestion(' ＷHO  is\t\nAda ?!., ')).toBe(
      'who is ada',
    );
  });

  it('keeps punctuation inside the question', () => {
    expect(normalizeRecallQuestion('Is v1.2, or v1.3, live?')).toBe(
      'is v1.2, or v1.3, live',
    );
  });
});
