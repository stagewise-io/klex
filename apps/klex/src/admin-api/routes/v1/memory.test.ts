import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createEntityStore,
  type EntityStore,
  entityFieldsSchema,
  entityRevision,
  RELATION_INVERSES,
  serializeEntity,
} from '@/session/chat/extensions/memory/writer/entities';

import {
  getMemoryEntity,
  getMemoryEntityRoute,
  getMemoryGraph,
  getMemoryGraphRoute,
  listMemoryEntities,
  listMemoryEntitiesRoute,
  listMemoryTags,
  listMemoryTagsRoute,
} from './memory';
import {
  memoryEntityDetailSchema,
  memoryEntityListResponseSchema,
  memoryGraphResponseSchema,
  memoryTagListResponseSchema,
} from './schemas';
import { setupTestApp } from './test-utils';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
const fact = (text: string) => ({
  text,
  sources: [{ id: 'source', label: 'Source' }],
  history: [],
});
function appFor(entityStore?: EntityStore) {
  const deps = { entityStore, skillRegistry: { get: () => null } };
  return setupTestApp((app) => {
    app.openapi(listMemoryEntitiesRoute, listMemoryEntities(deps));
    app.openapi(getMemoryEntityRoute, getMemoryEntity(deps));
    app.openapi(listMemoryTagsRoute, listMemoryTags(deps));
    app.openapi(getMemoryGraphRoute, getMemoryGraph(deps));
  });
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'memory-api-'));
  directories.push(directory);
  const store = createEntityStore(directory);
  const first = store.start();
  expect(store.start()).toBe(first);
  await first;
  await store.create(
    entityFieldsSchema.parse({
      title: 'Ada Lovelace',
      tags: ['people', 'people/coworkers'],
      linkedIdentities: [{ server: 'Slack', match: { user: 'U123' } }],
      loadOn: [{ type: 'contentPattern', pattern: 'Ada' }],
    }),
    {
      General: [{ ...fact('Engineer'), history: [fact('Intern')] }],
      Work: [fact('Analytical engine')],
    },
  );
  await store.create(
    entityFieldsSchema.parse({
      title: 'Babbage',
      tags: ['people/contacts'],
      relatedTo: [
        {
          target: { kind: 'entity', id: 'ada lovelace' },
          relationship: 'collaboratesWith',
        },
        {
          target: { kind: 'skill', id: 'learning/deploy' },
          relationship: 'uses',
        },
        {
          target: { kind: 'entity', id: 'Missing' },
          relationship: 'references',
        },
      ],
    }),
    { General: [fact('B'.repeat(210))] },
  );
  await store.create(
    entityFieldsSchema.parse({ title: 'Orphan', tags: ['custom/deep/leaf'] }),
    { General: [fact('Isolated')] },
  );
  await store.mutateRelations('Ada Lovelace', () => [
    {
      target: { kind: 'entity', id: 'Babbage' },
      relationship: 'collaboratesWith',
    },
  ]);
  return { store, directory, app: appFor(store) };
}
describe('memory inspection', () => {
  it('returns empty responses when no store is configured', async () => {
    const app = appFor();
    expect(await (await app.request('/v1/memory/entities')).json()).toEqual({
      entities: [],
      totalCount: 0,
      nextCursor: null,
      hasMore: false,
    });
    expect((await app.request('/v1/memory/entities/nope')).status).toBe(404);
    expect(
      memoryGraphResponseSchema.parse(
        await (await app.request('/v1/memory/graph')).json(),
      ).nodes,
    ).toEqual([]);
    expect(
      memoryTagListResponseSchema.parse(
        await (await app.request('/v1/memory/tags')).json(),
      ).totalEntities,
    ).toBe(0);
  });
  it('lists summaries and keeps a shared store live across repeated starts', async () => {
    const { app, store } = await fixture();
    await store.start();
    const result = memoryEntityListResponseSchema.parse(
      await (await app.request('/v1/memory/entities?sortBy=title')).json(),
    );
    expect(result.entities.map((e) => e.id)).toEqual([
      'Ada Lovelace',
      'Babbage',
      'Orphan',
    ]);
    const ada = store.get('Ada Lovelace');
    if (!ada) throw new Error('Missing fixture entity');
    expect(result.entities[0]).toMatchObject({
      filename: 'Ada Lovelace.md',
      revision: entityRevision(ada),
      factCount: 2,
      sectionNames: ['General', 'Work'],
      relationCount: 1,
      preview: 'Engineer',
    });
    expect(result.entities[1]?.preview).toHaveLength(200);
    expect(result.entities[2]?.preview).toBe('Isolated');
    await store.create(
      entityFieldsSchema.parse({ title: 'New note', tags: ['documents'] }),
      { General: [fact('New')] },
    );
    expect(
      (await (await app.request('/v1/memory/entities')).json()).totalCount,
    ).toBe(4);
  });
  it.each([
    ['q=ADA', ['Ada Lovelace']],
    ['q=u123', ['Ada Lovelace']],
    ['q=USER', ['Ada Lovelace']],
    ['q=slack', ['Ada Lovelace']],
    ['q=analytical', []],
    ['q=analytical&searchFacts=true', ['Ada Lovelace']],
    ['q=Intern&searchFacts=true', []],
    ['tag=people', ['Ada Lovelace', 'Babbage']],
    ['tag=people&includeSubtags=false', ['Ada Lovelace']],
    ['server=SLACK', ['Ada Lovelace']],
    ['relatedTo=ADA%20LOVELACE', ['Babbage']],
    ['relatedTo=learning%2Fdeploy', ['Babbage']],
  ])('filters entities with %s', async (query, ids) => {
    const { app } = await fixture();
    const result = await (
      await app.request(`/v1/memory/entities?sortBy=title&${query}`)
    ).json();
    expect(result.entities.map((e: { id: string }) => e.id)).toEqual(ids);
  });
  it('paginates deterministically and rejects malformed, mismatched and stale cursors', async () => {
    const { app, store } = await fixture();
    const first = await (
      await app.request('/v1/memory/entities?sortBy=title&limit=1')
    ).json();
    const second = await (
      await app.request(
        `/v1/memory/entities?sortBy=title&limit=1&cursor=${first.nextCursor}`,
      )
    ).json();
    expect(second.entities[0].id).toBe('Babbage');
    expect(second.totalCount).toBe(3);
    expect(
      (await app.request(`/v1/memory/entities?cursor=${first.nextCursor}`))
        .status,
    ).toBe(400);
    expect(
      (await app.request('/v1/memory/entities?cursor=garbage')).status,
    ).toBe(400);
    await store.recordRead('Ada Lovelace');
    expect(
      (
        await app.request(
          `/v1/memory/entities?sortBy=title&cursor=${first.nextCursor}`,
        )
      ).status,
    ).toBe(400);
    for (const order of ['asc', 'desc']) {
      const result = await (
        await app.request(
          `/v1/memory/entities?sortBy=lastReadAt&sortOrder=${order}`,
        )
      ).json();
      expect(result.entities.map((e: { id: string }) => e.id)).toEqual([
        'Ada Lovelace',
        'Babbage',
        'Orphan',
      ]);
    }
  });
  it('sorts timestamps and counts with deterministic ties', async () => {
    const { app, store } = await fixture();
    const all = await store.snapshot();
    for (const e of all) {
      e.frontmatter.CreatedAt =
        e.id === 'Orphan'
          ? '2026-02-01T00:00:00.000Z'
          : '2026-01-01T00:00:00.000Z';
      e.frontmatter.LastUpdatedAt = e.frontmatter.CreatedAt;
    }
    vi.spyOn(store, 'snapshot').mockResolvedValue(all);
    for (const sortBy of ['createdAt', 'lastUpdatedAt']) {
      const result = await (
        await app.request(`/v1/memory/entities?sortBy=${sortBy}`)
      ).json();
      expect(result.entities.map((e: { id: string }) => e.id)).toEqual([
        'Orphan',
        'Ada Lovelace',
        'Babbage',
      ]);
    }
    for (const [sortBy, expected] of [
      ['factCount', ['Ada Lovelace', 'Babbage', 'Orphan']],
      ['relationCount', ['Babbage', 'Ada Lovelace', 'Orphan']],
    ] as const) {
      const result = await (
        await app.request(`/v1/memory/entities?sortBy=${sortBy}`)
      ).json();
      expect(result.entities.map((e: { id: string }) => e.id)).toEqual(
        expected,
      );
    }
  });
  it('returns exact markdown, history and resolved relations without recording reads', async () => {
    const { app, store, directory } = await fixture();
    const before = await store.snapshot();
    const recordRead = vi.spyOn(store, 'recordRead');
    const response = await app.request('/v1/memory/entities/ADA%20LOVELACE.md');
    expect(response.status).toBe(200);
    const detail = memoryEntityDetailSchema.parse(await response.json());
    const ada = store.get('Ada Lovelace');
    if (!ada) throw new Error('Missing fixture entity');
    expect(detail.markdown).toBe(serializeEntity(ada));
    expect(detail.markdown).toBe(
      await readFile(join(directory, 'Ada Lovelace.md'), 'utf8'),
    );
    expect(detail.sections.General?.[0]?.history[0]?.text).toBe('Intern');
    expect(detail.relations.incoming[0]?.source.id).toBe('Babbage');
    const other = memoryEntityDetailSchema.parse(
      await (await app.request('/v1/memory/entities/Babbage')).json(),
    );
    expect(
      other.relations.outgoing.map((r) => [r.target.id, r.target.exists]),
    ).toEqual([
      ['Ada Lovelace', true],
      ['learning/deploy', false],
      ['Missing', false],
    ]);
    await app.request('/v1/memory/entities');
    await app.request('/v1/memory/tags');
    await app.request('/v1/memory/graph');
    expect(await store.snapshot()).toEqual(before);
    expect(recordRead).not.toHaveBeenCalled();
    expect(
      await (await app.request('/v1/memory/entities/unknown')).json(),
    ).toEqual({ error: 'Memory entity not found', code: 'not_found' });
  });
  it('counts distinct descendants and includes default and implied ancestor tags', async () => {
    const { app } = await fixture();
    const result = memoryTagListResponseSchema.parse(
      await (await app.request('/v1/memory/tags')).json(),
    );
    expect(result.tags.find((t) => t.tag === 'people')).toEqual({
      tag: 'people',
      directCount: 1,
      totalCount: 2,
      isDefault: true,
    });
    expect(
      result.tags
        .filter((t) => t.tag.startsWith('custom'))
        .map((t) => [t.tag, t.directCount, t.totalCount, t.isDefault]),
    ).toEqual([
      ['custom', 0, 1, false],
      ['custom/deep', 0, 1, false],
      ['custom/deep/leaf', 1, 1, false],
    ]);
    expect(result.tags.find((t) => t.tag === 'organizations')?.totalCount).toBe(
      0,
    );
  });
  it('builds topology, deduplicates inverse pairs and exposes dangling targets', async () => {
    const { app } = await fixture();
    const graph = memoryGraphResponseSchema.parse(
      await (await app.request('/v1/memory/graph')).json(),
    );
    expect(graph.totalNodes).toBe(5);
    expect(graph.totalEdges).toBe(3);
    expect(graph.edges.filter((e) => e.reciprocal)).toHaveLength(1);
    expect(graph.nodes.find((n) => n.id === 'Babbage')?.degree).toBe(3);
    expect(graph.nodes.find((n) => n.id === 'Missing')?.exists).toBe(false);
    expect(graph.nodes.find((n) => n.id === 'learning/deploy')).toMatchObject({
      kind: 'skill',
      tags: ['skills', 'skills/learning'],
      exists: false,
    });
    for (const edge of graph.edges)
      expect(edge.inverseRelationship).toBe(
        RELATION_INVERSES[edge.relationship],
      );
    const raw = await (
      await app.request('/v1/memory/graph?dedupeInverses=false')
    ).json();
    expect(raw.totalEdges).toBe(4);
    const compact = await (
      await app.request(
        '/v1/memory/graph?includeSkills=false&includeOrphans=false',
      )
    ).json();
    expect(compact.nodes.map((n: { id: string }) => n.id)).toEqual([
      'Ada Lovelace',
      'Babbage',
      'Missing',
    ]);
  });
  it('traverses entity and skill neighborhoods by undirected BFS', async () => {
    const { app } = await fixture();
    const local = await (
      await app.request('/v1/memory/graph?centerId=ADA%20LOVELACE.md')
    ).json();
    expect(
      local.nodes.map((n: { id: string; distance: number }) => [
        n.id,
        n.distance,
      ]),
    ).toEqual([
      ['Ada Lovelace', 0],
      ['Babbage', 1],
    ]);
    expect(local.nodes[1].unloadedNeighborCount).toBe(2);
    const deeper = await (
      await app.request('/v1/memory/graph?centerId=learning%2Fdeploy&depth=2')
    ).json();
    expect(deeper.totalNodes).toBe(4);
    expect(deeper.nodes[0]).toMatchObject({
      id: 'learning/deploy',
      distance: 0,
    });
    const missing = await (
      await app.request('/v1/memory/graph?centerId=unknown')
    ).json();
    expect(missing.nodes).toEqual([]);
    const capped = await (
      await app.request('/v1/memory/graph?centerId=Babbage&maxNodes=1')
    ).json();
    expect(capped.truncated).toBe(true);
    expect(capped.nextCursor).toBeNull();
  });
  it('filters seeds, optionally expands neighbors, and pages nodes with induced edges', async () => {
    const { app } = await fixture();
    const strict = await (
      await app.request(
        '/v1/memory/graph?tag=people/coworkers&includeNeighbors=false',
      )
    ).json();
    expect(strict.nodes.map((n: { id: string }) => n.id)).toEqual([
      'Ada Lovelace',
    ]);
    const expanded = await (await app.request('/v1/memory/graph?q=ada')).json();
    expect(expanded.nodes.map((n: { id: string }) => n.id)).toEqual([
      'Ada Lovelace',
      'Babbage',
    ]);
    const first = await (
      await app.request('/v1/memory/graph?maxNodes=2')
    ).json();
    expect(first.truncated).toBe(true);
    expect(first.edges).toHaveLength(1);
    const second = await (
      await app.request(
        `/v1/memory/graph?maxNodes=2&cursor=${first.nextCursor}`,
      )
    ).json();
    expect(second.nodes.map((n: { id: string }) => n.id)).toEqual([
      'Missing',
      'Orphan',
    ]);
    expect(second.edges).toHaveLength(0);
    const third = await (
      await app.request(
        `/v1/memory/graph?maxNodes=2&cursor=${second.nextCursor}`,
      )
    ).json();
    expect(third.nextCursor).toBeNull();
    expect((await app.request('/v1/memory/graph?cursor=invalid')).status).toBe(
      400,
    );
  });
  it.each([
    'entities?limit=0',
    'entities?limit=201',
    'entities?limit=1.5',
    'entities?searchFacts=yes',
    'entities?sortBy=nope',
    'graph?depth=4',
    'graph?maxNodes=1001',
    'graph?includeSkills=yes',
    'graph?centerId=A&cursor=x',
  ])('rejects invalid query %s', async (path) => {
    expect((await appFor().request(`/v1/memory/${path}`)).status).toBe(400);
  });
});
