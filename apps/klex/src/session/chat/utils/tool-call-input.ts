import type { JSONObject } from '@ai-sdk/provider';
import type { ModelMessage } from 'ai';

/**
 * Longest serialized tool-call input replayed to a provider. OpenAI rejects
 * `function_call.arguments` above 1,048,576 characters
 * (`string_above_max_length`); this stays well below it, and below what
 * fits a context window. The call already ran with its full input.
 */
export const MAX_REPLAYED_TOOL_INPUT_LENGTH = 262_144;
const OMITTED_INPUT_PREVIEW_LENGTH = 1_000;

export type ToolCallInputRepair = {
  input: JSONObject;
  /**
   * `invalid`: not a JSON object. `oversized`: longer than
   * {@link MAX_REPLAYED_TOOL_INPUT_LENGTH} when serialized.
   */
  reason: 'invalid' | 'oversized';
};

/**
 * Provider protocols require replayed tool-call arguments to be a JSON
 * object: Responses `function_call.arguments` must parse as one, and
 * Anthropic `tool_use.input` and Gemini `functionCall.args` are objects.
 * When a model emits unparseable arguments, the SDK keeps the raw text as
 * the call's `input`, and `@ai-sdk/open-responses` forwards a string input
 * verbatim. Providers also cap the argument length. Such a call makes every
 * later request replaying it fail.
 *
 * Returns the replacement input, or `null` when the input can be replayed.
 * Object-shaped JSON text is parsed; anything else becomes `{}`. An input
 * too long to replay becomes a small object recording its length and a
 * preview. The call's result is kept, so call/result pairing stays valid.
 */
export function repairToolCallInput(
  input: unknown,
): ToolCallInputRepair | null {
  if (isPlainObject(input)) {
    let serialized: string;
    try {
      serialized = JSON.stringify(input);
    } catch {
      // Cycles and BigInt values cannot be sent either.
      return { input: {}, reason: 'invalid' };
    }
    if (serialized.length > MAX_REPLAYED_TOOL_INPUT_LENGTH)
      return { input: omittedInput(serialized), reason: 'oversized' };
    return null;
  }
  if (typeof input === 'string') {
    if (input.length > MAX_REPLAYED_TOOL_INPUT_LENGTH)
      return { input: omittedInput(input), reason: 'oversized' };
    try {
      const parsed: unknown = JSON.parse(input);
      // Serializing can expand the text (`1e20` becomes 21 digits), so bound the result.
      if (isPlainObject(parsed))
        return (
          repairToolCallInput(parsed) ?? {
            input: parsed as JSONObject,
            reason: 'invalid',
          }
        );
    } catch {
      // Not JSON.
    }
  }
  return { input: {}, reason: 'invalid' };
}

function omittedInput(serialized: string): JSONObject {
  return {
    klexOmittedInput: {
      reason:
        'These tool-call arguments were too long to send to the model again and were removed from history. The tool result shows whether the call ran.',
      originalLength: serialized.length,
      preview:
        shortenText(
          serialized,
          OMITTED_INPUT_PREVIEW_LENGTH,
          OMITTED_INPUT_PREVIEW_LENGTH,
        ) ?? serialized,
    },
  };
}

/**
 * Longest tool result text or serialized JSON replayed to a provider. OpenAI
 * applies the same 1,048,576-character limit to `function_call_output.output`.
 */
export const MAX_REPLAYED_TOOL_RESULT_LENGTH = MAX_REPLAYED_TOOL_INPUT_LENGTH;
const SHORTENED_TEXT_LENGTH = 8_000;

/**
 * Longest error text recorded for a tool call whose input failed to parse or
 * validate. The SDK's message embeds the model's entire raw arguments.
 */
export const MAX_TOOL_INPUT_ERROR_TEXT_LENGTH = 4_000;

/**
 * Returns `text` cut to about `keep` characters, keeping its start and end
 * (where parse errors put their reason), or `null` when it is no longer
 * than `limit`.
 */
export function shortenText(
  text: string,
  limit: number,
  keep: number = Math.min(limit, SHORTENED_TEXT_LENGTH),
): string | null {
  if (text.length <= limit) return null;
  const tail = Math.floor(keep / 4);
  const head = keep - tail;
  return `${text.slice(0, head)}\n…[${text.length - head - tail} characters omitted]…\n${text.slice(text.length - tail)}`;
}

/** Shortens tool-input error text at creation. */
export function boundToolInputErrorText(text: string): string {
  return shortenText(text, MAX_TOOL_INPUT_ERROR_TEXT_LENGTH) ?? text;
}

type ToolResultOutput = Extract<
  Extract<ModelMessage, { role: 'tool' }>['content'][number],
  { type: 'tool-result' }
>['output'];

function repairToolResultOutput(
  output: ToolResultOutput,
): ToolResultOutput | null {
  switch (output.type) {
    case 'text':
    case 'error-text': {
      const value = shortenText(output.value, MAX_REPLAYED_TOOL_RESULT_LENGTH);
      return value === null ? null : { ...output, value };
    }
    case 'json':
    case 'error-json': {
      let serialized: string;
      try {
        serialized = JSON.stringify(output.value) ?? '';
      } catch {
        return {
          type: 'error-text',
          value: 'The tool result could not be sent.',
        };
      }
      if (serialized.length <= MAX_REPLAYED_TOOL_RESULT_LENGTH) return null;
      return {
        type: output.type === 'json' ? 'text' : 'error-text',
        value:
          shortenText(serialized, MAX_REPLAYED_TOOL_RESULT_LENGTH) ??
          serialized,
      };
    }
    case 'content': {
      // The limit applies to the whole result, so text items share it.
      let textItems = 0;
      let textLength = 0;
      for (const item of output.value) {
        if (item.type !== 'text') continue;
        textItems += 1;
        textLength += item.text.length;
      }
      if (textLength <= MAX_REPLAYED_TOOL_RESULT_LENGTH) return null;
      const share = Math.floor(MAX_REPLAYED_TOOL_RESULT_LENGTH / textItems);
      const keep = Math.min(share, SHORTENED_TEXT_LENGTH);
      const value = output.value.map((item) => {
        if (item.type !== 'text') return item;
        const text = shortenText(item.text, share, keep);
        return text === null ? item : { ...item, text };
      });
      return { ...output, value };
    }
    default:
      return null;
  }
}

/**
 * Returns `messages` with every client-executed tool call's input repaired
 * by {@link repairToolCallInput} and every tool result too long to replay
 * shortened, with the IDs of the calls that changed. Calls and results stay
 * paired. Media parts are kept. Unchanged messages keep their identity.
 */
export function repairReplayedToolCalls(messages: ModelMessage[]): {
  messages: ModelMessage[];
  repairedToolCallIds: string[];
} {
  const repairedToolCallIds: string[] = [];
  const repaired = messages.map((message): ModelMessage => {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      let changed = false;
      const content = message.content.map((part) => {
        if (part.type !== 'tool-call' || part.providerExecuted === true)
          return part;
        const repair = repairToolCallInput(part.input);
        if (repair === null) return part;
        changed = true;
        repairedToolCallIds.push(part.toolCallId);
        return { ...part, input: repair.input };
      });
      return changed ? { ...message, content } : message;
    }
    if (message.role === 'tool' && Array.isArray(message.content)) {
      let changed = false;
      const content = message.content.map((part) => {
        if (part.type !== 'tool-result') return part;
        const output = repairToolResultOutput(part.output);
        if (output === null) return part;
        changed = true;
        repairedToolCallIds.push(part.toolCallId);
        return { ...part, output };
      });
      return changed ? { ...message, content } : message;
    }
    return message;
  });
  return {
    messages: repairedToolCallIds.length > 0 ? repaired : messages,
    repairedToolCallIds,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
