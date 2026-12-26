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
    const holey = [1, 2];
    delete holey[1];
    expect(sameValue([1, undefined], holey)).toBe(false);
    expect(sameValue(Number.NaN, Number.NaN)).toBe(true);
    expect(sameValue(Number.NaN, null)).toBe(false);
    const map = Object.assign(Object.create(null), { a: 'x' });
    expect(sameValue(map, { a: 'x' })).toBe(true);
  });

  it('accepts structured clones of built-in and class values', () => {
    class Point {
      constructor(readonly x: number) {}
    }
    const shared = { n: 1n };
    const value: Record<string, unknown> = {
      date: new Date(1),
      map: new Map<unknown, unknown>([[{ k: 1 }, Object.create(null)]]),
      set: new Set([1, 'a']),
      bytes: new Uint8Array([1, 2, 3]).subarray(1),
      buffer: new ArrayBuffer(4),
      regexp: /a+/gi,
      error: new Error('failed', { cause: shared }),
      boxed: Object(2),
      point: new Point(1),
      shared: [shared, shared],
    };
    value.self = value;
    expect(sameValue(value, structuredClone(value))).toBe(true);
  });

  it('requires shared and cyclic references to line up', () => {
    const shared = { a: 1 };
    expect(sameValue([shared, shared], [{ a: 1 }, { a: 1 }])).toBe(false);
    const copyShared = { a: 1 };
    expect(sameValue([{ a: 1 }, { a: 1 }], [copyShared, copyShared])).toBe(
      false,
    );
    expect(sameValue([shared, shared], [copyShared, copyShared])).toBe(true);

    const self: Record<string, unknown> = {};
    self.next = self;
    const first: Record<string, unknown> = {};
    const second: Record<string, unknown> = { next: first };
    first.next = second;
    expect(sameValue(self, first)).toBe(false);
    expect(sameValue(first, self)).toBe(false);
  });

  it('accepts clones that normalize or drop state', () => {
    class Tagged {
      a = 1;
      get [Symbol.toStringTag]() {
        return 'Tagged';
      }
    }
    const custom = new Error('x');
    custom.name = 'Custom';
    const values: unknown[] = [
      custom,
      new Tagged(),
      new AggregateError([new Error('a')], 'm'),
      new DOMException('m', 'AbortError'),
    ];
    for (const value of values)
      expect(sameValue(value, structuredClone(value)), String(value)).toBe(
        true,
      );
  });

  it('detects changes inside built-in values', () => {
    const cases: [unknown, unknown][] = [
      [new Map([['a', 1]]), new Map([['a', 2]])],
      [new Map(), {}],
      [new Set([1]), new Set([2])],
      [new Set(), new Map()],
      [new Date(1), new Date(2)],
      [new Uint8Array([1]), new Uint8Array([2])],
      [new Uint8Array([1]), new Int8Array([1])],
      [/a/g, /a/i],
      [new Error('a'), new Error('b')],
      [new Error('a'), {}],
      [
        new DOMException('a', 'AbortError'),
        new DOMException('b', 'AbortError'),
      ],
    ];
    for (const [value, copy] of cases)
      expect(sameValue(value, copy), String(value)).toBe(false);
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

  it('copies messages holding non-plain values afresh', () => {
    class Point {
      constructor(readonly x: number) {}
    }
    const history = [message('a', 'one')];
    const shapes = new Map<string, unknown>([['k', Object.create(null)]]);
    (history[0]!.parts as unknown[]).push({
      type: 'data-shapes',
      data: { map: shapes, point: new Point(1), file: new Blob(['x']) },
    });
    const first = captureHistory(history, []);
    expect(sameHistory(history, first)).toBe(true);
    expect(captureHistory(history, first)[0]).not.toBe(first[0]);
    shapes.set('k', 1);
    expect(sameHistory(history, first)).toBe(false);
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
