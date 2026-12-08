import { isToolUIPart } from 'ai';

import type { ExtendedUIMessage } from '../message-types';
import { repairToolCallInput } from './tool-call-input';

const UNFINISHED_TOOL_ERROR_TEXT =
  'The tool call was not executed for unknown reasons. Try again.';

/** The tool-part fields this repair reads and writes, in any state. */
type StoredToolPart = {
  type: string;
  toolCallId: string;
  state: string;
  input?: unknown;
  rawInput?: unknown;
  errorText?: string;
  providerExecuted?: boolean;
};

/** Information about a single repair applied during history fixing. */
export type HistoryRepairInfo = {
  /**
   * `unfinished`: a tool call left without a result got an error result.
   * `invalid_input`: arguments that are not a JSON object were replaced.
   */
  kind: 'unfinished' | 'invalid_input';
  messageId: string;
  partType: string;
  toolCallId: string;
  previousState: string;
  newState: string;
  errorText: string;
};

/** Result of {@link checkAndFixHistory}. */
export type CheckAndFixHistoryResult = {
  repaired: HistoryRepairInfo[];
};

// Validates the correct state of the chat history in order to ensure that a correct call can be made to any models (error unfinished tool calls etc.)
export const checkAndFixHistory = (
  history: ExtendedUIMessage[],
): CheckAndFixHistoryResult => {
  const repaired: HistoryRepairInfo[] = [];

  for (const msg of history) {
    for (const p of msg.parts) {
      if (!isToolUIPart(p)) continue;
      const part = p as unknown as StoredToolPart;
      // Fix unfinished tool calls
      if (
        !(
          part.state === 'output-available' ||
          part.state === 'output-denied' ||
          part.state === 'output-error' ||
          part.state === 'approval-responded'
        )
      ) {
        const previousState = part.state;
        part.state = 'output-error';
        part.errorText = UNFINISHED_TOOL_ERROR_TEXT;
        repaired.push({
          kind: 'unfinished',
          messageId: msg.id,
          partType: part.type,
          toolCallId: part.toolCallId,
          previousState,
          newState: 'output-error',
          errorText: UNFINISHED_TOOL_ERROR_TEXT,
        });
      }

      // Replayed arguments must be a JSON object (see repairToolCallInput).
      // The SDK replays `rawInput` when an errored call has no `input`.
      if (part.providerExecuted === true) continue;
      const input = repairToolCallInput(
        part.state === 'output-error'
          ? (part.input ?? part.rawInput)
          : part.input,
      );
      if (input === null) continue;
      part.input = input;
      delete part.rawInput;
      repaired.push({
        kind: 'invalid_input',
        messageId: msg.id,
        partType: part.type,
        toolCallId: part.toolCallId,
        previousState: part.state,
        newState: part.state,
        errorText: part.errorText ?? '',
      });
    }
  }

  return { repaired };
};
