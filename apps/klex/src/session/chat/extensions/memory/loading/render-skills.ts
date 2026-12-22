import { isDataPartOf } from '@/session/chat/extensions/extension-api';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import {
  field,
  renderDataBlock,
  renderDataRecord,
  tableField,
} from '@/session/chat/utils/history-view';

import { formatSkill, skillBody, skillSource } from './format';
import { diff } from './render';
import type { LoadingSkill, RefusedSkills } from './skills';
import { type MemorySnapshot, parseSnapshot } from './types';

/** Omitted skill names per namespace in the catalogue; the rest are counted. */
const MAX_OMITTED_NAMES = 20;
const OMITTED_PAGE_SIZE = 20;
/** Shorter than in the catalogue; loading a skill shows its full description. */
const MAX_OMITTED_TEXT = 300;

interface Listed {
  name: string;
  description: string;
  origin?: string;
  external?: boolean;
  /** `name` is a namespace and `description` names its omitted skills. */
  omitted?: boolean;
}

/** One catalogue entry per namespace with omitted skills. */
export function omittedNames(skills: readonly LoadingSkill[]): Listed[] {
  const groups = new Map<string, LoadingSkill[]>();
  for (const skill of skills) {
    if (!skill.omitted) continue;
    const group = groups.get(skill.namespace);
    if (group) group.push(skill);
    else groups.set(skill.namespace, [skill]);
  }
  return [...groups].map(([name, group]) => {
    const rest = group.length - MAX_OMITTED_NAMES;
    const names = group.slice(0, MAX_OMITTED_NAMES).map((skill) => skill.name);
    return {
      name,
      description: `${names.join(', ')}${rest > 0 ? ` (+${rest} more)` : ''}`,
      ...(group[0]!.origin === undefined ? {} : { origin: group[0]!.origin }),
      ...(group[0]!.external ? { external: true } : {}),
      omitted: true,
    };
  });
}

/** One page of a namespace's omitted skills, then its refused ones. */
export function formatOmittedSkills(
  omitted: readonly LoadingSkill[],
  refused: RefusedSkills | undefined,
  page: number,
): Record<string, unknown> | string {
  const refusals = refused?.skills ?? [];
  const pages = Math.ceil(
    (omitted.length + refusals.length) / OMITTED_PAGE_SIZE,
  );
  if (page > pages) return { error: 'Unknown page', pages };
  const start = (page - 1) * OMITTED_PAGE_SIZE;
  const end = start + OMITTED_PAGE_SIZE;
  const listed = omitted.slice(start, end);
  const rejected = refusals.slice(
    Math.max(0, start - omitted.length),
    Math.max(0, end - omitted.length),
  );
  return renderDataBlock({
    type: 'omitted-skills',
    fields: [
      field('origin', refused?.origin ?? omitted[0]?.origin ?? '', 'trusted'),
      field('page', `${page}/${pages}`, 'trusted'),
      ...(listed.length
        ? [
            tableField(
              'skills',
              ['name', 'description'],
              listed.map((skill) => [skill.id, clip(skill.description)]),
              omitted[0]?.external ? 'external' : 'trusted',
            ),
          ]
        : []),
      // Refused text never passed validation, so even a trusted server's is external.
      ...(rejected.length
        ? [
            tableField(
              'refused',
              ['name', 'reason'],
              rejected.map((skill) => [clip(skill.name), clip(skill.reason)]),
              'external',
            ),
          ]
        : []),
    ],
  });
}
function clip(value: string): string {
  return value.length > MAX_OMITTED_TEXT
    ? `${value.slice(0, MAX_OMITTED_TEXT - 1)}…`
    : value;
}

/** `namespace: names` lines, apart by provenance like the tables. */
function omittedFields(entries: readonly Listed[]) {
  return ([false, true] as const).flatMap((external) => {
    const lines = entries
      .filter((entry) => Boolean(entry.external) === external)
      .map((entry) => `${entry.name}: ${entry.description}`);
    return lines.length
      ? [
          field(
            external ? 'omittedExternal' : 'omitted',
            lines.join('\n'),
            external ? 'external' : 'trusted',
          ),
        ]
      : [];
  });
}
function table(key: string, skills: Listed[]) {
  return tableField(
    key,
    ['name', 'description'],
    skills.map((skill) => [skill.name, skill.description]),
    'trusted',
  );
}
/** External skills list apart so their descriptions keep external provenance. */
function externalTable(key: string, skills: Listed[]) {
  return tableField(
    key,
    ['name', 'origin', 'description'],
    skills.map((skill) => [skill.name, skill.origin ?? '', skill.description]),
    'external',
  );
}
function tables(key: string, listed: Listed[]) {
  const skills = listed.filter((skill) => !skill.omitted);
  const external = skills.filter((skill) => skill.external);
  return [
    table(
      key,
      skills.filter((skill) => !skill.external),
    ),
    ...(external.length ? [externalTable(`${key}External`, external)] : []),
  ];
}
/** Historical immutable snapshots render once; checkpoint carry becomes the new base. */
export function materializeSkills(
  history: ExtendedUIMessage[],
): ExtendedUIMessage[] {
  let catalogue: Listed[] | undefined;
  const header = history[0];
  const checkpoint = header?.parts.some((part) =>
    isDataPartOf('context-summary', part),
  );
  const carried = checkpoint
    ? header?.parts.find((part) => isDataPartOf('activeSkills', part))
    : undefined;
  const window = (
    carried as unknown as { data?: { window?: string } } | undefined
  )?.data?.window;
  const seen = new Map<string, string>();
  const snapshots = new Map<string, MemorySnapshot>();
  const prefix: string[] = [];
  const output: ExtendedUIMessage[] = [];
  for (const message of history) {
    const blocks: string[] = [];
    const parts: ExtendedUIMessage['parts'] = [];
    for (const part of message.parts) {
      if (isDataPartOf('availableSkills', part)) {
        const skills = (part as unknown as { data: Listed[] }).data;
        if (
          !Array.isArray(skills) ||
          !skills.every(
            (skill) =>
              skill &&
              typeof skill.name === 'string' &&
              typeof skill.description === 'string',
          )
        )
          continue;
        if (catalogue === undefined) {
          const omitted = skills.filter((skill) => skill.omitted);
          const listed = skills.filter((skill) => !skill.omitted);
          const external = listed.filter((skill) => skill.external);
          prefix.push(
            renderDataBlock({
              type: 'available-skills',
              fields: [
                ...(external.length
                  ? [externalTable('external', external)]
                  : []),
                ...omittedFields(omitted),
              ],
              body: tableField(
                'skills',
                ['name', 'description'],
                listed
                  .filter((skill) => !skill.external)
                  .map((skill) => [skill.name, skill.description]),
                'trusted',
              ),
            }),
          );
        } else if (JSON.stringify(catalogue) !== JSON.stringify(skills)) {
          const listing = (skill: Listed) =>
            JSON.stringify([skill.description, skill.origin, skill.external]);
          const previous = new Map(
            catalogue.map((skill) => [skill.name, listing(skill)]),
          );
          const added = skills.filter((skill) => !previous.has(skill.name));
          const changed = skills.filter(
            (skill) =>
              previous.has(skill.name) &&
              previous.get(skill.name) !== listing(skill),
          );
          const removed = catalogue.filter(
            (previous) => !skills.some((skill) => skill.name === previous.name),
          );
          if (added.length || changed.length || removed.length)
            blocks.push(
              renderDataBlock({
                type: 'available-skills-change',
                fields: [
                  ...tables('added', added),
                  ...tables('changed', changed),
                  field(
                    'removed',
                    removed
                      .filter((skill) => !skill.omitted)
                      .map((skill) => skill.name),
                    'trusted',
                  ),
                  ...omittedFields([
                    ...[...added, ...changed].filter((skill) => skill.omitted),
                    ...removed
                      .filter((skill) => skill.omitted)
                      .map((skill) => ({ ...skill, description: '(none)' })),
                  ]),
                ],
              }),
            );
        }
        catalogue = skills;
        continue;
      }
      if (isDataPartOf('activeSkills', part)) continue;
      if (!isDataPartOf('loadedMemories', part)) {
        parts.push(part);
        continue;
      }
      const remaining: Record<string, string> = {};
      const data = (part as unknown as { data: unknown }).data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      for (const [filename, value] of Object.entries(data)) {
        if (typeof value !== 'string') continue;
        const snapshot = parseSnapshot(value);
        if (
          !snapshot ||
          !['skill', 'skill-reference'].includes(snapshot.kind)
        ) {
          remaining[filename] = value;
          continue;
        }
        if (window && snapshot.window !== window) continue;
        if (seen.get(filename) === value) continue;
        seen.set(filename, value);
        const tag = snapshot.kind;
        const previous = snapshots.get(filename);
        snapshots.set(filename, snapshot);
        const current = skillBody(snapshot);
        const full = (replacement = false) =>
          formatSkill(snapshot, {
            reference:
              snapshot.kind === 'skill-reference'
                ? (snapshot.section ?? '')
                : undefined,
            replacement,
          });
        let text = full();
        if (snapshot.removed) {
          text = renderDataRecord(
            `${tag}-update`,
            {
              skill: snapshot.title,
              reference: snapshot.section,
              deleted: true,
            },
            { defaultSource: 'trusted' },
          );
        } else if (previous && !previous.removed) {
          const before = skillBody(previous);
          const metadata =
            previous.description !== snapshot.description
              ? `\nDescription changed: ${snapshot.description ?? '(removed)'}`
              : '';
          if (before === current && !metadata) continue;
          // Bound diff work, and use a full replacement when the patch is larger.
          const bounded =
            before.length + current.length <= 100_000 &&
            before.split('\n').length + current.split('\n').length <= 10_000;
          const patch =
            bounded && before !== current ? diff(before, current) : '';
          text =
            bounded &&
            (before === current ||
              patch.length + metadata.length < current.length)
              ? renderDataBlock({
                  type: `${tag}-update`,
                  fields: [
                    field('skill', snapshot.title ?? '', 'trusted'),
                    ...(snapshot.section
                      ? [field('reference', snapshot.section, 'trusted')]
                      : []),
                    ...(patch
                      ? [field('patch', patch, skillSource(snapshot))]
                      : []),
                    ...(metadata
                      ? [
                          field(
                            'metadata',
                            metadata.trim(),
                            skillSource(snapshot),
                          ),
                        ]
                      : []),
                  ],
                })
              : full(true);
        }
        if (
          message === history[0] &&
          message.parts.some((item) => isDataPartOf('context-summary', item))
        )
          prefix.push(text);
        else blocks.push(text);
      }
      parts.push({ type: 'data-loadedMemories', data: remaining } as never);
    }
    if (parts.length) output.push({ ...message, parts });
    if (blocks.length)
      output.push({
        id: `${message.id}:skills`,
        role: 'user',
        parts: [{ type: 'text', text: blocks.join('\n\n') }],
      });
  }
  if (prefix.length)
    output.unshift({
      id: 'skill-context',
      role: 'user',
      parts: [{ type: 'text', text: prefix.join('\n\n') }],
    });
  return output;
}
