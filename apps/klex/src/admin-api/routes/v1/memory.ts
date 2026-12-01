import { createHash } from 'node:crypto';

import { createRoute, type RouteHandler, type z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';

import {
  DEFAULT_TAGS,
  type EntityStore,
  entityRevision,
  knownTags,
  type MemoryEntity,
  serializeEntity,
} from '@/session/chat/extensions/memory/writer/entities';
import type { SkillRegistry } from '@/skills';

import {
  errorResponseSchema,
  memoryEntityDetailSchema,
  memoryEntityIdParamsSchema,
  memoryEntityListQuerySchema,
  memoryEntityListResponseSchema,
  memoryGraphQuerySchema,
  memoryGraphResponseSchema,
  memoryRelationshipTypeListResponseSchema,
  memoryTagListResponseSchema,
} from './schemas';

interface Dependencies {
  entityStore?: EntityStore;
  skillRegistry: Pick<SkillRegistry, 'get'>;
}
const json = <T extends z.ZodType>(schema: T) => ({
  content: { 'application/json': { schema } },
  description: 'Memory inspection response',
});
const errors = { 400: json(errorResponseSchema) };
export const listMemoryEntitiesRoute = createRoute({
  method: 'get',
  path: '/v1/memory/entities',
  tags: ['Memory'],
  request: { query: memoryEntityListQuerySchema },
  responses: { 200: json(memoryEntityListResponseSchema), ...errors },
});
export const getMemoryEntityRoute = createRoute({
  method: 'get',
  path: '/v1/memory/entities/{id}',
  tags: ['Memory'],
  request: { params: memoryEntityIdParamsSchema },
  responses: {
    200: json(memoryEntityDetailSchema),
    404: json(errorResponseSchema),
  },
});
export const listMemoryTagsRoute = createRoute({
  method: 'get',
  path: '/v1/memory/tags',
  tags: ['Memory'],
  responses: { 200: json(memoryTagListResponseSchema) },
});
export const listMemoryRelationshipTypesRoute = createRoute({
  method: 'get',
  path: '/v1/memory/relationship-types',
  tags: ['Memory'],
  responses: { 200: json(memoryRelationshipTypeListResponseSchema) },
});
export const getMemoryGraphRoute = createRoute({
  method: 'get',
  path: '/v1/memory/graph',
  tags: ['Memory'],
  request: { query: memoryGraphQuerySchema },
  responses: { 200: json(memoryGraphResponseSchema), ...errors },
});
function relationshipInverse(deps: Dependencies, name: string): string {
  if (!deps.entityStore) throw new Error('Memory store unavailable');
  return deps.entityStore.relationshipInverse(name);
}
const key = (id: string) => id.normalize('NFC').toLowerCase();
const title = (id: string) => id.replace(/\.md$/i, '');
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const facts = (e: MemoryEntity) => Object.values(e.sections).flat();
const tagged = (tags: string[], tag: string | undefined, subtags: string) =>
  !tag ||
  tags.some(
    (t) => t === tag || (subtags === 'true' && t.startsWith(`${tag}/`)),
  );
const skillTags = (id: string) => ['skills', `skills/${id.split('/')[0]}`];
function summary(e: MemoryEntity) {
  const f = e.frontmatter;
  return {
    id: e.id,
    filename: `${e.id}.md`,
    revision: entityRevision(e),
    tags: f.Tags,
    createdAt: f.CreatedAt,
    lastUpdatedAt: f.LastUpdatedAt,
    lastReadAt: f.LastReadAt,
    sectionNames: Object.keys(e.sections),
    factCount: facts(e).length,
    relationCount: f.RelatedTo.length,
    linkedIdentities: f.LinkedIdentities,
    preview: e.sections.General?.[0]?.text.slice(0, 200) ?? null,
  };
}
// Bind opaque offsets to both the query and snapshot. Changed data requires a
// fresh traversal rather than silently skipping or repeating nodes.
function page<T>(
  items: T[],
  limit: number,
  cursor: string | undefined,
  scope: unknown,
) {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([scope, items]))
    .digest('hex');
  let offset = 0;
  if (cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (
        parsed.fingerprint !== fingerprint ||
        !Number.isSafeInteger(parsed.offset) ||
        parsed.offset < 0 ||
        parsed.offset >= items.length
      )
        throw new Error();
      offset = parsed.offset;
    } catch {
      throw new HTTPException(400, {
        message: 'Invalid or stale memory cursor',
      });
    }
  }
  const end = offset + limit;
  return {
    items: items.slice(offset, end),
    nextCursor:
      end < items.length
        ? Buffer.from(JSON.stringify({ fingerprint, offset: end })).toString(
            'base64url',
          )
        : null,
  };
}
export function listMemoryEntities(
  deps: Dependencies,
): RouteHandler<typeof listMemoryEntitiesRoute> {
  return async (c) => {
    const query = c.req.valid('query');
    const { cursor, limit, ...scope } = query;
    const all = (await deps.entityStore?.snapshot()) ?? [];
    const related = key(title(query.relatedTo ?? ''));
    const incoming = new Set(
      all
        .filter((e) => key(e.id) === related)
        .flatMap((e) =>
          e.frontmatter.RelatedTo.filter((r) => r.target.kind === 'entity').map(
            (r) => key(r.target.id),
          ),
        ),
    );
    const q = key(query.q ?? '');
    const rows = all
      .filter((e) => {
        const f = e.frontmatter;
        const searchable = [
          e.id,
          ...f.Tags,
          ...f.LinkedIdentities.flatMap((i) => [
            i.server,
            ...Object.entries(i.match).flat(),
          ]),
          ...(query.searchFacts === 'true' ? facts(e).map((f) => f.text) : []),
        ];
        return (
          tagged(f.Tags, query.tag, query.includeSubtags) &&
          (!query.server ||
            f.LinkedIdentities.some(
              (i) => key(i.server) === key(query.server ?? ''),
            )) &&
          (!query.relatedTo ||
            incoming.has(key(e.id)) ||
            f.RelatedTo.some(
              (r) =>
                (r.target.kind === 'entity'
                  ? key(r.target.id)
                  : r.target.id) === related,
            )) &&
          searchable.some((s) => key(s).includes(q))
        );
      })
      .map(summary);
    const order =
      query.sortOrder ?? (query.sortBy === 'title' ? 'asc' : 'desc');
    rows.sort((a, b) => {
      const field = query.sortBy === 'title' ? 'id' : query.sortBy;
      const left = field === 'id' ? key(a.id) : a[field];
      const right = field === 'id' ? key(b.id) : b[field];
      if (left === null && right !== null) return 1;
      if (right === null && left !== null) return -1;
      const result =
        left === right
          ? 0
          : left === null
            ? -1
            : right === null
              ? 1
              : left < right
                ? -1
                : 1;
      return (
        result * (order === 'asc' ? 1 : -1) || compare(key(a.id), key(b.id))
      );
    });
    const result = page(rows, limit, cursor, scope);
    return c.json(
      {
        entities: result.items,
        totalCount: rows.length,
        nextCursor: result.nextCursor,
        hasMore: result.nextCursor !== null,
      },
      200,
    );
  };
}
export function getMemoryEntity(
  deps: Dependencies,
): RouteHandler<typeof getMemoryEntityRoute> {
  return async (c) => {
    const all = (await deps.entityStore?.snapshot()) ?? [];
    const entity = all.find(
      (e) => key(e.id) === key(title(c.req.valid('param').id)),
    );
    if (!entity)
      return c.json(
        { error: 'Memory entity not found', code: 'not_found' },
        404,
      );
    const { preview: _preview, ...base } = summary(entity);
    const f = entity.frontmatter;
    const outgoing = f.RelatedTo.map((r) => {
      const target =
        r.target.kind === 'entity'
          ? all.find((e) => key(e.id) === key(r.target.id))
          : undefined;
      return {
        target: {
          kind: r.target.kind,
          id: target?.id ?? r.target.id,
          exists:
            r.target.kind === 'entity'
              ? !!target
              : !!deps.skillRegistry.get(r.target.id),
          tags:
            r.target.kind === 'entity'
              ? (target?.frontmatter.Tags ?? [])
              : skillTags(r.target.id),
        },
        relationship: r.relationship,
        inverseRelationship: relationshipInverse(deps, r.relationship),
      };
    });
    const incoming = all.flatMap((e) =>
      e.frontmatter.RelatedTo.filter(
        (r) =>
          r.target.kind === 'entity' && key(r.target.id) === key(entity.id),
      ).map((r) => ({
        source: { kind: 'entity' as const, id: e.id, tags: e.frontmatter.Tags },
        relationship: r.relationship,
        inverseRelationship: relationshipInverse(deps, r.relationship),
      })),
    );
    return c.json(
      {
        ...base,
        formatVersion: f.FormatVersion,
        trustScore: f.TrustScore,
        authorityScore: f.AuthorityScore,
        loadOn: f.LoadOn,
        relations: { outgoing, incoming },
        sections: entity.sections,
        markdown: serializeEntity(entity),
      },
      200,
    );
  };
}
export function listMemoryRelationshipTypes(
  deps: Dependencies,
): RouteHandler<typeof listMemoryRelationshipTypesRoute> {
  return async (c) =>
    c.json(
      { relationshipTypes: deps.entityStore?.listRelationshipTypes() ?? [] },
      200,
    );
}
export function listMemoryTags(
  deps: Dependencies,
): RouteHandler<typeof listMemoryTagsRoute> {
  return async (c) => {
    const all = (await deps.entityStore?.snapshot()) ?? [];
    return c.json(
      {
        tags: knownTags(all).map(({ tag, count }) => ({
          tag,
          directCount: count,
          totalCount: all.filter((e) => tagged(e.frontmatter.Tags, tag, 'true'))
            .length,
          isDefault: DEFAULT_TAGS.includes(tag),
        })),
        totalEntities: all.length,
      },
      200,
    );
  };
}

type Graph = z.infer<typeof memoryGraphResponseSchema>;
export function getMemoryGraph(
  deps: Dependencies,
): RouteHandler<typeof getMemoryGraphRoute> {
  return async (c) => {
    const query = c.req.valid('query');
    const { cursor, maxNodes, ...scope } = query;
    if (query.centerId && cursor)
      throw new HTTPException(400, {
        message: 'Local graphs do not accept cursors',
      });
    const all = (await deps.entityStore?.snapshot()) ?? [];
    const nodes = new Map<string, Graph['nodes'][number]>();
    const node = (id: string) => {
      const value = nodes.get(id);
      if (!value) throw new Error('Missing graph node');
      return value;
    };
    const nodeKey = (kind: string, id: string) =>
      `${kind}:${kind === 'entity' ? key(id) : id}`;
    const entityMap = new Map(all.map((e) => [key(e.id), e]));
    const add = (kind: 'entity' | 'skill', id: string) => {
      const k = nodeKey(kind, id);
      if (nodes.has(k)) return k;
      const entity = kind === 'entity' ? entityMap.get(key(id)) : undefined;
      const f = entity?.frontmatter;
      nodes.set(k, {
        id: entity?.id ?? id,
        kind,
        label: entity?.id ?? id,
        tags: f?.Tags ?? (kind === 'skill' ? skillTags(id) : []),
        createdAt: f?.CreatedAt ?? null,
        lastUpdatedAt: f?.LastUpdatedAt ?? null,
        lastReadAt: f?.LastReadAt ?? null,
        degree: 0,
        factCount: entity ? facts(entity).length : 0,
        exists: kind === 'entity' ? !!entity : !!deps.skillRegistry.get(id),
        unloadedNeighborCount: 0,
      });
      return k;
    };
    for (const e of all) add('entity', e.id);
    const edges: Graph['edges'] = [];
    const edgeMap = new Map<string, Graph['edges'][number]>();
    for (const e of [...all].sort((a, b) => compare(key(a.id), key(b.id))))
      for (const r of e.frontmatter.RelatedTo) {
        const sourceKey = add('entity', e.id);
        const targetKey = add(r.target.kind, r.target.id);
        const target = node(targetKey);
        const inverse = relationshipInverse(deps, r.relationship);
        const reverse = edgeMap.get(
          JSON.stringify([targetKey, inverse, sourceKey]),
        );
        if (
          query.dedupeInverses === 'true' &&
          r.target.kind === 'entity' &&
          reverse
        ) {
          reverse.reciprocal = true;
          continue;
        }
        const edge = {
          id: `${e.id}:${r.relationship}:${r.target.kind}:${target.id}`,
          source: e.id,
          target: target.id,
          targetKind: r.target.kind,
          relationship: r.relationship,
          inverseRelationship: inverse,
          reciprocal: false,
        };
        edges.push(edge);
        edgeMap.set(
          JSON.stringify([sourceKey, r.relationship, targetKey]),
          edge,
        );
      }
    const neighbors = new Map(
      [...nodes.keys()].map((k) => [k, new Set<string>()]),
    );
    for (const edge of edges) {
      const a = nodeKey('entity', edge.source),
        b = nodeKey(edge.targetKind, edge.target);
      neighbors.get(a)?.add(b);
      neighbors.get(b)?.add(a);
      node(a).degree++;
      if (a !== b) node(b).degree++;
    }
    let selected = new Set<string>();
    if (query.centerId) {
      const center = query.centerId.includes('/')
        ? nodeKey('skill', query.centerId)
        : nodeKey('entity', title(query.centerId));
      if (nodes.has(center)) {
        selected.add(center);
        node(center).distance = 0;
        let frontier = [center];
        for (let distance = 1; distance <= query.depth; distance++) {
          const next: string[] = [];
          for (const k of frontier)
            for (const neighbor of neighbors.get(k) ?? [])
              if (!selected.has(neighbor)) {
                selected.add(neighbor);
                node(neighbor).distance = distance;
                next.push(neighbor);
              }
          frontier = next;
        }
      }
    } else selected = new Set(nodes.keys());
    if (query.includeSkills === 'false')
      for (const k of selected)
        if (node(k).kind === 'skill') selected.delete(k);
    if (query.tag || query.q) {
      const seeds = [...selected].filter((k) => {
        const n = node(k);
        return (
          (!query.tag || n.kind === 'entity') &&
          tagged(n.tags, query.tag, query.includeSubtags) &&
          (!query.q ||
            [n.label, ...n.tags].some((s) =>
              key(s).includes(key(query.q ?? '')),
            ))
        );
      });
      const filtered = new Set(seeds);
      if (query.includeNeighbors === 'true')
        for (const k of seeds)
          for (const neighbor of neighbors.get(k) ?? [])
            if (selected.has(neighbor)) filtered.add(neighbor);
      selected = filtered;
    }
    if (query.includeOrphans === 'false')
      for (const k of selected)
        if (node(k).kind === 'entity' && node(k).degree === 0)
          selected.delete(k);
    const ordered = [...selected].sort(
      (a, b) =>
        (node(a).distance ?? 0) - (node(b).distance ?? 0) || compare(a, b),
    );
    const result = page(ordered, maxNodes, cursor, [
      scope,
      [...nodes.values()],
      edges,
    ]);
    const loaded = new Set(result.items);
    const selectedEdges = edges.filter(
      (e) =>
        selected.has(nodeKey('entity', e.source)) &&
        selected.has(nodeKey(e.targetKind, e.target)),
    );
    return c.json(
      {
        nodes: result.items.map((k) => ({
          ...node(k),
          unloadedNeighborCount: [...(neighbors.get(k) ?? [])].filter(
            (n) => !loaded.has(n),
          ).length,
        })),
        edges: selectedEdges.filter(
          (e) =>
            loaded.has(nodeKey('entity', e.source)) &&
            loaded.has(nodeKey(e.targetKind, e.target)),
        ),
        totalNodes: selected.size,
        totalEdges: selectedEdges.length,
        truncated: loaded.size < selected.size,
        nextCursor: query.centerId ? null : result.nextCursor,
      },
      200,
    );
  };
}
