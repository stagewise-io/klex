/**
 * Deep copy with `structuredClone` semantics for history data, except that
 * strings are shared rather than copied. Strings are immutable, so the copy is
 * just as isolated, and its cost no longer grows with payload size. Shared and
 * cyclic references are preserved. Values other than plain objects and arrays
 * are copied with `structuredClone`.
 */
export function cloneHistory<T>(value: T): T {
  return copy(value, new Map()) as T;
}

function copy(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const result: unknown[] = new Array(value.length);
    seen.set(value, result);
    for (let index = 0; index < value.length; index++)
      if (index in value) result[index] = copy(value[index], seen);
    return result;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    const result = structuredClone(value);
    seen.set(value, result);
    return result;
  }
  const result: Record<string, unknown> = {};
  seen.set(value, result);
  for (const key of Object.keys(value)) {
    const item = copy((value as Record<string, unknown>)[key], seen);
    if (key === '__proto__')
      Object.defineProperty(result, key, {
        value: item,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    else result[key] = item;
  }
  return result;
}
