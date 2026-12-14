import {
  type Document,
  isAlias,
  isCollection,
  isMap,
  isNode,
  isScalar,
  parseDocument,
  Scalar,
} from 'yaml';

import {
  MAX_BODY_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_NAME_LENGTH,
  MAX_REFERENCE_LENGTH,
  SKILL_NAME_PATTERN,
} from './skills-config';

/** Content of one Agent Skills `SKILL.md`. */
export interface SkillDocument {
  name: string;
  description: string;
  body: string;
}

export function isValidSkillName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && SKILL_NAME_PATTERN.test(name);
}

/** Namespaces use the same slug syntax as skill names. */
export function isValidSkillNamespace(namespace: string): boolean {
  return isValidSkillName(namespace);
}

/** Qualified skill id: `namespace/name`. */
export function formatSkillId(namespace: string, name: string): string {
  return `${namespace}/${name}`;
}

/** Null unless `id` is a valid `namespace/name`. */
export function parseSkillId(
  id: string,
): { namespace: string; name: string } | null {
  const separator = id.indexOf('/');
  if (separator <= 0) return null;
  const namespace = id.slice(0, separator);
  const name = id.slice(separator + 1);
  if (!isValidSkillNamespace(namespace) || !isValidSkillName(name)) return null;
  return { namespace, name };
}

/**
 * True for a description that is only a YAML block symbol such as `>` or
 * `|-`. Older Klex versions read `description: >` blocks as that symbol and
 * could save it back, so such skills need their description rewritten.
 */
export function isBlockSymbolDescription(description: string): boolean {
  return /^[>|][1-9+-]*$/.test(description.trim());
}

/** Null when valid, otherwise the reason. */
export function validateSkill(skill: SkillDocument): string | null {
  if (!isValidSkillName(skill.name)) return `invalid name "${skill.name}"`;
  const description = skill.description.trim();
  if (!description) return 'empty description';
  if (/[\n\r\u0085\u2028\u2029]/u.test(description))
    return 'multi-line description';
  if (description.length > MAX_DESCRIPTION_LENGTH)
    return 'description too long';
  if (!skill.body.trim()) return 'empty body';
  if (skill.body.length > MAX_BODY_LENGTH) return 'body too long';
  return null;
}

/** Null when valid, otherwise the reason. Names use skill-name syntax, stored as `<name>.md`. */
export function validateReference(
  reference: string,
  content: string,
): string | null {
  if (!isValidSkillName(reference))
    return `invalid reference name "${reference}"`;
  if (!content.trim()) return 'empty reference';
  if (content.length > MAX_REFERENCE_LENGTH) return 'reference too long';
  return null;
}

/**
 * Serializes an Agent Skills `SKILL.md`. Name and description are JSON
 * strings, which is valid YAML double-quoted syntax, so no YAML library is
 * needed and names like `true` or `123` stay strings.
 */
export function serializeSkill(skill: SkillDocument): string {
  return [
    '---',
    `name: ${JSON.stringify(skill.name)}`,
    `description: ${JSON.stringify(skill.description.trim())}`,
    '---',
    '',
    `${skill.body.trim()}\n`,
  ].join('\n');
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** An unquoted block symbol line value, maybe followed by a comment: `> # note`. */
const BLOCK_HEADER = /^[>|][1-9+-]*\s*(#.*)?$/;

const LINE_BREAKS = /[\n\r\u0085\u2028\u2029]+/u;

/** A readable skill, or the reason the file is not one. */
export type SkillReadResult =
  | { skill: SkillDocument; error?: undefined }
  | { skill?: undefined; error: string };

/** Parses a `SKILL.md`; null when it is not a readable skill. */
export function parseSkill(content: string): SkillDocument | null {
  return readSkill(content).skill ?? null;
}

/**
 * Reads a `SKILL.md`. Only the top-level `name` and `description` are used,
 * and a multi-line description becomes one line.
 *
 * When the front matter is valid YAML, YAML's values are used, except that an
 * unquoted value written on the key's own line is read exactly as the pre-YAML
 * line reader read it (a ` #` tail, tag, anchor or `[flow]` text included), so
 * skills that loaded before keep loading unchanged. When strict YAML rejects
 * the front matter (for example `description: Use when: x`), the line reader
 * is used.
 */
export function readSkill(content: string): SkillReadResult {
  const match = FRONTMATTER.exec(content.replace(/^\uFEFF/, ''));
  if (!match) return { error: 'missing front matter' };
  const front = match[1] ?? '';
  const body = (match[2] ?? '').trim();

  let yamlError: string;
  try {
    const document = parseDocument(front, {
      schema: 'failsafe',
      // The unique-key check is quadratic; duplicates resolve last-wins below.
      uniqueKeys: false,
    });
    const [firstError] = document.errors;
    if (!firstError) {
      const name = yamlText(front, document, 'name');
      const description = joinLines(
        yamlText(front, document, 'description') ?? '',
      );
      if (!name || !description)
        return { error: 'missing name or description' };
      return { skill: { name, description, body } };
    }
    yamlError = errorSuffix(firstError.message);
  } catch (error) {
    yamlError = errorSuffix(
      error instanceof Error ? error.message : String(error),
    );
  }

  const fields = readLineFields(front);
  if (!fields) return { error: `invalid front matter${yamlError}` };
  const { name, description } = fields;
  if (!name || !description) return { error: 'missing name or description' };
  return { skill: { name, description, body } };
}

/** The first line of a YAML error, without the trailing colon. */
function errorSuffix(message: string): string {
  return `: ${(message.split('\n')[0] ?? '').replace(/:$/, '')}`;
}

/** Trims each line and joins the non-empty ones with single spaces. */
function joinLines(text: string): string {
  return text
    .split(LINE_BREAKS)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
}

function lineEnd(text: string, from: number): number {
  const newline = text.indexOf('\n', from);
  return newline === -1 ? text.length : newline;
}

/**
 * A top-level text value from valid YAML; the last one wins for a duplicate
 * key. An unquoted value is its source text up to the end of the line where
 * YAML ends it, so a ` #` tail on that line stays text, while whole `#`
 * lines are comments. On the key's line it starts right after the colon, as
 * the pre-YAML line reader read it. A `[flow]` value on the key's line is its
 * text as written, and so is an empty block (a bare `>`). A block value
 * (`>`, `|`) loses its trailing line breaks,
 * and quoted values and aliases are YAML's.
 */
function yamlText(
  front: string,
  document: Document,
  key: string,
): string | undefined {
  const map = document.contents;
  if (!isMap(map)) return undefined;
  const pair = map.items.findLast(
    (item) => isScalar(item.key) && item.key.value === key,
  );
  if (!pair) return undefined;
  const value = pair.value;
  const keyRange = isScalar(pair.key) ? pair.key.range : undefined;
  const range = isNode(value) ? value.range : undefined;
  if (!map.flow && keyRange && range && !isAlias(value)) {
    const colon = front.indexOf(':', keyRange[1]);
    const end = lineEnd(front, range[1]);
    if (isScalar(value) && value.type === Scalar.PLAIN) {
      const onKeyLine = !front.slice(colon, range[0]).includes('\n');
      return joinLines(front.slice(onKeyLine ? colon + 1 : range[0], end));
    }
    if (
      isCollection(value) &&
      value.flow &&
      !front.slice(colon, range[1]).includes('\n')
    )
      return front.slice(colon + 1, end).trim();
    if (
      isScalar(value) &&
      (value.type === Scalar.BLOCK_FOLDED ||
        value.type === Scalar.BLOCK_LITERAL) &&
      !String(value.value).trim()
    )
      return front.slice(colon + 1, lineEnd(front, colon)).trim();
  }
  const node = isAlias(value) ? value.resolve(document) : value;
  if (!isScalar(node) || typeof node.value !== 'string') return undefined;
  if (node.type === Scalar.BLOCK_FOLDED || node.type === Scalar.BLOCK_LITERAL)
    return withoutTrailingLineBreaks(node.value);
  return node.value;
}

function withoutTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  return text.slice(0, end);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

interface LineField {
  value: string;
  quoted: boolean;
  /** An unquoted `>`/`|` header: every deeper line is its text. */
  block: boolean;
  deeper: string[];
}

/**
 * The line reader, used only when strict YAML rejects the front matter. It
 * reads `name` and `description` from lines at the front matter's base
 * indent and ignores other keys. Deeper lines under an unquoted value are
 * joined as YAML would join them: all of them after a `>`/`|` header, and
 * after one-line text the ones before the first `#` comment line. A deeper
 * `name:` or `description:` line under one-line text starts that key, as
 * before. Under an empty value or another key, deeper lines are ignored.
 */
function readLineFields(
  front: string,
): { name?: string; description?: string } | null {
  const lines = front.split(/\r?\n/).filter((line) => line.trim());
  let baseIndent = Number.POSITIVE_INFINITY;
  for (const line of lines)
    if (!line.trimStart().startsWith('#'))
      baseIndent = Math.min(baseIndent, indentOf(line));
  const found = new Map<string, LineField>();
  let current: LineField | undefined;
  for (const line of lines) {
    const text = line.trim();
    if (indentOf(line) > baseIndent) {
      if (!current) continue;
      if (current.block || !/^(name|description)\s*:/.test(text)) {
        current.deeper.push(text);
        continue;
      }
    }
    current = undefined;
    const separator = text.indexOf(':');
    if (separator <= 0) continue;
    const key = text.slice(0, separator).trim();
    if (key !== 'name' && key !== 'description') continue;
    const raw = text.slice(separator + 1).trim();
    const value = parseScalar(raw);
    if (value === null) return null;
    const quoted = raw.startsWith('"') || raw.startsWith("'");
    current = {
      value,
      quoted,
      block: !quoted && BLOCK_HEADER.test(raw),
      deeper: [],
    };
    found.set(key, current);
  }
  return {
    name: lineFieldText(found.get('name')),
    description: lineFieldText(found.get('description')),
  };
}

function lineFieldText(field: LineField | undefined): string | undefined {
  if (!field) return undefined;
  if (field.block)
    return field.deeper.length > 0
      ? joinLines(field.deeper.join('\n'))
      : field.value;
  if (field.quoted || !field.value) return field.value;
  const comment = field.deeper.findIndex((line) => line.startsWith('#'));
  const tail = comment === -1 ? field.deeper : field.deeper.slice(0, comment);
  return joinLines([field.value, ...tail].join('\n'));
}

function parseScalar(raw: string): string | null {
  if (raw.startsWith('"')) {
    try {
      const value: unknown = JSON.parse(raw);
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1).replaceAll("''", "'");
  }
  return raw;
}
