import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import { redactText, scrubCredentials } from '@stagewise/logger';

const MAX_CAUSE_DEPTH = 5;
const MAX_FRAMES = 8;
const MAX_MESSAGE_LENGTH = 2_048;
const FINGERPRINT_FRAME_COUNT = 3;

/** One link of an error's cause chain, safe to persist and export. */
export interface ErrorCauseEntry {
  type: string;
  code?: string | number;
  statusCode?: number;
  /** Without credentials and quoted content. */
  message?: string;
  /** `function (file:line:col)` with the file reduced to its base name. */
  frames: string[];
}

export interface FingerprintParts {
  kind: string;
  component: string;
  category?: string | null;
  code?: string | number | null;
  causes: readonly ErrorCauseEntry[];
}

const FRAME_PATTERN = /^\s*at (?:(?:async )?(.+?) \()?(.+?):(\d+):(\d+)\)?$/;

/**
 * Klex frames first: dependency frames are kept only when an error carries no
 * klex frame at all. In the single bundle every frame is klex's.
 */
function parseFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const own: string[] = [];
  const dependency: string[] = [];
  for (const line of stack.split('\n')) {
    const match = FRAME_PATTERN.exec(line);
    if (!match) continue;
    const [, fn, file, row, column] = match;
    if (!file || file.startsWith('node:')) continue;
    const frame = `${fn ?? '<anonymous>'} (${basename(file)}:${row ?? '0'}:${column ?? '0'})`;
    (/[\\/]node_modules[\\/]/.test(file) ? dependency : own).push(frame);
  }
  return (own.length > 0 ? own : dependency).slice(0, MAX_FRAMES);
}

function nextCause(value: object): unknown {
  const record = value as Record<string, unknown>;
  if (record.cause != null) return record.cause;
  // AI SDK RetryError keeps the provider failure in lastError.
  if (record.lastError != null) return record.lastError;
  if (Array.isArray(record.errors) && record.errors.length > 0)
    return record.errors[0];
  return undefined;
}

function scrubMessage(message: string): string {
  const scrubbed = scrubCredentials(redactText(message));
  return scrubbed.length > MAX_MESSAGE_LENGTH
    ? `${scrubbed.slice(0, MAX_MESSAGE_LENGTH)}…`
    : scrubbed;
}

function describeLink(value: unknown): ErrorCauseEntry {
  if (value instanceof Error || (value && typeof value === 'object')) {
    const record = value as Record<string, unknown>;
    const entry: ErrorCauseEntry = {
      type:
        typeof record.name === 'string' && record.name
          ? record.name
          : (value.constructor?.name ?? 'Object'),
      frames: parseFrames(record.stack),
    };
    const code = record.code;
    if (typeof code === 'string' || typeof code === 'number') entry.code = code;
    const status = record.statusCode ?? record.status;
    if (typeof status === 'number') entry.statusCode = status;
    if (typeof record.message === 'string' && record.message)
      entry.message = scrubMessage(record.message);
    return entry;
  }
  return {
    type: typeof value,
    ...(value === undefined || value === null
      ? {}
      : { message: scrubMessage(String(value)) }),
    frames: [],
  };
}

/** Outermost error first, root cause last. Cycles and depth are bounded. */
export function describeErrorChain(error: unknown): ErrorCauseEntry[] {
  if (error == null) return [];
  const chain: ErrorCauseEntry[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (
    current != null &&
    chain.length < MAX_CAUSE_DEPTH &&
    !seen.has(current)
  ) {
    seen.add(current);
    chain.push(describeLink(current));
    current =
      current && typeof current === 'object' ? nextCause(current) : undefined;
  }
  return chain;
}

/**
 * The provider's own error envelope (`{ error: { message, type, code, param } }`
 * from OpenAI and Anthropic, `{ error: { code, message, status } }` from
 * Google), found on the first cause-chain link that carries one. `message`
 * is the provider's own text, which the error's own message may cut or
 * wrap.
 */
export interface ProviderErrorDetails {
  statusCode?: number;
  code?: string | number;
  type?: string;
  /** The request field the provider rejected, e.g. `input[57].arguments`. */
  param?: string;
  /** Without credentials and quoted content. */
  message?: string;
}

const MAX_PROVIDER_MESSAGE_LENGTH = 4_096;
// Leaves room for the other fields within the exported 8,192 characters.
const MAX_PROVIDER_MESSAGE_JSON_LENGTH = 7_000;
const PROVIDER_TOKEN_PATTERN = /^[\w.\-[\]]{1,128}$/;
const PROVIDER_PARAM_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_]*(?:\[\d{1,9}\]|\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/**
 * The provider's rejected request field when it is a request path such as
 * `input[57].arguments`; anything else, including credential-shaped values,
 * is dropped.
 */
export function providerErrorParam(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= 128 &&
    PROVIDER_PARAM_PATTERN.test(value) &&
    scrubCredentials(value) === value
    ? value
    : undefined;
}

/** Cuts `text` so its JSON encoding fits `limit` characters. */
function fitJsonString(text: string, limit: number): string {
  let fitted = text;
  for (
    let overflow = JSON.stringify(fitted).length - limit;
    overflow > 0;
    overflow = JSON.stringify(fitted).length - limit
  ) {
    fitted = `${fitted.slice(0, Math.max(0, fitted.length - overflow - 1))}…`;
  }
  return fitted;
}

function providerEnvelope(record: Record<string, unknown>): unknown {
  const data = record.data;
  if (data && typeof data === 'object' && 'error' in data)
    return (data as { error: unknown }).error;
  if (typeof record.responseBody !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(record.responseBody);
    if (parsed && typeof parsed === 'object' && 'error' in parsed)
      return (parsed as { error: unknown }).error;
  } catch {
    // A non-JSON body is the provider's message itself.
  }
  return record.responseBody.trim() ? record.responseBody : undefined;
}

function providerToken(value: unknown): string | undefined {
  return typeof value === 'string' &&
    PROVIDER_TOKEN_PATTERN.test(value) &&
    scrubCredentials(value) === value
    ? value
    : undefined;
}

export function describeProviderError(
  error: unknown,
): ProviderErrorDetails | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && current && typeof current === 'object';
    depth++
  ) {
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const envelope = providerEnvelope(record);
    if (envelope !== undefined) {
      const details: ProviderErrorDetails = {};
      if (typeof record.statusCode === 'number')
        details.statusCode = record.statusCode;
      const fields =
        envelope && typeof envelope === 'object'
          ? (envelope as Record<string, unknown>)
          : { message: envelope };
      const code = fields.code;
      if (typeof code === 'number') details.code = code;
      else if (providerToken(code)) details.code = code as string;
      const type = providerToken(fields.type) ?? providerToken(fields.status);
      if (type) details.type = type;
      const param = providerErrorParam(fields.param);
      if (param) details.param = param;
      if (typeof fields.message === 'string' && fields.message) {
        const scrubbed = scrubCredentials(redactText(fields.message));
        details.message = fitJsonString(
          scrubbed.length > MAX_PROVIDER_MESSAGE_LENGTH
            ? `${scrubbed.slice(0, MAX_PROVIDER_MESSAGE_LENGTH)}…`
            : scrubbed,
          MAX_PROVIDER_MESSAGE_JSON_LENGTH,
        );
      }
      return details;
    }
    current = nextCause(current);
  }
  return undefined;
}

export function rootCause(
  causes: readonly ErrorCauseEntry[],
): ErrorCauseEntry | undefined {
  return causes.at(-1);
}

function functionName(frame: string): string {
  const index = frame.indexOf(' (');
  return index < 0 ? frame : frame.slice(0, index);
}

/**
 * Stable across restarts and releases: no messages, ids or line numbers, only
 * the issue identity, the root cause's type and code, and its top function
 * names.
 */
export function fingerprintIssue(parts: FingerprintParts): string {
  const root = rootCause(parts.causes);
  const frameSource =
    [...parts.causes].reverse().find((entry) => entry.frames.length > 0)
      ?.frames ?? [];
  const material = [
    parts.kind,
    parts.component,
    parts.category ?? '',
    String(parts.code ?? root?.code ?? root?.statusCode ?? ''),
    root?.type ?? '',
    ...frameSource.slice(0, FINGERPRINT_FRAME_COUNT).map(functionName),
  ].join('\u0000');
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/** Drops messages, keeping types, codes and frames. */
export function withoutMessages(
  causes: readonly ErrorCauseEntry[],
): ErrorCauseEntry[] {
  return causes.map(({ message: _message, ...entry }) => entry);
}

function truncateMessage(
  entry: ErrorCauseEntry,
  maxLength: number,
): ErrorCauseEntry {
  if (!entry.message) return entry;
  // Count and cut by code point so serialized output stays valid UTF-8.
  const codePoints = Array.from(entry.message);
  if (codePoints.length <= maxLength) return entry;
  return { ...entry, message: `${codePoints.slice(0, maxLength).join('')}…` };
}

const CAUSE_SHRINK_STEPS: readonly ((
  cause: ErrorCauseEntry[],
) => ErrorCauseEntry[])[] = [
  (cause) =>
    cause.map((entry) => ({ ...entry, frames: entry.frames.slice(0, 3) })),
  (cause) => cause.map((entry) => truncateMessage(entry, 512)),
  (cause) => cause.slice(-2),
  (cause) =>
    cause.map((entry) => ({ ...entry, frames: entry.frames.slice(0, 1) })),
  (cause) => cause.map((entry) => truncateMessage(entry, 128)),
  (cause) => cause.slice(-1),
  (cause) => cause.map(({ message: _message, ...entry }) => entry),
  () => [],
];

/**
 * Shrinks frames, then messages, then outer causes (the root cause goes last)
 * until `fits` holds, so a size-capped JSON consumer never receives cut text.
 */
export function fitCauseChain(
  cause: ErrorCauseEntry[],
  fits: (cause: ErrorCauseEntry[]) => boolean,
): ErrorCauseEntry[] {
  let fitted = cause;
  if (fits(fitted)) return fitted;
  for (const shrink of CAUSE_SHRINK_STEPS) {
    fitted = shrink(fitted);
    if (fits(fitted)) return fitted;
  }
  return fitted;
}
