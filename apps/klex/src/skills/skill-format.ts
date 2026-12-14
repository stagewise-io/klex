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

/** A bare YAML block symbol such as `>`, `|-` or `>2`: never a real description. */
const BLOCK_SYMBOL = /^[>|][1-9+-]*$/;

/** Null when valid, otherwise the reason. */
export function validateSkill(skill: SkillDocument): string | null {
  if (!isValidSkillName(skill.name)) return `invalid name "${skill.name}"`;
  const description = skill.description.trim();
  if (!description) return 'empty description';
  if (BLOCK_SYMBOL.test(description))
    return `unsupported description "${description}"`;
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
 * Reads a `SKILL.md`. The front matter is YAML. Only the top-level `name`
 * and `description` are used, and a multi-line description becomes one line.
 * A one-line unquoted value keeps any ` #\u2026` text after it, so `Fix #123` is
 * not cut at YAML's comment marker. Files that strict YAML rejects (such as
 * `description: Use when: x`) are read line by line, as before, and an
 * indented block or wrapped description is joined. A description that is
 * only a block symbol like `>` is refused.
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
      const description = joinLines(
        scalarText(front, document, 'description') ?? '',
      );
      if (name && description) {
        if (BLOCK_SYMBOL.test(description))
          return { error: `unsupported description "${description}"` };
        return { skill: { name, description, body } };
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
 * A top-level text value. In a block mapping, a one-line unquoted value also
 * keeps the ` #…` text after it on its own line, as the line reader did. A
 * block value (`>`, `|`) loses only its trailing line breaks. Other values
 * are YAML's.
 */
function scalarText(
  front: string,
  document: Document,
  key: string,
): string | undefined {
  const map = document.contents;
  if (!isMap(map)) return undefined;
  const node = map.items.find(
    (item) => isScalar(item.key) && item.key.value === key,
  )?.value;
  if (!isScalar(node) || typeof node.value !== 'string') return undefined;
  if (node.type === Scalar.BLOCK_FOLDED || node.type === Scalar.BLOCK_LITERAL)
    return withoutTrailingLineBreaks(node.value);
  if (map.flow || node.type !== Scalar.PLAIN || !node.range) return node.value;
  const [start, end] = node.range;
  const newline = front.indexOf('\n', start);
  const lineEnd = newline === -1 ? front.length : newline;
  if (end > lineEnd) return node.value;
  return front.slice(start, lineEnd).trim() || node.value;
}

function withoutTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  return text.slice(0, end);
}

/**
 * The line-by-line reader, kept for files that strict YAML rejects. Only
 * top-level lines are keys. Indented lines under an unquoted `description:`
 * (a `>`/`|` block or wrapped text) are joined into it.
 */
function readLineFields(front: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  const continued: string[] = [];
  let inDescription = false;
  for (const line of front.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) {
      if (inDescription) continued.push(line);
      continue;
    }
    inDescription = false;
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const raw = line.slice(separator + 1).trim();
    const value = parseScalar(raw);
    if (value === null) return null;
    fields.set(key, value);
    if (key === 'description') {
      continued.length = 0;
      inDescription = !raw.startsWith('"') && !raw.startsWith("'");
    }
  }
  const description = fields.get('description');
  if (description !== undefined && continued.length > 0) {
    const head = BLOCK_HEADER.test(description) ? '' : description;
    fields.set('description', joinLines([head, ...continued].join('\n')));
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
