/**
 * Keeps text that people or models wrote out of every log sink.
 *
 * Content fields become their shape, and errors keep everything except the
 * parts that quote their input. The rule goes by field name, so a new tool
 * needs no entry anywhere: its arguments sit below `input`.
 */

const MAX_DEPTH = 5;
const MAX_ARRAY_ITEMS = 10;
const MAX_OBJECT_ENTRIES = 32;
const MAX_FIELD_ENTRIES = 128;
const MAX_TEXT_LENGTH = 2_000;

/**
 * User/model content, matched against each dot-separated name segment whose
 * final snake_case word is a content noun (`text`, `tool_result`,
 * `input_messages`), but not counters such as `input_tokens`.
 */
const CONTENT_FIELD_PATTERN =
  /(?:^|_)(?:prompts?|completions?|instructions?|messages?|contents?|text|body|arguments?|args|inputs?|outputs?|results?|transcripts?|summary|query|titles?|descriptions?|subject|caption|snippet|questions?|answers?)$/i;
/** Prose that explains a failure; only what it quotes can be content. */
const ERROR_FIELD_PATTERN =
  /(?:^|[._])(?:errors?|err|exceptions?|reasons?|failures?|causes?|details?|stack(?:_?trace)?)(?:[._](?:message|description|details?|reason|text|stack(?:_?trace)?))?$/i;
const ERROR_TEXT_KEYS = new Set([
  'message',
  'description',
  'statusText',
  'title',
]);
const IDENTIFIER_FIELD_PATTERN = /(?:^|_)ids?$/;
const IDENTIFIER_PATTERN =
  /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z]{2,12}_(?=[A-Za-z]*\d)[A-Za-z0-9]{16,64})$/i;
/** Also matches the placeholders of `describeShape` itself. */
const FIELD_NAME_PATTERN = /^(?:[\w$.@-]{1,64}|key\(\d+\)|…)$/;
/** Output of `describeShape`, so describing a shape again changes nothing. */
const SHAPE_PATTERN =
  /^(?:(?:string|array|object|bytes|key)\(\d+\)|… \d+ more)$/;
const OMITTED_PATTERN = /^… \d+ more$/;

export function toSnakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase();
}

export function isContentLogField(key: string): boolean {
  return key
    .split('.')
    .some((segment) => CONTENT_FIELD_PATTERN.test(toSnakeCase(segment)));
}

function isErrorLogField(key: string): boolean {
  return ERROR_FIELD_PATTERN.test(toSnakeCase(key));
}

function safeKey(key: string): string {
  return FIELD_NAME_PATTERN.test(key) ? key : `key(${key.length})`;
}

/**
 * Field names, types and lengths of a value, without its text. Numbers,
 * booleans and generated IDs in ID fields stay readable:
 * `{ chatId: 7, text: 'hi' }` becomes `{ chatId: 7, text: 'string(2)' }`.
 */
export function describeShape(value: unknown, key = '', depth = 0): unknown {
  if (typeof value === 'string') {
    const keep =
      SHAPE_PATTERN.test(value) ||
      (IDENTIFIER_FIELD_PATTERN.test(toSnakeCase(key)) &&
        IDENTIFIER_PATTERN.test(value));
    return keep ? value : `string(${value.length})`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return typeof value;
  if (value instanceof Error) return redactError(value);
  if (ArrayBuffer.isView(value)) return `bytes(${value.byteLength})`;
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return `array(${value.length})`;
    const isShape =
      value.length === MAX_ARRAY_ITEMS + 1 &&
      OMITTED_PATTERN.test(value.at(-1));
    const items = value
      .slice(0, isShape ? value.length : MAX_ARRAY_ITEMS)
      .map((item) => describeShape(item, key, depth + 1));
    const omitted = value.length - items.length;
    return omitted > 0 ? [...items, `… ${omitted} more`] : items;
  }
  const entries = Object.entries(value);
  if (depth >= MAX_DEPTH) return `object(${entries.length})`;
  const shape = entries
    .slice(0, '…' in value ? MAX_OBJECT_ENTRIES + 1 : MAX_OBJECT_ENTRIES)
    .map(([name, entry]) => [
      safeKey(name),
      describeShape(entry, name, depth + 1),
    ]);
  const omitted = entries.length - shape.length;
  if (omitted > 0) shape.push(['…', `… ${omitted} more`]);
  return Object.fromEntries(shape);
}

/**
 * Masks bearer tokens, API keys, signed query parameters, quoted credential
 * keys and URL userinfo in free text.
 */
export function scrubCredentials(value: string): string {
  return (
    value
      .replace(/bearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk|rk)-[a-z0-9_-]{16,}/gi, '[REDACTED]')
      .replace(/([?&](?:key|sig|signature)=)[^&\s"']+/gi, '$1[REDACTED]')
      // Quoted credential keys, also inside escaped JSON such as `responseBody`.
      .replace(
        /(\\?["'][a-z_.-]*(?:api[_-]?key|secret|password|token|authorization|cookie|credentials?|client[_-]?assertion)\\?["']\s*:\s*\\?["'])[^"'\\]*/gi,
        '$1[REDACTED]',
      )
      .replace(
        /(?:api[_-]?key|token|secret|password|client[_-]?assertion)[=:]\s*[^\s,;&]+/gi,
        '[REDACTED]',
      )
      // Unquoted header form; the scheme word (`Basic`) is not the secret.
      .replace(
        /\b(authorization\s*[=:]\s*)(?:[a-z-]+\s+)?[^\s,;&"']+/gi,
        '$1[REDACTED]',
      )
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
  );
}

const cut = (length: number): string => `[${length} characters]`;

/** Markdown files are named after memory notes, so their names are content. */
function redactPath(path: string): string {
  return path
    .split('/')
    .map((segment) => {
      if (/\.md$/i.test(segment)) return `${cut(segment.length - 3)}.md`;
      return /\s/.test(segment) ? cut(segment.length) : segment;
    })
    .join('/');
}

const PATH_PATTERN = /^(?:[a-z][a-z0-9+.-]*:\/\/|\.{0,2}\/|[A-Za-z]:\\)/i;
/**
 * `input[57].arguments`, `messages.0.content`. A lone name such as
 * `max_tokens` could be a note title, so it needs a technical word before it.
 */
const FIELD_PATH_PATTERN =
  /^(?=.*(?:\[\d*\]|\.\d+\.))[A-Za-z_$][\w$]*(?:\.[\w$]+|\[\d*\])*$/;
/** Words before a quoted technical name rather than quoted content. */
const TECHNICAL_NAME_PREFIX =
  /(?:\b(?:param|parameter|property|reading|argument|option|model|tool|provider|server|namespace|module|package|function|method|type|role|header|variable|protocol|expected|one of|key|keys):?\s*|\|)$/i;

function redactQuoted(text: string): string {
  return text.replace(
    /"((?:\\[\s\S]|[^"\\])*)(?:"|$)|“([^”]*)”|`([^`]*)`|(?<![\p{L}\p{N}])'((?:[^'\n]|'(?=[\p{L}\p{N}]))*)'(?![\p{L}\p{N}])/gu,
    (match, double, curly, backtick, single, offset: number) => {
      const quoted: string = double ?? curly ?? backtick ?? single ?? '';
      if (!quoted) return match;
      if (PATH_PATTERN.test(quoted)) return `'${redactPath(quoted)}'`;
      const technical =
        quoted.length <= 128 &&
        /^[\w$./:@[\]-]+$/.test(quoted) &&
        (backtick !== undefined ||
          FIELD_PATH_PATTERN.test(quoted) ||
          TECHNICAL_NAME_PREFIX.test(
            text.slice(Math.max(0, offset - 32), offset),
          ));
      return technical ? match : cut(quoted.length);
    },
  );
}

/** A Zod message is its issue list as JSON: keep path, message and code. */
function summarizeZodIssues(text: string): string {
  const start = text.indexOf('[\n  {');
  const end = text.lastIndexOf('\n]');
  if (start < 0 || end < start) return text;
  try {
    const issues = JSON.parse(text.slice(start, end + 2)) as {
      path?: unknown[];
      message?: unknown;
      code?: unknown;
    }[];
    const summary = issues
      .slice(0, MAX_ARRAY_ITEMS)
      .map(({ path, message, code }) => {
        const field = (path ?? []).map((part) => safeKey(String(part)));
        return `${field.join('.') || '(root)'}: ${String(message)} (${String(code)})`;
      })
      .join('; ');
    return text.slice(0, start) + summary + text.slice(end + 2);
  } catch {
    return text;
  }
}

/**
 * Cuts what an error message quotes from its input and keeps the rest:
 * AI SDK `Value:`/`Text:` payloads, JSON parser excerpts and quoted strings.
 * Unquoted prose, such as a provider's 502 explanation, stays. Credentials go
 * before the length cut, which could otherwise split one beyond recognition.
 */
export function redactText(text: string): string {
  const payload = /: (?:Value|Text): /.exec(text);
  if (payload) {
    const start = payload.index + payload[0].length;
    const marker = '.\nError message: ';
    const end = text.lastIndexOf(marker);
    const cause = end >= start ? text.slice(end + marker.length) : undefined;
    const length = (cause === undefined ? text.length : end) - start;
    return [
      redactText(text.slice(0, payload.index)),
      payload[0],
      cut(length),
      ...(cause === undefined ? [] : [marker, redactText(cause)]),
    ].join('');
  }
  const redacted = scrubCredentials(
    redactQuoted(
      summarizeZodIssues(text).replace(
        /(?:\.\.\.)?"([\s\S]*)"(?:\.\.\.)? is not valid JSON/,
        (_match, source: string) => `${cut(source.length)} is not valid JSON`,
      ),
    ),
  );
  return redacted.length > MAX_TEXT_LENGTH
    ? `${redacted.slice(0, MAX_TEXT_LENGTH)}… ${cut(redacted.length - MAX_TEXT_LENGTH)}`
    : redacted;
}

const isResponseBody = (key: string) => /^response_?body$/i.test(key);

function redactResponseBody(body: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object')
      return redactErrorDetail('', parsed, 1);
  } catch {
    // Not JSON: a proxy's plain-text or HTML error page.
  }
  return redactText(body);
}

/**
 * One property of an error or error-like object. Explanations lose their
 * quotes, single tokens such as codes and URLs stay, other text becomes its
 * length.
 */
function redactErrorDetail(
  key: string,
  value: unknown,
  depth: number,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (value instanceof Error) return redactError(value, depth, seen);
  if (typeof value === 'string') {
    if (isResponseBody(key)) return redactResponseBody(value);
    if (ERROR_TEXT_KEYS.has(key) || isErrorLogField(key))
      return redactText(value);
    if (key === 'value' || isContentLogField(key)) return describeShape(value);
    if (PATH_PATTERN.test(value)) return redactPath(value);
    return /^\S{1,256}$/.test(value) ? value : describeShape(value);
  }
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Date) return value.toJSON();
  if (key === 'value' || isContentLogField(key) || depth >= MAX_DEPTH)
    return describeShape(value, key, depth);
  if (Array.isArray(value))
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => redactErrorDetail(key, item, depth + 1, seen));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, MAX_OBJECT_ENTRIES)
      .map(([name, entry]) => [
        safeKey(name),
        redactErrorDetail(name, entry, depth + 1, seen),
      ]),
  );
}

/**
 * A copy of `error` for the log: same name, code, status, URL, stack frames
 * and causes, without the input that messages and provider fields repeat.
 */
function redactError(
  error: Error,
  depth = 0,
  seen = new WeakMap<object, unknown>(),
): Error {
  const known = seen.get(error);
  if (known) return known as Error;
  const message = String(error.message);
  const safe = new Error(redactText(message));
  seen.set(error, safe);
  const hidden = (name: string, value: unknown) =>
    Object.defineProperty(safe, name, {
      value,
      configurable: true,
      writable: true,
    });
  // Sandboxed code can throw an error with any text as its name.
  const name = /^[\w$.]{1,64}$/.test(error.name) ? error.name : 'Error';
  hidden('name', name);
  // The stack starts with the message, which can span several lines.
  const stack = typeof error.stack === 'string' ? error.stack : '';
  const messageStart = message ? stack.indexOf(message) : -1;
  const frames = (
    messageStart < 0 ? stack : stack.slice(messageStart + message.length)
  )
    .split('\n')
    .filter((line) => /^\s+at /.test(line));
  hidden('stack', [`${name}: ${safe.message}`, ...frames].join('\n'));
  if (depth >= MAX_DEPTH) return safe;

  const { errors } = error as { errors?: unknown };
  const details: Record<string, unknown> = {
    ...(Array.isArray(errors) ? { errors } : {}),
    ...error,
  };
  for (const [key, value] of Object.entries(details)) {
    // `requestBodyValues` repeats the whole prompt and can be megabytes long.
    if (
      ['name', 'message', 'stack', 'cause', 'requestBodyValues'].includes(key)
    )
      continue;
    (safe as unknown as Record<string, unknown>)[key] = redactErrorDetail(
      key,
      value,
      depth + 1,
      seen,
    );
  }
  if (error.cause !== undefined)
    hidden('cause', redactErrorDetail('cause', error.cause, depth + 1, seen));
  return safe;
}

function redactField(key: string, value: unknown, depth: number): unknown {
  if (value instanceof Error) return redactError(value);
  if (isErrorLogField(key)) {
    return typeof value === 'string'
      ? redactText(value)
      : redactErrorDetail(key, value, depth);
  }
  if (typeof value === 'string' && isResponseBody(key))
    return redactResponseBody(value);
  if (isContentLogField(key)) return describeShape(value, key, depth);
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Date) return value;
  if (depth >= MAX_DEPTH || ArrayBuffer.isView(value))
    return describeShape(value, key, depth);
  if (Array.isArray(value))
    return value
      .slice(0, MAX_FIELD_ENTRIES)
      .map((item) => redactField(key, item, depth + 1));
  return redactFields(value as Record<string, unknown>, depth + 1);
}

function redactFields(
  fields: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields)
      .slice(0, MAX_FIELD_ENTRIES)
      .map(([key, value]) => [
        key,
        // The bot issue reporter has already projected these JSON strings.
        key.startsWith('klex.issue.') ? value : redactField(key, value, depth),
      ]),
  );
}

/** Redacts the arguments of one log call; plain message strings stay. */
export function redactLogArguments(args: unknown[]): unknown[] {
  return args.map((arg) => {
    if (typeof arg !== 'object' || arg === null) return arg;
    try {
      return arg instanceof Error
        ? redactError(arg)
        : redactFields(arg as Record<string, unknown>);
    } catch {
      // A throwing getter must not break the caller, nor let content through.
      return { 'log.redaction_failed': true };
    }
  });
}
