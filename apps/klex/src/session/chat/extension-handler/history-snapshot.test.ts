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
    const map = Object.assign(Object.create(null), { a: 'x' });
    expect(sameValue(map, { a: 'x' })).toBe(true);
    expect(sameValue({ a: 'x' }, map)).toBe(true);
    expect(sameValue(new Map([['a', 1]]), new Map([['a', 1]]))).toBe(false);
    expect(sameValue(new Map(), {})).toBe(false);
    expect(sameValue(new Set(), new Map())).toBe(false);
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

  it('copies messages holding non-plain values and accepts those copies', () => {
    class Point {
      constructor(readonly x: number) {}
    }
    const history = [message('a', 'one')];
    (history[0]!.parts as unknown[]).push({
      type: 'data-shapes',
      data: { map: new Map([['k', Object.create(null)]]), point: new Point(1) },
    });
    const first = captureHistory(history, []);
    expect(sameHistory(history, first)).toBe(true);
    expect(captureHistory(history, first)[0]).not.toBe(first[0]);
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
