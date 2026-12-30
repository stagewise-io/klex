import type { ActivityView } from '@/activity-history';
import { isMemoryResultMessage } from '@/session/chat/extensions/memory/retrieval/memory-result';
import { timeHistoryBlocks } from '@/session/chat/extensions/time';
import {
  ACTIVITY_HISTORY_FILTER,
  createHistoryView,
} from '@/session/chat/utils/history-view';
import { headText, tailText } from '@/shared-utilities/text';

import { maskSecrets } from './tools/secrets';

// Writer-only: the main session keeps the shared activity view unchanged.
const HIDDEN_TOOLS = new Set([
  'recall',
  'learn',
  'getLearningResult',
  'readSkill',
  'createTodo',
  'changeTodoReminder',
  'clearTodo',
]);

const historyView = createHistoryView({
  transformers: { time: (data) => timeHistoryBlocks(data) },
  filter: {
    ...ACTIVITY_HISTORY_FILTER,
    skipMessage: isMemoryResultMessage,
    text: {
      roles: ['user', 'assistant'],
      limit: { max: 1_000, truncate: 'middle' },
    },
    // Events carry the conversation in metadata.data. Push notifications
    // typically split sender metadata and message text across the two fields.
    context: {
      ...(ACTIVITY_HISTORY_FILTER.context as Exclude<
        typeof ACTIVITY_HISTORY_FILTER.context,
        false
      >),
      metadata: { max: 1_500, truncate: 'quoted-middle', json: 'lines' },
      text: { max: 1_500, truncate: 'quoted-middle' },
    },
    tools: {
      ...(ACTIVITY_HISTORY_FILTER.tools as Exclude<
        typeof ACTIVITY_HISTORY_FILTER.tools,
        false
      >),
      // Wide enough to learn how the product works from what self read and ran.
      input: { max: 400, truncate: 'end', json: 'lines' },
      output: { max: 1_200, truncate: 'middle', json: 'plain' },
      skip: (name) => HIDDEN_TOOLS.has(name),
    },
  },
  lines: { messageLimit: 4_000, contextLimit: 3_600 },
});

const TERMINAL_CODES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences is the purpose.
  /(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_=>]|\u009c/g;

// Far above the view's own caps; bounds work on huge raw tool values.
const RAW_STRING_LIMIT = 20_000;

function strip(text: string): string {
  return text.replace(TERMINAL_CODES, '').replace(/\r\n?/g, '\n');
}

/** Terminal colours, cursor codes and carriage returns cost tokens and carry no facts. */
function clean(value: unknown, detail = false): unknown {
  if (typeof value === 'string') {
    const half = RAW_STRING_LIMIT / 2;
    // Strip each half alone: an escape cut open at the gap must not eat the tail.
    return maskSecrets(
      !detail && value.length > RAW_STRING_LIMIT
        ? `${strip(headText(value, half))}…${strip(tailText(value, half))}`
        : strip(value),
    );
  }
  if (Array.isArray(value)) return value.map((item) => clean(item, detail));
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        clean(nested, detail),
      ]),
    );
  return value;
}

/** `{ text }` tool outputs render as JSON; unwrap so line breaks stay real. */
function unwrapText(part: unknown): unknown {
  if (typeof part !== 'object' || part === null || !('output' in part))
    return part;
  const { output } = part;
  return typeof output === 'object' &&
    output !== null &&
    Object.keys(output).length === 1 &&
    'text' in output &&
    typeof output.text === 'string'
    ? { ...part, output: output.text }
    : part;
}

// The canonical reader bounds source bytes; page slicing, not projection, bounds
// detail output. Plain JSON avoids the compact serializer's depth/node limits.
const fullText = { max: Number.MAX_SAFE_INTEGER, truncate: 'end' as const };
const fullValue = { ...fullText, json: 'plain' as const };
const detailHistoryView = createHistoryView({
  transformers: { time: (data) => timeHistoryBlocks(data) },
  filter: {
    ...ACTIVITY_HISTORY_FILTER,
    skipMessage: isMemoryResultMessage,
    text: { roles: ['user', 'assistant'], limit: fullText },
    reasoning: false,
    tools: {
      name: fullText,
      input: fullValue,
      output: fullValue,
      error: fullText,
      skip: (name) => HIDDEN_TOOLS.has(name),
    },
    context: {
      source: fullText,
      metadata: fullValue,
      text: fullText,
      resources: { limit: fullText },
      media: 'placeholder',
    },
  },
});

/** Expand retained evidence without compact-view clipping; never expose raw secrets. */
export const writerDetailView: ActivityView = (messages) =>
  detailHistoryView.fit(
    messages.map((message) => ({
      ...message,
      parts: message.parts.map((part) => clean(unwrapText(part), true)),
    })) as typeof messages,
  );

/** Activity view for the memory writer: compact, terminal-clean, secrets masked. */
export const writerView: ActivityView = (messages) =>
  historyView.fit(
    messages.map(
      (message) =>
        ({
          ...message,
          parts: message.parts.map((part) => clean(unwrapText(part))),
        }) as typeof message,
    ),
  );
