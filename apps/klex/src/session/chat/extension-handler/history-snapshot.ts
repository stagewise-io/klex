import { isDeepStrictEqual } from 'node:util';

import type { ExtendedUIMessage } from '../message-types';
import { cloneHistory } from '../utils/clone-history';

/**
 * Structural equality for structured-cloneable history values: same keys in
 * the same order, including keys holding `undefined`. Null-prototype and
 * ordinary objects are both plain. Other values compare deeply when their
 * prototypes match; a class instance and its plain copy compare by JSON.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b)
    return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++)
      if (!sameValue(a[index], b[index])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  if (!isPlain(a) || !isPlain(b))
    return Object.getPrototypeOf(a) === Object.getPrototypeOf(b)
      ? isDeepStrictEqual(a, b)
      : JSON.stringify(a) === JSON.stringify(b);
  const keys = Object.keys(a);
  const other = Object.keys(b);
  if (keys.length !== other.length) return false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (
      key !== other[index] ||
      !sameValue(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      )
    )
      return false;
  }
  return true;
}

// Copies turn null-prototype objects into ordinary ones, as structuredClone does.
function isPlain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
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
