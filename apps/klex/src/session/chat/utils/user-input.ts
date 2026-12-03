import { isCheckpointHeader } from '@/session/chat/checkpoint';

import type { ExtendedUIMessage } from '../message-types';

/**
 * Index of the latest substantive user input in a window, or -1 when there is
 * none. Metadata-only user messages (time, timezone, reminders, resources) and
 * a leading checkpoint header are not input.
 */
export function latestUserInputIndex(
  window: readonly ExtendedUIMessage[],
): number {
  const firstRawIndex = isCheckpointHeader(window[0]) ? 1 : 0;
  return window.findLastIndex(
    (message, index) =>
      index >= firstRawIndex &&
      message.role === 'user' &&
      message.parts.some(
        (part) =>
          part.type === 'file' ||
          part.type === 'data-context' ||
          (part.type === 'text' &&
            !/<(?:todo-reminder|resource|time|timezone)>/.test(part.text)),
      ),
  );
}
