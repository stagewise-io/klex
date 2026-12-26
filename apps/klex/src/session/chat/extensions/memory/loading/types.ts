import { z } from 'zod';

import {
  entityLoadMatcherSchema,
  isSelfEntityId,
  type loadMatcherSchema,
  type MemoryEntity,
} from '@/session/chat/extensions/memory/writer/entities';

export type LoadMatcher = z.infer<typeof loadMatcherSchema>;
export const ENTITY_PREFIX = 'extensions/io.stagewise/memory/entities/';
export const PARTICIPANT_SECTIONS = new Set([
  'Communication',
  'Communication style',
  'Preferences',
]);
export const snapshotSchema = z.object({
  version: z.literal(1),
  kind: z.enum(['entity', 'skill', 'skill-reference', 'detail']),
  references: z.array(z.string()).optional(),
  window: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  entityType: z.string().optional(),
  tags: z.array(z.string()).optional(),
  linkedIdentities: z
    .array(
      z.object({ server: z.string(), match: z.record(z.string(), z.string()) }),
    )
    .optional(),
  loadOn: z.array(entityLoadMatcherSchema).optional(),
  relationships: z.record(z.string(), z.array(z.string())).optional(),
  section: z.string().optional(),
  sections: z.array(z.string()).default([]),
  body: z.string(),
  removed: z.boolean().optional(),
  /** MCP server a skill came from. */
  origin: z.string().optional(),
  /** The skill's content is external data. */
  external: z.boolean().optional(),
});
export type MemorySnapshot = z.infer<typeof snapshotSchema>;
export type SnapshotMap = Record<string, string>;
export interface RankedMemory {
  filename: string;
  tier: number;
  recency: number;
}
export interface LoadingStatus {
  version: 1;
  budget: number;
  ranked: RankedMemory[];
  removed: string[];
  unavailable: string[];
}
/** Closed sections of a loaded entity whose facts changed since the last committed preparation. */
export const memoryUpdatesSchema = z.array(
  z.object({ entity: z.string(), updatedSections: z.array(z.string()) }),
);
export type MemoryUpdate = z.infer<typeof memoryUpdatesSchema>[number];
export interface EntityReader {
  snapshot(): Promise<MemoryEntity[]>;
}
export const detailResultSchema = z.object({
  memorySection: z.literal(1),
  filename: z.string(),
  sectionName: z.string(),
  snapshot: z.string(),
});
export type DetailResult = z.infer<typeof detailResultSchema>;
export const lexical = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;
export const detailKey = (filename: string, section: string): string =>
  JSON.stringify([filename, section]);
const PARSED_LIMIT = 4096;
const PARSED_BYTES_LIMIT = 32 * 1024 * 1024;
const parsed = new Map<string, Readonly<MemorySnapshot> | null>();
let parsedBytes = 0;
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}
/**
 * Every history annotation repeats the snapshots it carries, so rendering
 * parses the same strings on every step. Results are shared and frozen.
 */
export function parseSnapshot(value: string): Readonly<MemorySnapshot> | null {
  const cached = parsed.get(value);
  if (cached !== undefined) {
    parsed.delete(value);
    parsed.set(value, cached);
    return cached;
  }
  let snapshot: Readonly<MemorySnapshot> | null;
  try {
    snapshot = deepFreeze(snapshotSchema.parse(JSON.parse(value)));
  } catch {
    snapshot = null;
  }
  // Two bytes per UTF-16 unit bounds the retained key size.
  if (value.length * 2 <= PARSED_BYTES_LIMIT) {
    parsed.set(value, snapshot);
    parsedBytes += value.length * 2;
    while (parsed.size > PARSED_LIMIT || parsedBytes > PARSED_BYTES_LIMIT) {
      const oldest: string = parsed.keys().next().value!;
      parsed.delete(oldest);
      parsedBytes -= oldest.length * 2;
    }
  }
  return snapshot;
}
// Self (including Character and Job) is mandatory regardless of the note's triggers.
export function effectiveLoadOn(
  entity: MemoryEntity,
): MemoryEntity['frontmatter']['LoadOn'] {
  return isSelfEntityId(entity.id)
    ? [{ type: 'always' }]
    : entity.frontmatter.LoadOn;
}
export function alwaysLoaded(entity: MemoryEntity): boolean {
  return effectiveLoadOn(entity).some((rule) => rule.type === 'always');
}
export function entitySnapshot(entity: MemoryEntity): string {
  return JSON.stringify({
    version: 1,
    kind: 'entity',
    title: entity.id,
    tags: entity.frontmatter.Tags,
    linkedIdentities: entity.frontmatter.LinkedIdentities,
    loadOn: effectiveLoadOn(entity),
    relationships: Object.fromEntries(
      Object.entries(
        Object.groupBy(
          entity.frontmatter.RelatedTo,
          ({ relationship }) => relationship,
        ),
      ).map(([relationship, relations]) => [
        relationship,
        [
          ...new Set(
            (relations ?? []).map(({ target }) =>
              target.kind === 'skill'
                ? `${target.id}/SKILL.md`
                : `${target.id}.md`,
            ),
          ),
        ],
      ]),
    ),
    sections: Object.keys(entity.sections).filter((name) => name !== 'General'),
    body: (entity.sections.General ?? [])
      .map((fact) => `- ${fact.text}`)
      .join('\n'),
  });
}
export function sectionSnapshot(entity: MemoryEntity, section: string): string {
  return JSON.stringify({
    version: 1,
    kind: 'detail',
    title: entity.id,
    section,
    ...(alwaysLoaded(entity) ? { loadOn: [{ type: 'always' }] } : {}),
    sections: [],
    body: (entity.sections[section] ?? [])
      .map((fact) => `- ${fact.text}`)
      .join('\n'),
    ...(!Object.hasOwn(entity.sections, section) ? { removed: true } : {}),
  });
}
