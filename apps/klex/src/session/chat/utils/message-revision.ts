import type { ExtendedUIMessage } from '../message-types';

const revisions = new WeakMap<ExtendedUIMessage, number>();

/**
 * Records that `message` was changed in place. The history recorder skips
 * serializing a message it has written before while the object and its
 * revision are unchanged, so every in-place mutation of a message that may
 * already be in a session window must call this. Replacing the message object
 * needs no call.
 */
export function markMessageChanged(message: ExtendedUIMessage): void {
  revisions.set(message, (revisions.get(message) ?? 0) + 1);
}

/** In-place revision of `message`, starting at 0. */
export function messageRevision(message: ExtendedUIMessage): number {
  return revisions.get(message) ?? 0;
}
