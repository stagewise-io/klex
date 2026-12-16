import { describe, expect, it } from 'vitest';

import type { ExtendedUIMessage } from '../message-types';
import { captureHistory, sameHistory, sameValue } from './history-snapshot';

const message = (id: string, text: string): ExtendedUIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
});

describe('sameValue', () => {
  it('compares structure, key order and undefined-valued keys', () => {
    expect(
      sameValue({ a: 1, b: [1, { c: 'x' }] }, { a: 1, b: [1, { c: 'x' }] }),
    ).toBe(true);
    expect(sameValue({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false);
    expect(sameValue({ a: undefined }, {})).toBe(false);
    expect(sameValue([1, 2], [1, 2, 3])).toBe(false);
    expect(sameValue([], {})).toBe(false);
    expect(sameValue(Number.NaN, Number.NaN)).toBe(true);
    expect(sameValue(new Date(1), new Date(1))).toBe(true);
    expect(sameValue(new Date(1), new Date(2))).toBe(false);
    const map = Object.assign(Object.create(null), { a: 'x' });
    expect(sameValue(map, { a: 'x' })).toBe(true);
    expect(sameValue({ a: 'x' }, map)).toBe(true);
    expect(sameValue(new Map([['a', 1]]), new Map([['a', 2]]))).toBe(false);
    expect(sameValue(new Set([1]), new Set([1]))).toBe(true);
    class Point {
      constructor(readonly x: number) {}
    }
    expect(sameValue(new Point(1), structuredClone(new Point(1)))).toBe(true);
  });
});

describe('captureHistory', () => {
  it('reuses unchanged messages and copies new or changed ones', () => {
    const history = [message('a', 'one'), message('b', 'two')];
    const first = captureHistory(history, []);
    expect(first).toEqual(history);
    expect(first[0]).not.toBe(history[0]);

    history[1] = message('b', 'changed');
    history.push(message('c', 'three'));
    const second = captureHistory(history, first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second).toEqual(history);
    expect(sameHistory(history, second)).toBe(true);

    (history[0]!.parts[0] as { text: string }).text = 'mutated';
    expect(sameHistory(history, second)).toBe(false);
    expect(captureHistory(history, second)[0]).not.toBe(second[0]);
  });

  it('accepts its own copy of null-prototype data', () => {
    const history = [message('a', 'one')];
    (history[0]!.parts as unknown[]).push({
      type: 'data-loadedMemories',
      data: Object.assign(Object.create(null), { 'a.md': '{}' }),
    });
    expect(sameHistory(history, captureHistory(history, []))).toBe(true);
  });
});
