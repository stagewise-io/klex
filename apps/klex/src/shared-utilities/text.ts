/**
 * Surrogate-safe string slicing. Lengths and offsets stay in UTF-16 code
 * units, but a boundary that would split a surrogate pair moves inward, so
 * the result never contains a lone surrogate the original did not have.
 * Providers reject request bodies with lone surrogates as invalid JSON.
 */

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** True when `index` falls between the two halves of a surrogate pair. */
function splitsPair(text: string, index: number): boolean {
  return (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  );
}

/**
 * `text.slice(start, end)` for non-negative offsets, shrunk by one code unit
 * at either end instead of splitting a surrogate pair.
 */
export function sliceText(
  text: string,
  start: number,
  end: number = text.length,
): string {
  let from = Math.min(Math.max(0, Math.floor(start)), text.length);
  let to = Math.min(Math.max(0, Math.floor(end)), text.length);
  if (splitsPair(text, from)) from++;
  if (splitsPair(text, to)) to--;
  return from < to ? text.slice(from, to) : '';
}

/** At most the first `length` code units of `text`, without splitting a pair. */
export function headText(text: string, length: number): string {
  return sliceText(text, 0, length);
}

/** At most the last `length` code units of `text`, without splitting a pair. */
export function tailText(text: string, length: number): string {
  if (length <= 0) return '';
  return sliceText(text, text.length - length);
}

/**
 * Replaces lone surrogates in every string reachable through plain objects
 * and arrays with U+FFFD. Other objects (binary data, URLs, class instances)
 * and well-formed strings are returned unchanged, by identity. Copies keep
 * the prototype and every own property, including symbol and `__proto__`
 * keys; cyclic references are left as they are.
 */
export function toWellFormedDeep<T>(value: T): T {
  return wellFormed(value, new WeakSet()) as T;
}

function wellFormed(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return value.isWellFormed() ? value : value.toWellFormed();
  }
  if (typeof value !== 'object' || value === null || ancestors.has(value)) {
    return value;
  }
  const isArray = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (!isArray && prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  ancestors.add(value);
  try {
    let changed = false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const key of Reflect.ownKeys(descriptors)) {
      const descriptor = descriptors[key as keyof typeof descriptors];
      if (!descriptor || !('value' in descriptor)) continue;
      const result = wellFormed(descriptor.value, ancestors);
      if (result !== descriptor.value) {
        descriptor.value = result;
        changed = true;
      }
    }
    if (!changed) return value;
    return isArray
      ? Object.setPrototypeOf(
          Object.defineProperties([], descriptors),
          prototype,
        )
      : Object.create(prototype, descriptors);
  } finally {
    ancestors.delete(value);
  }
}
