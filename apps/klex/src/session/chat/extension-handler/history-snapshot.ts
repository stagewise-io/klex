import { serialize } from 'node:v8';

import type { ExtendedUIMessage } from '../message-types';
import { cloneHistory } from '../utils/clone-history';

/** Objects paired so far, so shared and cyclic references must line up. */
type Pairs = { forward: Map<object, object>; backward: Map<object, object> };

type CompareOther = (value: object, copy: object) => boolean;

/**
 * V8's serializer implements the structured clone algorithm, so a value and
 * its clone serialize alike exactly when the clone still reflects the value.
 * Host objects such as `Blob` serialize as opaque handles, which is no weaker
 * than the JSON comparison this replaces.
 */
const serializedAlike: CompareOther = (value, copy) => {
  try {
    return serialize(value).equals(serialize(copy));
  } catch {
    return false;
  }
};

const never: CompareOther = () => false;

/**
 * Whether `copy` equals a fresh `structuredClone` of `value`. Plain objects
 * and arrays compare key by key in order, including keys holding `undefined`
 * and array holes; other objects compare by their structured serialization.
 */
export function sameValue(value: unknown, copy: unknown): boolean {
  return compare(value, copy, pairs(), serializedAlike);
}

function compare(
  value: unknown,
  copy: unknown,
  seen: Pairs,
  other: CompareOther,
): boolean {
  if (value === copy) return true;
  if (typeof value !== 'object' || typeof copy !== 'object' || !value || !copy)
    return Number.isNaN(value) && Number.isNaN(copy);
  const paired = seen.forward.get(value);
  const pairedBack = seen.backward.get(copy);
  if (paired || pairedBack) return paired === copy && pairedBack === value;
  seen.forward.set(value, copy);
  seen.backward.set(copy, value);
  if (Array.isArray(value)) {
    if (!Array.isArray(copy) || value.length !== copy.length) return false;
    for (let index = 0; index < value.length; index++)
      if (
        index in value !== index in copy ||
        !compare(value[index], copy[index], seen, other)
      )
        return false;
    return true;
  }
  if (!isPlain(value)) return other(value, copy);
  if (Array.isArray(copy) || !isPlain(copy)) return false;
  const keys = Object.keys(value);
  const copyKeys = Object.keys(copy);
  if (keys.length !== copyKeys.length) return false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (
      key !== copyKeys[index] ||
      !compare(
        (value as Record<string, unknown>)[key],
        (copy as Record<string, unknown>)[key],
        seen,
        other,
      )
    )
      return false;
  }
  return true;
}

function pairs(): Pairs {
  return { forward: new Map(), backward: new Map() };
}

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
 * Only messages made of plain objects and arrays are reused; any other value
 * may hold state no comparison can see, so its message is copied afresh.
 * Neither the copy nor `previous` may be handed to code that mutates them.
 */
export function captureHistory(
  history: readonly ExtendedUIMessage[],
  previous: readonly ExtendedUIMessage[],
): ExtendedUIMessage[] {
  const byId = new Map(previous.map((message) => [message.id, message]));
  return history.map((message) => {
    const reusable = byId.get(message.id);
    return reusable && compare(message, reusable, pairs(), never)
      ? reusable
      : cloneHistory(message);
  });
}
