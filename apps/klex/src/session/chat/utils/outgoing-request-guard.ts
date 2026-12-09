import type { ModelMessage } from 'ai';

import {
  checkInlineMedia,
  MAX_INLINE_MEDIA_BYTES,
} from '@/shared-utilities/inline-media';
import { stripTerminalControls } from '@/shared-utilities/text';

import { repairReplayedToolCalls, shortenText } from './tool-call-input';

/**
 * Longest single text string sent to a provider. OpenAI caps request
 * strings at 1,048,576 characters (`string_above_max_length`), and no
 * context window fits much more. Longer text keeps its start and end.
 */
export const MAX_OUTGOING_TEXT_LENGTH = 1_000_000;
const SHORTENED_OUTGOING_TEXT_LENGTH = 200_000;

/** Token allowance for one inline image or file in a request estimate. */
const MEDIA_TOKENS = 1_500;
/** Rough serialized-characters-per-token ratio for a request estimate. */
const CHARS_PER_TOKEN = 4;

export interface OutgoingRequestGuard {
  messages: ModelMessage[];
  /** Notes for inline media that was replaced because it cannot be decoded. */
  omittedMedia: string[];
  /** Number of text strings that were shortened. */
  shortenedTexts: number;
  /** Number of text and tool-output strings stripped of control characters. */
  strippedControlTexts: number;
  /** IDs of tool calls whose input or result was repaired or shortened. */
  repairedToolCallIds: string[];
  /** Rough input token estimate; media counts as a fixed allowance. */
  estimatedTokens: number;
}

type Part = Record<string, unknown>;

/**
 * Makes an outgoing request safe to send. Inline media a provider could not
 * decode (malformed base64, a truncated or corrupt PNG, ...) becomes a short
 * text note, text parts and tool outputs lose terminal escapes and control
 * characters (raw PTY output), and every text string is bounded. A provider rejects the whole
 * request for either, and every later request that replays the same item,
 * so one stored item could otherwise disable a session. Tool calls and
 * results are repaired by {@link repairReplayedToolCalls} first. Unchanged
 * messages keep their identity.
 */
export function guardOutgoingMessages(
  original: ModelMessage[],
): OutgoingRequestGuard {
  const { messages, repairedToolCallIds } = repairReplayedToolCalls(original);
  const state = {
    omittedMedia: [] as string[],
    shortenedTexts: 0,
    strippedControlTexts: 0,
    chars: 0,
    media: 0,
  };
  let changed = false;
  const guarded = messages.map((message): ModelMessage => {
    if (typeof message.content === 'string') {
      const text = boundText(stripControls(message.content, state), state);
      if (text === message.content) return message;
      changed = true;
      return { ...message, content: text } as ModelMessage;
    }
    let messageChanged = false;
    const content = (message.content as Part[]).map((part) => {
      const next = guardPart(part, state);
      if (next !== part) messageChanged = true;
      return next;
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content } as ModelMessage;
  });
  return {
    messages: changed ? guarded : messages,
    omittedMedia: state.omittedMedia,
    shortenedTexts: state.shortenedTexts,
    strippedControlTexts: state.strippedControlTexts,
    repairedToolCallIds,
    estimatedTokens:
      Math.ceil(state.chars / CHARS_PER_TOKEN) + state.media * MEDIA_TOKENS,
  };
}

type GuardState = {
  omittedMedia: string[];
  shortenedTexts: number;
  strippedControlTexts: number;
  chars: number;
  media: number;
};

function boundText(text: string, state: GuardState): string {
  const shortened = shortenText(
    text,
    MAX_OUTGOING_TEXT_LENGTH,
    SHORTENED_OUTGOING_TEXT_LENGTH,
  );
  if (shortened === null) {
    state.chars += text.length;
    return text;
  }
  state.shortenedTexts += 1;
  state.chars += shortened.length;
  return shortened;
}

function stripControls(text: string, state: GuardState): string {
  const stripped = stripTerminalControls(text);
  if (stripped !== text) state.strippedControlTexts += 1;
  return stripped;
}

function stripControlsDeep(value: unknown, state: GuardState): unknown {
  if (typeof value === 'string') return stripControls(value, state);
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = stripControlsDeep(item, state);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return value;
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const next = stripControlsDeep(item, state);
    if (next !== item) changed = true;
    return [key, next] as const;
  });
  return changed ? Object.fromEntries(entries) : value;
}

function guardPart(part: Part, state: GuardState): Part {
  switch (part.type) {
    case 'text': {
      if (typeof part.text !== 'string') return part;
      const text = boundText(stripControls(part.text, state), state);
      return text === part.text ? part : { ...part, text };
    }
    case 'reasoning': {
      if (typeof part.text !== 'string') return part;
      const text = boundText(part.text, state);
      return text === part.text ? part : { ...part, text };
    }
    case 'tool-call':
      state.chars += serializedLength(part.input);
      return part;
    case 'tool-result': {
      const output = guardToolOutput(part.output as Part, state);
      return output === part.output ? part : { ...part, output };
    }
    default:
      return guardMedia(part, state);
  }
}

function guardToolOutput(output: Part, state: GuardState): Part {
  switch (output.type) {
    case 'text':
    case 'error-text': {
      if (typeof output.value !== 'string') return output;
      const value = boundText(stripControls(output.value, state), state);
      return value === output.value ? output : { ...output, value };
    }
    case 'json':
    case 'error-json': {
      const value = stripControlsDeep(output.value, state);
      state.chars += serializedLength(value);
      return value === output.value ? output : { ...output, value };
    }
    case 'content': {
      if (!Array.isArray(output.value)) return output;
      let changed = false;
      const value = (output.value as Part[]).map((item) => {
        const next = guardPart(item, state);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? { ...output, value } : output;
    }
    default:
      state.chars += serializedLength(output.value);
      return output;
  }
}

/** False for a part whose inline media a provider could not decode. */
export function isReadableInlineMedia(part: object): boolean {
  const payload = inlinePayload(part as Part);
  return (
    payload === null || checkInlineMedia(payload.mediaType, payload.data).ok
  );
}

/** Replaces inline media a provider could not decode with a text note. */
function guardMedia(part: Part, state: GuardState): Part {
  const payload = inlinePayload(part);
  if (payload === null) {
    if (isMediaPart(part)) state.media += 1;
    return part;
  }
  state.media += 1;
  const check = checkInlineMedia(payload.mediaType, payload.data);
  if (check.ok) return part;
  const kind = payload.mediaType.startsWith('image') ? 'Image' : 'File';
  const note = `[${kind} omitted: the ${payload.mediaType} data is unreadable (${check.reason}), so it was not sent to the model.]`;
  state.omittedMedia.push(note);
  state.chars += note.length;
  return { type: 'text', text: note };
}

function isMediaPart(part: Part): boolean {
  return (
    part.type === 'image' ||
    part.type === 'file' ||
    part.type === 'reasoning-file' ||
    part.type === 'media' ||
    (typeof part.type === 'string' &&
      /^(?:image|file)-(?:data|url|id|reference|file-id|file-reference)$/.test(
        part.type,
      ))
  );
}

/** Inline bytes or base64 carried by a media part; `null` for references. */
function inlinePayload(
  part: Part,
): { mediaType: string; data: string | Uint8Array } | null {
  const declared =
    typeof part.mediaType === 'string' ? part.mediaType : undefined;
  switch (part.type) {
    case 'image':
      return fromData(part.image, declared ?? 'image');
    case 'file':
    case 'reasoning-file': {
      const data = part.data as unknown;
      if (isTagged(data)) {
        if (data.type === 'data') return fromData(data.data, declared ?? '');
        if (data.type === 'url') return fromData(data.url, declared ?? '');
        return null;
      }
      return fromData(data ?? part.url, declared ?? '');
    }
    case 'image-data':
    case 'file-data':
    case 'media':
      return typeof part.data === 'string'
        ? { mediaType: declared ?? 'image', data: part.data }
        : null;
    case 'image-url':
    case 'file-url':
      return fromData(part.url, declared ?? '');
    default:
      return null;
  }
}

function isTagged(value: unknown): value is { type: string } & Part {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    !(value instanceof ArrayBuffer) &&
    !(value instanceof URL) &&
    typeof (value as Part).type === 'string'
  );
}

function fromData(
  data: unknown,
  mediaType: string,
): { mediaType: string; data: string | Uint8Array } | null {
  if (data instanceof Uint8Array) return { mediaType, data };
  if (data instanceof ArrayBuffer)
    return { mediaType, data: new Uint8Array(data) };
  const text = data instanceof URL ? data.href : data;
  if (typeof text !== 'string') return null;
  const url = /^data:([^;,]*)((?:;[^;,]*)*),/i.exec(text.slice(0, 256));
  if (url) {
    const body = text.slice(url[0].length);
    return {
      mediaType: url[1] || mediaType,
      data: /;base64/i.test(url[2] ?? '') ? body : percentDecode(body),
    };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null;
  return { mediaType, data: text };
}

/** Decodes at most one byte past the inline media limit, so the check fails. */
function percentDecode(text: string): Uint8Array {
  const bytes = Buffer.allocUnsafe(
    Math.min(text.length * 3, MAX_INLINE_MEDIA_BYTES + 4),
  );
  let length = 0;
  for (
    let index = 0;
    index < text.length && length <= MAX_INLINE_MEDIA_BYTES;
    index++
  ) {
    const hex = text.slice(index + 1, index + 3);
    if (text[index] === '%' && /^[0-9a-f]{2}$/i.test(hex)) {
      bytes[length++] = Number.parseInt(hex, 16);
      index += 2;
    } else {
      const codePoint = text.codePointAt(index) ?? 0;
      const char = String.fromCodePoint(codePoint);
      length += bytes.write(char, length, 'utf8');
      index += char.length - 1;
    }
  }
  return new Uint8Array(bytes.subarray(0, length));
}

function serializedLength(value: unknown): number {
  try {
    return typeof value === 'string'
      ? value.length
      : (JSON.stringify(value)?.length ?? 0);
  } catch {
    return 0;
  }
}
