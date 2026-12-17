import { isToolUIPart } from 'ai';

import type { ExtendedUIMessage } from '../message-types';
import { markMessageChanged } from './message-revision';
import {
  boundToolInputErrorText,
  MAX_REPLAYED_TOOL_RESULT_LENGTH,
  repairToolCallInput,
  shortenText,
} from './tool-call-input';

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
  output?: unknown;
  providerExecuted?: boolean;
};

/** Information about a single repair applied during history fixing. */
export type HistoryRepairInfo = {
  /**
   * `unfinished`: a tool call left without a result got an error result.
   * `invalid_input`: arguments that are not a JSON object were replaced.
   * `oversized_input`: arguments too long to replay were replaced.
   * `oversized_result`: error text or text output too long to replay was
   * shortened. Object outputs may carry media and are shortened only when
   * sent.
   */
  kind: 'unfinished' | 'invalid_input' | 'oversized_input' | 'oversized_result';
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
    const repairedBefore = repaired.length;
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

      if (part.providerExecuted === true) continue;
      const errorText =
        typeof part.errorText === 'string'
          ? shortenText(part.errorText, MAX_REPLAYED_TOOL_RESULT_LENGTH)
          : null;
      const output =
        typeof part.output === 'string'
          ? shortenText(part.output, MAX_REPLAYED_TOOL_RESULT_LENGTH)
          : null;
      if (errorText !== null) part.errorText = errorText;
      if (output !== null) part.output = output;
      if (errorText !== null || output !== null)
        repaired.push({
          kind: 'oversized_result',
          messageId: msg.id,
          partType: part.type,
          toolCallId: part.toolCallId,
          previousState: part.state,
          newState: part.state,
          errorText: part.errorText ?? '',
        });

      // Replayed arguments must be a JSON object of bounded length (see
      // repairToolCallInput). The SDK replays `rawInput` when an errored call
      // has no `input`.
      const original =
        part.state === 'output-error'
          ? (part.input ?? part.rawInput)
          : part.input;
      const repair = repairToolCallInput(original);
      if (repair === null) continue;
      part.input = repair.input;
      delete part.rawInput;
      // The model needs its own arguments to correct the call. Error text
      // from the SDK already quotes them; an interrupted call's does not.
      if (
        repair.reason === 'invalid' &&
        part.state === 'output-error' &&
        typeof original === 'string' &&
        original.trim() !== '' &&
        !(part.errorText ?? '').includes(original.slice(0, 200))
      ) {
        part.errorText = `${part.errorText ?? ''}\nArguments as received: ${boundToolInputErrorText(original)}`;
      }
      repaired.push({
        kind:
          repair.reason === 'oversized' ? 'oversized_input' : 'invalid_input',
        messageId: msg.id,
        partType: part.type,
        toolCallId: part.toolCallId,
        previousState: part.state,
        newState: part.state,
        errorText: part.errorText ?? '',
      });
    }
    if (repaired.length > repairedBefore) markMessageChanged(msg);
  }

  return { repaired };
};
