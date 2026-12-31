import { stringify } from 'yaml';

import protocol from './system-prompt-part.md';
import type { HistorySegment } from './types';

export type Provenance = 'trusted' | 'bot' | 'external';
/** Unlisted keys remain external unless a producer explicitly selects a default. */
export interface FieldPolicy {
  defaultSource?: Provenance;
  sources?: Readonly<Record<string, Provenance>>;
}
export type BlockField =
  | { key: string; kind: 'value'; value: unknown; source: Provenance }
  | { key: string; kind: 'fields'; fields: readonly BlockField[] }
  | { key: string; kind: 'sequence'; items: readonly BlockField[] }
  | {
      key: string;
      kind: 'table';
      columns: readonly string[];
      rows: readonly (readonly unknown[])[];
      source: Provenance;
    }
  | {
      key: string;
      kind: 'media';
      media: Extract<HistorySegment, { type: 'media' }>;
    };
export type DataBlock = { type: string } & (
  | { value: string; fields?: never }
  | { fields: readonly BlockField[]; body?: BlockField; value?: never }
);
export type BlockLine = string | Extract<HistorySegment, { type: 'media' }>;
export const RECORD_SEPARATOR = '\n\n';
export const LINES_FORMAT_PROMPT = protocol.trimEnd();

export function normalizeBlockText(value: string): string {
  return (
    value
      .replace(/\r\n|[\r\v\f\u0085\u2028\u2029]/g, '\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: normalize data at the presentation boundary
      .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, '')
  );
}
export function inline(value: string): string {
  return normalizeBlockText(value).replace(/\n/g, ' ');
}
export function quote(
  value: string,
  source: Provenance = 'external',
): string[] {
  const prefix = source === 'bot' ? '~ ' : source === 'external' ? '¦ ' : '  ';
  return normalizeBlockText(value)
    .split('\n')
    .map((line) => prefix + line);
}
export function serializeContextValue(value: unknown): string {
  return stringify(value, {
    lineWidth: 0,
    aliasDuplicateObjects: false,
  }).replace(/\n$/, '');
}
export function field(
  key: string,
  value: unknown,
  source: Provenance = 'external',
): BlockField {
  return { key, kind: 'value', value, source };
}
export function tableField(
  key: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  source: Provenance = 'external',
): BlockField {
  return { key, kind: 'table', columns, rows, source };
}
export function tableText(
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const cell = (value: unknown) =>
    inline(String(value ?? ''))
      .replaceAll('\\', '\\\\')
      .replaceAll('|', '\\|');
  return [columns, ...rows]
    .map((row) => `| ${row.map(cell).join(' | ')} |`)
    .join('\n');
}
function token(value: string): string {
  return value.replace(/[^A-Za-z0-9_.+/-]/g, '_').slice(0, 64) || '_';
}
function scalar(value: unknown): string {
  if (typeof value !== 'string') return serializeContextValue(value);
  const text = normalizeBlockText(value);
  return text &&
    text === text.trim() &&
    !/^[\s[\]{}#&*!|>'"%@`,?:~-]|: | #/.test(text)
    ? text
    : JSON.stringify(text);
}
function fieldLines(entry: BlockField, depth = 0): BlockLine[] {
  const pad = '  '.repeat(depth);
  const key = token(entry.key);
  if (entry.kind === 'fields')
    return [
      `${pad}${key}:${entry.fields.length ? '' : ' {}'}`,
      ...entry.fields.flatMap((child) => fieldLines(child, depth + 1)),
    ];
  if (entry.kind === 'sequence')
    return [
      `${pad}${key}: |`,
      ...entry.items.flatMap((item) => fieldLines(item, depth).slice(1)),
    ];
  if (entry.kind === 'media')
    return [
      `${pad}${key}: |`,
      ...quote(`${entry.media.kind} ${entry.media.mediaType}`, 'external'),
      entry.media,
    ];
  const value =
    entry.kind === 'table'
      ? tableText(entry.columns, entry.rows)
      : typeof entry.value === 'string'
        ? entry.value
        : serializeContextValue(entry.value);
  if (
    entry.kind === 'value' &&
    entry.source === 'trusted' &&
    (entry.value === null ||
      typeof entry.value !== 'object' ||
      value === '[]' ||
      value === '{}') &&
    !normalizeBlockText(value).includes('\n')
  )
    return [`${pad}${key}: ${scalar(entry.value)}`];
  const lines =
    entry.kind === 'table' && entry.source === 'trusted'
      ? value.split('\n')
      : quote(value, entry.source);
  return [
    `${pad}${key}: |`,
    ...lines.map((line) =>
      entry.source === 'trusted' && entry.kind !== 'table' ? pad + line : line,
    ),
  ];
}
export function blockLines(block: DataBlock): BlockLine[] {
  const header = `# ${token(block.type)}`;
  if (block.value !== undefined) {
    const value = normalizeBlockText(block.value);
    if (value.includes('\n'))
      throw new Error('Single-value blocks cannot contain line breaks');
    return [`${header} ${value || '""'}`];
  }
  const body = block.body ? fieldLines(block.body) : [];
  return [
    header,
    ...(body.length > 1
      ? body.slice(1)
      : body.map((line) =>
          typeof line === 'string' ? line.slice(line.indexOf(':') + 2) : line,
        )),
    ...block.fields.flatMap((entry) => fieldLines(entry)),
  ];
}
export function renderDataBlock(block: DataBlock): string {
  return blockLines(block)
    .filter((line) => typeof line === 'string')
    .join('\n');
}
export function renderBlockSegments(block: DataBlock): HistorySegment[] {
  const segments: HistorySegment[] = [];
  let lines: string[] = [];
  for (const line of blockLines(block)) {
    if (typeof line === 'string') lines.push(line);
    else {
      segments.push({ type: 'text', text: `${lines.join('\n')}\n` }, line);
      lines = [];
    }
  }
  segments.push({
    type: 'text',
    text: `${lines.join('\n')}${RECORD_SEPARATOR}`,
  });
  return segments;
}
export function joinDataBlocks(blocks: readonly DataBlock[]): string {
  return blocks.map(renderDataBlock).join(RECORD_SEPARATOR);
}
/** Each policy applies to the complete value, including nested objects and arrays. */
export function dataFields(
  data: Readonly<Record<string, unknown>>,
  policy: Provenance | FieldPolicy = 'external',
): BlockField[] {
  const { defaultSource = 'external', sources = {} } =
    typeof policy === 'string' ? { defaultSource: policy } : policy;
  return Object.entries(data)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) =>
      field(
        key,
        value,
        Object.hasOwn(sources, key) ? sources[key] : defaultSource,
      ),
    );
}

/** Object records use a per-key policy; scalar payloads use a content field.
 * Header-only single values use renderDataBlock({ type, value }).
 */
export function dataBlock(
  type: string,
  value: unknown,
  source: Provenance | FieldPolicy = 'external',
): DataBlock {
  return {
    type,
    fields:
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? dataFields(value as Record<string, unknown>, source)
        : dataFields({ content: value }, source),
  };
}
export function renderDataRecord(
  type: string,
  value: unknown,
  source: Provenance | FieldPolicy = 'external',
): string {
  return renderDataBlock(dataBlock(type, value, source));
}
