import type { JSONValue } from '@ai-sdk/provider';

import {
  measureSandboxOutput,
  SANDBOX_TOOL_NAME,
} from '@/session/chat/utils/project-sandbox-media';

/** Default ceiling for one tool result entering the model conversation. */
export const DEFAULT_TOOL_RESULT_MAX_BYTES = 256 * 1024;

export function serializedJsonBytes(value: JSONValue): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Sandbox images reach the model as native image parts, so only the text
 * around them counts. The sandbox bounds the image payloads itself.
 */
export function exceedsToolResultLimit(
  value: JSONValue,
  maximumBytes: number,
  toolName?: string,
): boolean {
  const bytes =
    toolName === SANDBOX_TOOL_NAME
      ? measureSandboxOutput(value).textBytes
      : serializedJsonBytes(value);
  return bytes > maximumBytes;
}
