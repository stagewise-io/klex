import type { JSONObject } from '@ai-sdk/provider';
import type { ModelMessage } from 'ai';

/**
 * Provider protocols require replayed tool-call arguments to be a JSON
 * object: Responses `function_call.arguments` must parse as one, and
 * Anthropic `tool_use.input` and Gemini `functionCall.args` are objects.
 * When a model emits unparseable arguments, the SDK keeps the raw text as
 * the call's `input`, and `@ai-sdk/open-responses` forwards a string input
 * verbatim. Such a call makes every later request replaying it fail.
 *
 * Returns the input as a JSON object, or `null` when it already is one.
 * Object-shaped JSON text is parsed; anything else becomes `{}`. The
 * call's failed result keeps the raw text, so the model still sees it.
 */
export function repairToolCallInput(input: unknown): JSONObject | null {
  if (isPlainObject(input)) {
    try {
      if (JSON.stringify(input).startsWith('{')) return null;
    } catch {
      // Cycles and BigInt values cannot be sent either.
    }
    return {};
  }
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      if (isPlainObject(parsed)) return parsed as JSONObject;
    } catch {
      // Not JSON.
    }
  }
  return {};
}

/**
 * Returns `messages` with every client-executed tool call's input repaired
 * by {@link repairToolCallInput}, and the IDs of the calls that changed.
 * Unchanged messages keep their identity.
 */
export function repairModelToolCallInputs(messages: ModelMessage[]): {
  messages: ModelMessage[];
  repairedToolCallIds: string[];
} {
  const repairedToolCallIds: string[] = [];
  const repaired = messages.map((message) => {
    if (message.role !== 'assistant' || !Array.isArray(message.content))
      return message;
    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== 'tool-call' || part.providerExecuted === true)
        return part;
      const input = repairToolCallInput(part.input);
      if (input === null) return part;
      changed = true;
      repairedToolCallIds.push(part.toolCallId);
      return { ...part, input };
    });
    return changed ? { ...message, content } : message;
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
