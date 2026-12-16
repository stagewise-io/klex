import { describe, expect, it } from 'vitest';

import { cloneHistory } from './clone-history';

describe('cloneHistory', () => {
  it('copies objects and arrays like structuredClone', () => {
    const value = {
      id: 'm1',
      parts: [{ type: 'text', text: 'hello', extra: undefined }, null, 3],
      nested: { flag: true, list: [1, [2, { deep: 'x' }]] },
      created: new Date(1),
      bytes: new Uint8Array([1, 2]),
    };
    const copy = cloneHistory(value);
    expect(copy).toStrictEqual(structuredClone(value));
    expect(copy).not.toBe(value);
    expect(copy.parts).not.toBe(value.parts);
    expect(copy.parts[0]).not.toBe(value.parts[0]);
    expect(copy.nested.list[1]).not.toBe(value.nested.list[1]);
    expect(copy.created).not.toBe(value.created);
    expect(copy.bytes).not.toBe(value.bytes);
    expect(Object.keys(copy.parts[0]!)).toEqual(['type', 'text', 'extra']);
  });

  it('isolates the copy from mutation', () => {
    const value = { parts: [{ text: 'a' }] };
    const copy = cloneHistory(value);
    copy.parts[0]!.text = 'b';
    copy.parts.push({ text: 'c' });
    expect(value).toEqual({ parts: [{ text: 'a' }] });
  });

  it('preserves shared and cyclic references', () => {
    const shared = { text: 'shared' };
    const value: Record<string, unknown> = { a: shared, b: [shared] };
    value.self = value;
    const copy = cloneHistory(value);
    expect(copy.a).toBe((copy.b as unknown[])[0]);
    expect(copy.a).not.toBe(shared);
    expect(copy.self).toBe(copy);
  });

  it('keeps references through non-plain values in one clone graph', () => {
    const shared = { text: 'shared' };
    const value = { a: shared, map: new Map([['k', shared]]) };
    const copy = cloneHistory(value);
    expect(copy.map.get('k')).toBe(copy.a);
    expect(copy.a).not.toBe(shared);
  });

  it('preserves array holes and an own __proto__ key', () => {
    const sparse = [1, 2, 3];
    delete sparse[1];
    expect(1 in cloneHistory(sparse)).toBe(false);
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}');
    const copy = cloneHistory(parsed);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.keys(copy)).toEqual(['__proto__', 'a']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
