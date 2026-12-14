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
 * An unquoted value keeps its source text, so `Fix #123` is not cut at YAML's
 * ` #` comment marker and one-line values read as they did before YAML.
 * Files that strict YAML rejects (such as `description: Use when: x`) are
 * read line by line, and an indented block or wrapped description is joined.
 * A description that is only a block symbol like `>` is refused.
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
      if (!name || !description)
        return { error: 'missing name or description' };
      if (BLOCK_SYMBOL.test(description))
        return { error: `unsupported description "${description}"` };
      return { skill: { name, description, body } };
    }
  } catch (error) {
    yamlError = errorSuffix(
      error instanceof Error ? error.message : String(error),
    );
  }

  const lines = readLineFields(front);
  if (!lines) return { error: `invalid front matter${yamlError}` };
  const name = lines.fields.get('name');
  const description = lines.fields.get('description');
  if (!name || !description) return { error: 'missing name or description' };
  if (lines.bareBlockHeader || BLOCK_SYMBOL.test(description))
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
 * A top-level text value. A block value (`>`, `|`) loses only its trailing
 * line breaks. An unquoted value in a block mapping is its source text: from
 * the key's colon (or the value's first line) to the end of the line where
 * YAML ends it, plus, for the description, any deeper-indented `#` lines after it. This keeps
 * one-line values exactly as the pre-YAML line reader read them (a ` #` tail,
 * tag or anchor included), so existing skills keep loading unchanged, and a
 * wrapped `#123` is not cut. Quoted, aliased and flow-mapping values are
 * YAML's.
 */
function scalarText(
  front: string,
  document: Document,
  key: string,
): string | undefined {
  const map = document.contents;
  if (!isMap(map)) return undefined;
  const pair = map.items.find(
    (item) => isScalar(item.key) && item.key.value === key,
  );
  if (!pair) return undefined;
  const node = isAlias(pair.value) ? pair.value.resolve(document) : pair.value;
  const keyRange = isScalar(pair.key) ? pair.key.range : undefined;
  const range = isNode(node) ? node.range : undefined;
  const asWritten = !map.flow && node === pair.value;
  if (isCollection(node)) {
    // `description: [draft]` is a YAML list, but the line reader read it as
    // text. Keep that for a flow list or map written on the key's line.
    if (!asWritten || !node.flow || !keyRange || !range) return undefined;
    const colon = front.indexOf(':', keyRange[1]);
    if (front.slice(colon, range[1]).includes('\n')) return undefined;
    return front.slice(colon + 1, lineEnd(front, range[1])).trim();
  }
  if (!isScalar(node) || typeof node.value !== 'string') return undefined;
  if (node.type === Scalar.BLOCK_FOLDED || node.type === Scalar.BLOCK_LITERAL)
    return withoutTrailingLineBreaks(node.value);
  if (!asWritten || node.type !== Scalar.PLAIN || !keyRange || !range)
    return node.value;
  const [keyStart, keyEnd] = keyRange;
  const keyIndent = keyStart - (front.lastIndexOf('\n', keyStart - 1) + 1);
  const colon = front.indexOf(':', keyEnd);
  const [start, end] = range;
  const sameLine = !front.slice(colon, start).includes('\n');
  const raw = front.slice(
    sameLine ? colon + 1 : start,
    key === 'description'
      ? endOfIndentedComments(front, lineEnd(front, end), keyIndent)
      : lineEnd(front, end),
  );
  return joinLines(raw) || node.value;
}

function lineEnd(text: string, from: number): number {
  const newline = text.indexOf('\n', from);
  return newline === -1 ? text.length : newline;
}

/**
 * Extends `end` over the following blank lines and lines indented deeper than
 * the key that start with `#`. After a plain value YAML parses such lines as
 * comments, but under a description they are text such as `#123 or a bug`.
 */
function endOfIndentedComments(
  text: string,
  end: number,
  keyIndent: number,
): number {
  let stop = end;
  while (stop < text.length) {
    const next = lineEnd(text, stop + 1);
    const line = text.slice(stop + 1, next);
    const trimmed = line.trim();
    if (trimmed && !(indentOf(line) > keyIndent && trimmed.startsWith('#')))
      break;
    stop = next;
  }
  return stop;
}

function withoutTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  return text.slice(0, end);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The line-by-line reader, kept for files that strict YAML rejects. Lines at
 * the front matter's base indent are keys. Deeper lines under an unquoted
 * `description:` (a `>`/`|` block or wrapped text, `#` lines included, as in
 * the YAML path) are joined into it. `bareBlockHeader` marks an unquoted `>`/`|` header with
 * nothing under it.
 */
function readLineFields(
  front: string,
): { fields: Map<string, string>; bareBlockHeader: boolean } | null {
  const lines = front.split(/\r?\n/).filter((line) => line.trim());
  const keyLines = lines.filter((line) => !line.trimStart().startsWith('#'));
  const baseIndent = keyLines.length ? Math.min(...keyLines.map(indentOf)) : 0;
  const fields = new Map<string, string>();
  let descriptionRaw: string | undefined;
  let continued: string[] = [];
  let inDescription = false;
  for (const line of lines) {
    if (indentOf(line) > baseIndent) {
      if (inDescription) continued.push(line.trim());
      continue;
    }
    inDescription = false;
    const text = line.trim();
    const separator = text.indexOf(':');
    if (separator <= 0) continue;
    const key = text.slice(0, separator).trim();
    const raw = text.slice(separator + 1).trim();
    const value = parseScalar(raw);
    if (value === null) return null;
    fields.set(key, value);
    if (key === 'description') {
      descriptionRaw = raw;
      continued = [];
      inDescription = !raw.startsWith('"') && !raw.startsWith("'");
    }
  }
  const description = fields.get('description');
  if (description === undefined || descriptionRaw === undefined)
    return { fields, bareBlockHeader: false };
  const quoted =
    descriptionRaw.startsWith('"') || descriptionRaw.startsWith("'");
  const header = !quoted && BLOCK_HEADER.test(descriptionRaw);
  if (continued.length > 0)
    fields.set(
      'description',
      joinLines([header ? '' : description, ...continued].join('\n')),
    );
  return { fields, bareBlockHeader: header && continued.length === 0 };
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
