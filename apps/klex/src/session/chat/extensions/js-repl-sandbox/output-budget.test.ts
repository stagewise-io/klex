import { describe, expect, it } from 'vitest';

import { MAX_PROJECTED_SANDBOX_IMAGES } from '@/session/chat/utils/project-sandbox-media';

import { assertOutputWithinLimits, OutputBudget } from './output-budget';

const limits = { maximumOutputBytes: 1_000, maximumImageBytes: 4_000 };

function image(length: number) {
  return { type: 'image', mimeType: 'image/png', data: 'A'.repeat(length) };
}

describe('OutputBudget', () => {
  it('accepts the aggregate exactly at the limit and rejects one byte more', () => {
    // Two strings serialize as ["…","…"]: 2 brackets, 1 comma, 4 quotes.
    const fitting = new OutputBudget(limits);
    fitting.append('x'.repeat(500));
    fitting.append('x'.repeat(493));
    expect(JSON.stringify(fitting.result())).toHaveLength(1_000);

    const over = new OutputBudget(limits);
    over.append('x'.repeat(500));
    expect(() => over.append('x'.repeat(494))).toThrow(
      /^Output exceeds 1000 bytes: this execution produced at least 1001 bytes of console and returned text in 2 console\/return emissions/,
    );
  });

  it('keeps failing after a caught overflow', () => {
    const budget = new OutputBudget(limits);
    expect(() => budget.append('x'.repeat(1_000))).toThrow(/^Output exceeds/);
    expect(() => budget.append('small')).toThrow(/^Output exceeds/);
    expect(() => budget.result()).toThrow(/^Output exceeds/);
  });

  it('normalizes zero, one and several emissions', () => {
    const budget = new OutputBudget(limits);
    expect(budget.result()).toBeNull();
    budget.append({ a: 1 });
    expect(budget.result()).toEqual({ a: 1 });
    budget.append('b');
    expect(budget.result()).toEqual([{ a: 1 }, 'b']);
  });

  it('explains how to recover, within the tool error length', () => {
    const budget = new OutputBudget({
      maximumOutputBytes: 262_144,
      maximumImageBytes: 4 * 1024 * 1024,
    });
    let message = '';
    try {
      budget.append('x'.repeat(300_000));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('produced at least 300002 bytes');
    expect(message).toContain('All of its output was discarded');
    expect(message).toContain('globalThis');
    expect(message.length).toBeLessThanOrEqual(512);
  });

  it('counts attached images against the image limit instead of the text limit', () => {
    const budget = new OutputBudget(limits);
    budget.append({ content: [image(1_200), image(1_200)] });
    budget.append(image(1_200));
    expect(() => budget.append(image(800))).toThrow(
      /^Attached images exceed 4000 bytes: this execution returned at least 4400 bytes of base64 in 4 images/,
    );
  });

  it('counts images beyond the projection bound as text', () => {
    const budget = new OutputBudget({
      maximumOutputBytes: 1_000,
      maximumImageBytes: 1_000_000,
    });
    for (let index = 0; index < MAX_PROJECTED_SANDBOX_IMAGES; index++)
      budget.append(image(2_000));
    expect(() => budget.append(image(2_000))).toThrow(/^Output exceeds/);
  });

  it('checks a complete result the same way', () => {
    expect(() =>
      assertOutputWithinLimits({ content: [image(3_000)] }, limits),
    ).not.toThrow();
    expect(() => assertOutputWithinLimits('x'.repeat(1_000), limits)).toThrow(
      /^Output exceeds 1000 bytes: this execution produced at least 1002 bytes of console and returned text \(attached/,
    );
  });
});
