import type { ModelMessage } from 'ai';

import { isContextOverflowError } from '@/utils/llm';

import type { ExtendedUIMessage } from '../message-types';
import { markMessageChanged } from './message-revision';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function extractMissingOpenAIItemId(error: unknown): string | null {
  const seen = new Set<unknown>();
  const pattern = /\bItem with id ['"]([^'"]+)['"] not found\b/i;
  function visit(value: unknown, depth: number): string | null {
    if (depth > 10 || seen.has(value)) return null;
    seen.add(value);
    if (typeof value === 'string') return pattern.exec(value)?.[1] ?? null;
    if (!isRecord(value)) return null;
    if (
      typeof value.statusCode !== 'number' ||
      value.statusCode === 404 ||
      value.statusCode === 400
    ) {
      for (const text of [value.message, value.responseBody]) {
        if (typeof text === 'string') {
          const match = pattern.exec(text);
          if (match) return match[1] ?? null;
        }
      }
    }
    return visit(value.lastError, depth + 1) ?? visit(value.cause, depth + 1);
  }
  return visit(error, 0);
}

/**
 * Error codes with which a Responses upstream fails a request whose replayed
 * reasoning or item ids it cannot resolve. Through OpenRouter such a request
 * typically surfaces as a `server_error` stream event ("Provider returned an
 * empty response") rather than a 4xx. The Klex Cloud gateway turns that event
 * into an HTTP 502 whose body carries the code as `error.upstream_code`.
 */
const REPLAY_FAILURE_CODES = new Set([
  'server_error',
  'invalid_encrypted_content',
  'invalid_request_error',
]);

/** Failures that replayed history cannot cause, even under a generic code. */
const UNRELATED_STATUS_CODES = new Set([401, 403, 429]);
const UNRELATED_CODES = new Set([
  'invalid_api_key',
  'insufficient_quota',
  'rate_limit_exceeded',
  'model_not_found',
  'unsupported_model',
  'authentication_error',
  'permission_error',
]);

/**
 * Returns the error code when `error` is a provider failure that replayed
 * Responses items can cause, or `null`. Walks stream error payloads
 * (`response.failed`, `error` events), API response bodies and wrappers.
 */
export function extractReplayFailureCode(error: unknown): string | null {
  const seen = new Set<unknown>();
  let found: string | null = null;
  // Wrappers can carry a generic code over a nested cause that stripping
  // cannot fix (context overflow, auth, quota, rate limit), so any such cause
  // anywhere in the error wins and keeps history intact.
  let unrelated = false;
  function visit(value: unknown, depth: number): void {
    if (depth > 10 || seen.has(value)) return;
    seen.add(value);
    if (typeof value === 'string') {
      if (isContextOverflowError(value)) unrelated = true;
      else if (REPLAY_FAILURE_CODES.has(value)) found ??= value;
      else if (/\binvalid_encrypted_content\b/.test(value))
        found ??= 'invalid_encrypted_content';
      else if (depth > 0 && /^\s*\{/.test(value)) {
        try {
          visit(JSON.parse(value), depth + 1);
        } catch {}
      }
      return;
    }
    if (!isRecord(value)) return;
    if (
      typeof value.statusCode === 'number' &&
      UNRELATED_STATUS_CODES.has(value.statusCode)
    )
      unrelated = true;
    for (const key of ['code', 'type', 'upstream_code']) {
      const code = value[key];
      if (typeof code !== 'string') continue;
      if (UNRELATED_CODES.has(code) || isContextOverflowError(code))
        unrelated = true;
      else if (REPLAY_FAILURE_CODES.has(code)) found ??= code;
    }
    for (const key of [
      'message',
      'error',
      'response',
      'data',
      'responseBody',
      'lastError',
      'cause',
    ])
      visit(value[key], depth + 1);
  }
  visit(error, 0);
  return unrelated ? null : found;
}

/**
 * `references` strips item ids but keeps inline encrypted reasoning, for a
 * missing-item error. `replay` also drops every reasoning part that carries
 * Responses state (ids or encrypted content), for a request the upstream
 * cannot resolve at all, such as reasoning encrypted by another deployment.
 */
type StripMode = 'references' | 'replay';

const hasEncryptedReasoning = (options: Record<string, unknown>) =>
  typeof options.reasoningEncryptedContent === 'string' &&
  options.reasoningEncryptedContent.length > 0;

const carriesResponsesState = (options: Record<string, unknown>) =>
  options.itemId !== undefined || hasEncryptedReasoning(options);

/**
 * Responses state is keyed by `itemId` and `reasoningEncryptedContent` under
 * the provider's own metadata namespace (`openai`, `azure`, `klex-cloud`,
 * `codex`, or a custom provider type), so every namespace is inspected.
 */
function stripPart(
  part: Record<string, unknown>,
  fields: string[],
  mode: StripMode,
) {
  if (mode === 'replay' && part.type === 'reasoning') {
    const remove = fields.some((field) => {
      const metadata = part[field];
      return (
        isRecord(metadata) &&
        Object.values(metadata).some(
          (options) => isRecord(options) && carriesResponsesState(options),
        )
      );
    });
    return { modified: remove, remove };
  }
  let modified = false;
  for (const field of fields) {
    const metadata = part[field];
    if (!isRecord(metadata)) continue;
    for (const provider of Object.keys(metadata)) {
      const options = metadata[provider];
      if (!isRecord(options)) continue;
      if (part.type === 'reasoning') {
        if (typeof options.itemId !== 'string') continue;
        if (hasEncryptedReasoning(options)) {
          delete options.itemId;
        } else {
          delete metadata[provider];
        }
      } else {
        if (options.itemId === undefined) continue;
        delete options.itemId;
        if (Object.keys(options).length === 0) delete metadata[provider];
      }
      modified = true;
    }
    if (modified && Object.keys(metadata).length === 0) delete part[field];
  }
  const remove =
    modified &&
    ((part.type === 'reasoning' &&
      !fields.some((field) => {
        const metadata = part[field];
        return isRecord(metadata) && Object.keys(metadata).length > 0;
      })) ||
      (part.type === 'custom' && part.kind === 'openai.compaction'));
  return { modified, remove };
}

function stripMessage(message: ExtendedUIMessage, mode: StripMode): boolean {
  let modified = false;
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const part = message.parts[i]!;
    const result = stripPart(
      part as unknown as Record<string, unknown>,
      part.type === 'reasoning'
        ? ['providerMetadata']
        : [
            'providerMetadata',
            'callProviderMetadata',
            'resultProviderMetadata',
          ],
      mode,
    );
    if (result.remove) message.parts.splice(i, 1);
    modified = result.modified || modified;
  }
  if (modified) markMessageChanged(message);
  return modified;
}

function stripMessages(messages: ExtendedUIMessage[], mode: StripMode) {
  let modified = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (!stripMessage(message, mode)) continue;
    modified = true;
    if (
      message.role === 'assistant' &&
      !message.parts.some((p) => p.type !== 'step-start')
    ) {
      messages.splice(i, 1);
    }
  }
  return modified;
}

function stripModelMessages(modelMessages: ModelMessage[], mode: StripMode) {
  let modified = false;
  for (let i = modelMessages.length - 1; i >= 0; i--) {
    const message = modelMessages[i]!;
    if (
      (message.role !== 'assistant' && message.role !== 'tool') ||
      !Array.isArray(message.content)
    )
      continue;
    let messageModified = false;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const result = stripPart(
        message.content[j]! as unknown as Record<string, unknown>,
        ['providerOptions', 'providerMetadata'],
        mode,
      );
      if (result.remove) message.content.splice(j, 1);
      messageModified = result.modified || messageModified;
    }
    if (messageModified) {
      modified = true;
      if (message.content.length === 0) modelMessages.splice(i, 1);
    }
  }
  return modified;
}

export function stripOpenAIItemReferencesFromMessage(
  message: ExtendedUIMessage,
): boolean {
  return stripMessage(message, 'references');
}

export function stripOpenAIItemReferencesFromMessages(
  messages: ExtendedUIMessage[],
): boolean {
  return stripMessages(messages, 'references');
}

export function stripOpenAIItemReferencesFromModelMessages(
  modelMessages: ModelMessage[],
): boolean {
  return stripModelMessages(modelMessages, 'references');
}

/** Strip references without discarding inline encrypted reasoning. */
export function stripOpenAIItemReferences(
  messages: ExtendedUIMessage[],
  modelMessages: ModelMessage[],
): boolean {
  const strippedMessages = stripMessages(messages, 'references');
  const strippedModelMessages = stripModelMessages(modelMessages, 'references');
  return strippedMessages || strippedModelMessages;
}

/**
 * Removes all replayable Responses state: reasoning parts carrying ids or
 * encrypted content, and item ids on text, tool and compaction parts.
 * Visible text and tool calls stay. Returns whether anything was removed.
 */
export function stripResponsesReplay(
  messages: ExtendedUIMessage[],
  modelMessages: ModelMessage[],
): boolean {
  const strippedMessages = stripMessages(messages, 'replay');
  const strippedModelMessages = stripModelMessages(modelMessages, 'replay');
  return strippedMessages || strippedModelMessages;
}
