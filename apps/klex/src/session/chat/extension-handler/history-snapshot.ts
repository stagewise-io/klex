import type { ExtendedUIMessage } from '../message-types';
import { cloneHistory } from '../utils/clone-history';

/**
 * Whether `copy` equals a fresh `structuredClone` of `value`: plain objects
 * compare key by key in order, including keys holding `undefined`; built-in
 * types compare by the state structured cloning preserves; any other object
 * compares by its own enumerable properties, as its clone is a plain object.
 */
export function sameValue(
  value: unknown,
  copy: unknown,
  seen = new Map<object, object>(),
): boolean {
  if (value === copy) return true;
  if (typeof value !== 'object' || typeof copy !== 'object' || !value || !copy)
    return Number.isNaN(value) && Number.isNaN(copy);
  if (seen.get(value) === copy) return true;
  seen.set(value, copy);
  const tag = Object.prototype.toString.call(value);
  if (tag !== Object.prototype.toString.call(copy)) return false;
  if (Array.isArray(value)) {
    if (!Array.isArray(copy) || value.length !== copy.length) return false;
    for (let index = 0; index < value.length; index++)
      if (
        index in value !== index in copy ||
        !sameValue(value[index], copy[index], seen)
      )
        return false;
    return true;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return (
      Object.getPrototypeOf(value) === Object.getPrototypeOf(copy) &&
      bytes(value).equals(bytes(copy as ArrayBufferView | ArrayBuffer))
    );
  if (value instanceof Map) {
    if (!(copy instanceof Map) || value.size !== copy.size) return false;
    const entries = copy.entries();
    for (const [key, item] of value) {
      const [otherKey, otherItem] = entries.next().value!;
      if (!sameValue(key, otherKey, seen) || !sameValue(item, otherItem, seen))
        return false;
    }
    return true;
  }
  if (value instanceof Set) {
    if (!(copy instanceof Set) || value.size !== copy.size) return false;
    const items = copy.values();
    for (const item of value)
      if (!sameValue(item, items.next().value, seen)) return false;
    return true;
  }
  switch (tag) {
    case '[object Date]':
    case '[object Boolean]':
    case '[object Number]':
    case '[object String]':
    case '[object BigInt]':
      return Object.is(value.valueOf(), copy.valueOf());
    case '[object RegExp]':
      return String(value) === String(copy);
    case '[object Error]': {
      const error = value as Error;
      const other = copy as Error;
      return (
        error.name === other.name &&
        error.message === other.message &&
        error.stack === other.stack &&
        sameValue(error.cause, other.cause, seen)
      );
    }
  }
  const keys = Object.keys(value);
  const other = Object.keys(copy);
  if (keys.length !== other.length) return false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (
      key !== other[index] ||
      !sameValue(
        (value as Record<string, unknown>)[key],
        (copy as Record<string, unknown>)[key],
        seen,
      )
    )
      return false;
  }
  return true;
}

function bytes(value: ArrayBufferView | ArrayBuffer): Buffer {
  return value instanceof ArrayBuffer
    ? Buffer.from(value)
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

export function sameHistory(
  history: readonly ExtendedUIMessage[],
  snapshot: readonly ExtendedUIMessage[],
): boolean {
  if (history.length !== snapshot.length) return false;
  for (let index = 0; index < history.length; index++)
    if (!sameValue(history[index], snapshot[index])) return false;
  return true;
}

/**
 * Deep copy of `history` that reuses unchanged messages from `previous`.
 * Neither the copy nor `previous` may be handed to code that mutates them.
 */
export function captureHistory(
  history: readonly ExtendedUIMessage[],
  previous: readonly ExtendedUIMessage[],
): ExtendedUIMessage[] {
  const byId = new Map(previous.map((message) => [message.id, message]));
  return history.map((message) => {
    const reusable = byId.get(message.id);
    return reusable && sameValue(message, reusable)
      ? reusable
      : cloneHistory(message);
  });
}
