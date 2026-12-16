import type { ExtendedUIMessage } from '../message-types';
import { cloneHistory } from '../utils/clone-history';

/**
 * Structural equality for structured-cloneable history values: same keys in
 * the same order, including keys holding `undefined`. Null-prototype and
 * ordinary objects are both plain. Any other object is never equal to a
 * distinct object, so messages holding one are copied rather than reused.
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
  if (!isPlain(a) || !isPlain(b)) return false;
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
  for (let index = 0; index < history.length; index++) {
    const message = history[index];
    const copy = snapshot[index];
    // Copies of non-plain values only round-trip through JSON, which is what
    // detecting concurrent changes compared before snapshots became incremental.
    if (
      !sameValue(message, copy) &&
      JSON.stringify(message) !== JSON.stringify(copy)
    )
      return false;
  }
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
