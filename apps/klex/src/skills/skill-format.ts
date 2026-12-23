import {
  type Document,
  isMap,
  isNode,
  isScalar,
  type Pair,
  parseDocument,
  Scalar,
  type YAMLMap,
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

const LINE_BREAKS = /[\n\r\u0085\u2028\u2029]+/u;

/**
 * A readable skill, or the reason the file is not one. `joined` is true when
 * the description was written over several lines.
 */
export type SkillReadResult =
  | { skill: SkillDocument; joined: boolean; error?: undefined }
  | { skill?: undefined; joined?: undefined; error: string };

/** Parses a `SKILL.md`; null when it is not a readable skill. */
export function parseSkill(content: string): SkillDocument | null {
  return readSkill(content).skill ?? null;
}

/**
 * Reads a `SKILL.md`. The front matter is parsed as YAML (failsafe schema, so
 * every value stays text) and a multi-line description becomes one line.
 * When YAML rejects the front matter or gives no text `name` and
 * `description`, the pre-YAML line reader is used unchanged. One-line values
 * are read as that reader read them, so such files load as before.
 */
export function readSkill(content: string): SkillReadResult {
  const match = FRONTMATTER.exec(content.replace(/^\uFEFF/, ''));
  if (!match) return { error: 'missing front matter' };
  const front = match[1] ?? '';
  const body = (match[2] ?? '').trim();

  const yaml = readYamlFields(front);
  if ('name' in yaml) {
    const description = joinLines(yaml.description);
    if (description)
      return {
        skill: { name: yaml.name, description, body },
        joined: yaml.joined,
      };
  }

  const fields = readLineFields(front);
  if (!fields)
    return {
      error: `invalid front matter${'error' in yaml ? yaml.error : ''}`,
    };
  const name = fields.get('name');
  const description = fields.get('description');
  if (!name || !description) return { error: 'missing name or description' };
  return { skill: { name, description, body }, joined: false };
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
 * Top-level text `name` and `description`, or why YAML can't give them.
 * `joined` is true when the description is written over several lines.
 */
function readYamlFields(
  front: string,
): { name: string; description: string; joined: boolean } | { error?: string } {
  let document: Document;
  try {
    // The unique-key check is quadratic; duplicate keys resolve last-wins.
    document = parseDocument(front, { schema: 'failsafe', uniqueKeys: false });
  } catch (error) {
    return {
      error: errorSuffix(
        error instanceof Error ? error.message : String(error),
      ),
    };
  }
  const [firstError] = document.errors;
  if (firstError) return { error: errorSuffix(firstError.message) };
  const map = document.contents;
  if (!isMap(map)) return {};
  const name = yamlText(front, map, 'name');
  const description = yamlText(front, map, 'description');
  if (!name || description === undefined) return {};
  const node = lastPair(map, 'description')?.value;
  const range = isNode(node) ? node.range : undefined;
  const joined = !!range && front.slice(range[0], range[1]).includes('\n');
  return { name, description, joined };
}

/** The first line of a YAML error, without the trailing colon. */
function errorSuffix(message: string): string {
  return `: ${(message.split('\n')[0] ?? '').replace(/:$/, '')}`;
}

/** The last top-level pair for `key`, so a duplicate key resolves last-wins. */
function lastPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.findLast(
    (item) => isScalar(item.key) && item.key.value === key,
  );
}

/**
 * A top-level text value. An unquoted value is its source text up to the end
 * of the line where YAML ends it, so ` #` inside the text is kept as the line
 * reader kept it. On the key's line it starts right after the colon, tags and
 * anchors included. A block value (`>`, `|`) loses its trailing line breaks.
 * A quoted value is YAML's. Anything else, an alias included, is no text.
 */
function yamlText(
  front: string,
  map: YAMLMap,
  key: string,
): string | undefined {
  const pair = lastPair(map, key);
  const value = pair?.value;
  if (!pair || !isScalar(value) || typeof value.value !== 'string')
    return undefined;
  const keyEnd = isScalar(pair.key) ? pair.key.range?.[1] : undefined;
  if (
    value.type === Scalar.PLAIN &&
    !map.flow &&
    keyEnd !== undefined &&
    value.range
  ) {
    const colon = front.indexOf(':', keyEnd);
    const onKeyLine = !front.slice(colon, value.range[0]).includes('\n');
    const end = front.indexOf('\n', value.range[1]);
    return joinLines(
      front.slice(
        onKeyLine ? colon + 1 : value.range[0],
        end === -1 ? undefined : end,
      ),
    );
  }
  if (value.type === Scalar.BLOCK_FOLDED || value.type === Scalar.BLOCK_LITERAL)
    return withoutTrailingLineBreaks(value.value);
  return value.value;
}

function withoutTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  return text.slice(0, end);
}

/** The pre-YAML line reader: every `key: value` line, the last one winning. */
function readLineFields(front: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  for (const line of front.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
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
