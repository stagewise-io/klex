import { type Document, isMap, isScalar, parseDocument, Scalar } from 'yaml';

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

/** A YAML block symbol such as `>`, `|-` or `>2`, maybe followed by a comment. */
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
 * Reads a `SKILL.md`. The front matter is YAML. Only the top-level `name`
 * and `description` are used, and a multi-line description becomes one line.
 * One-line unquoted values are kept exactly as written, so text such as
 * `Fix #123` is not cut at YAML's ` #` comment marker. Files that only the
 * old line reader accepts (such as `description: Use when: x`) still load
 * through it. A description that is only a block symbol like `>` is refused.
 */
export function readSkill(content: string): SkillReadResult {
  const match = FRONTMATTER.exec(content.replace(/^\uFEFF/, ''));
  if (!match) return { error: 'missing front matter' };
  const front = match[1] ?? '';
  const body = (match[2] ?? '').trim();

  let yamlError = '';
  try {
    const document = parseDocument(front, { schema: 'failsafe' });
    const [firstError] = document.errors;
    if (firstError) {
      yamlError = errorSuffix(firstError.message);
    } else {
      const name = scalarText(front, document, 'name');
      const description = scalarText(front, document, 'description');
      if (name && description?.trim()) {
        return toSkill(name, joinLines(description), body, '');
      }
    }
  } catch (error) {
    yamlError = errorSuffix(
      error instanceof Error ? error.message : String(error),
    );
  }

  const fields = readLineFields(front);
  if (!fields) return { error: `invalid front matter${yamlError}` };
  const name = fields.get('name');
  const description = fields.get('description');
  if (!name || !description) return { error: 'missing name or description' };
  return toSkill(name, description, body, yamlError);
}

function toSkill(
  name: string,
  description: string,
  body: string,
  yamlError: string,
): SkillReadResult {
  if (BLOCK_HEADER.test(description))
    return { error: `unsupported description "${description}"${yamlError}` };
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

/**
 * A top-level text value. A one-line unquoted value is the text after the
 * key's colon exactly as written, as the line reader read it, taken from the
 * line YAML parsed the key on. A block value (`>`, `|`) loses only its
 * trailing line breaks. Quoted and wrapped values are YAML's.
 */
function scalarText(
  front: string,
  document: Document,
  key: string,
): string | undefined {
  if (!isMap(document.contents)) return undefined;
  const pair = document.contents.items.find(
    (item) => isScalar(item.key) && item.key.value === key,
  );
  const node = pair?.value;
  if (!isScalar(node) || typeof node.value !== 'string') return undefined;
  if (node.type === Scalar.BLOCK_FOLDED || node.type === Scalar.BLOCK_LITERAL)
    return withoutTrailingLineBreaks(node.value);
  const keyEnd = isScalar(pair?.key) ? pair.key.range?.[1] : undefined;
  if (node.type !== Scalar.PLAIN || keyEnd === undefined || !node.range)
    return node.value;
  const lineEnd = front.indexOf('\n', keyEnd);
  const keyLineEnd = lineEnd === -1 ? front.length : lineEnd;
  if (node.range[0] < keyEnd || node.range[1] > keyLineEnd) return node.value;
  const afterKey = front.slice(keyEnd, keyLineEnd);
  const raw = afterKey.slice(afterKey.indexOf(':') + 1).trim();
  return raw || node.value;
}

function withoutTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  return text.slice(0, end);
}

/** The old line-by-line reader, kept for files that strict YAML rejects. */
function readLineFields(front: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  for (const line of front.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator <= 0 || /^\s/.test(line)) continue;
    const key = line.slice(0, separator).trim();
    const raw = line.slice(separator + 1).trim();
    const value = parseScalar(raw);
    if (value === null) return null;
    fields.set(key, value);
  }
  return fields;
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
