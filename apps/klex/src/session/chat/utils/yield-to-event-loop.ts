/** Lets queued I/O, such as realtime audio, run between long synchronous stages. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
