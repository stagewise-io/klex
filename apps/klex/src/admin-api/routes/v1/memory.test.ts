import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createEntityStore,
  type EntityStore,
  entityFieldsSchema,
  type Relation,
} from '@/session/chat/extensions/memory/writer/entities';

import {
  getMemoryEntity,
  getMemoryEntityRoute,
  getMemoryGraph,
  getMemoryGraphRoute,
  listMemoryEntities,
  listMemoryEntitiesRoute,
  listMemoryRelationshipTypes,
  listMemoryRelationshipTypesRoute,
  listMemoryTags,
  listMemoryTagsRoute,
} from './memory';
import {
  memoryEntityDetailSchema,
  memoryEntityListResponseSchema,
  memoryGraphResponseSchema,
  memoryRelationshipTypeListResponseSchema,
  memoryTagListResponseSchema,
} from './schemas';
import { setupTestApp } from './test-utils';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
function appFor(entityStore?: EntityStore) {
  const deps = { entityStore, skillRegistry: { get: () => null } };
  const app = setupTestApp((app) => {
    app.openapi(listMemoryEntitiesRoute, listMemoryEntities(deps));
    app.openapi(getMemoryEntityRoute, getMemoryEntity(deps));
    app.openapi(listMemoryTagsRoute, listMemoryTags(deps));
    app.openapi(
      listMemoryRelationshipTypesRoute,
      listMemoryRelationshipTypes(deps),
    );
    app.openapi(getMemoryGraphRoute, getMemoryGraph(deps));
  });
  async function parse<T>(
    path: string,
    schema: { parse: (data: unknown) => T },
  ) {
    const response = await app.request(`/v1/memory/${path}`);
    expect(response.status).toBe(200);
    return schema.parse(await response.json());
  }
  return {
    request: (path: string) => app.request(`/v1/memory/${path}`),
    entities: (query = '') =>
      parse(`entities?${query}`, memoryEntityListResponseSchema),
    detail: (id: string) =>
      parse(`entities/${encodeURIComponent(id)}`, memoryEntityDetailSchema),
    tags: () => parse('tags', memoryTagListResponseSchema),
    relationshipTypes: () =>
      parse('relationship-types', memoryRelationshipTypeListResponseSchema),
    graph: (query = '') => parse(`graph?${query}`, memoryGraphResponseSchema),
  };
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'memory-api-'));
  directories.push(root);
  const directory = join(root, 'entities');
  const store = createEntityStore(directory);
  await store.start();
  for (const [title, tags] of [
    ['Ada', ['people', 'people/coworkers']],
    ['Babbage', ['people/contacts']],
    ['Orphan', ['custom/deep/leaf']],
  ] as const) {
    await store.create(entityFieldsSchema.parse({ title, tags }), {
      General: [{ text: 'Engineer', sources: [], history: [] }],
    });
  }
  const relation = (
    id: string,
    relationship: Relation['relationship'],
    kind: 'entity' | 'skill' = 'entity',
  ): Relation => ({ target: { kind, id }, relationship });
  await store.mutateRelations('Ada', () => [
    relation('Babbage', 'collaboratesWith'),
  ]);
  await store.mutateRelations('Babbage', () => [
    relation('ada', 'collaboratesWith'),
    relation('learning/deploy', 'uses', 'skill'),
    relation('Missing', 'references'),
  ]);
  return { store, directory, app: appFor(store) };
}

describe('memory inspection', () => {
  it('returns empty responses without a store', async () => {
    const app = appFor();
    expect((await app.entities()).entities).toEqual([]);
    expect((await app.graph()).nodes).toEqual([]);
    expect((await app.tags()).totalEntities).toBe(0);
    expect((await app.relationshipTypes()).relationshipTypes).toEqual([]);
    expect((await app.request('entities/unknown')).status).toBe(404);
  });

  it('lists summaries and paginates with query-bound cursors', async () => {
    const { app } = await fixture();
    const first = await app.entities('sortBy=title&limit=1');
    expect(first).toMatchObject({ totalCount: 3, hasMore: true });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.entities[0]).toMatchObject({ id: 'Ada', preview: 'Engineer' });
    const rest = await app.entities(
      `sortBy=title&limit=2&cursor=${first.nextCursor}`,
    );
    expect(rest.entities.map((e) => e.id)).toEqual(['Babbage', 'Orphan']);
    expect(rest).toMatchObject({ hasMore: false, nextCursor: null });
    expect(
      (await app.request(`entities?cursor=${first.nextCursor}`)).status,
    ).toBe(400);
  });

  it.each([
    ['q=ADA', ['Ada']],
    ['q=Engineer', []],
    ['q=Engineer&searchFacts=true', ['Ada', 'Babbage', 'Orphan']],
    ['tag=people', ['Ada', 'Babbage']],
    ['tag=people&includeSubtags=false', ['Ada']],
    ['relatedTo=ADA', ['Babbage']],
  ])('filters entities with %s', async (query, ids) => {
    const { app } = await fixture();
    expect(
      (await app.entities(`sortBy=title&${query}`)).entities.map((e) => e.id),
    ).toEqual(ids);
  });

  it('returns markdown and relations without recording reads', async () => {
    const { app, store, directory } = await fixture();
    const recordRead = vi.spyOn(store, 'recordRead');
    const detail = await app.detail('ADA.md');
    expect(detail.markdown).toBe(
      await readFile(join(directory, 'Ada.md'), 'utf8'),
    );
    expect(detail.relations.incoming[0]?.source.id).toBe('Babbage');
    const other = await app.detail('Babbage');
    expect(
      other.relations.outgoing.map((r) => [r.target.id, r.target.exists]),
    ).toEqual([
      ['Ada', true],
      ['learning/deploy', false],
      ['Missing', false],
    ]);
    await app.entities();
    await app.tags();
    await app.graph();
    expect(recordRead).not.toHaveBeenCalled();
    expect((await app.request('entities/unknown')).status).toBe(404);
  });

  it('discovers and resolves custom inverse pairs without recording reads', async () => {
    const { app, store, directory } = await fixture();
    const recordRead = vi.spyOn(store, 'recordRead');
    const before = await store.snapshot();
    expect((await app.relationshipTypes()).relationshipTypes).toContainEqual(
      expect.objectContaining({
        name: 'taughtAbout',
        inverse: 'learnedAboutFrom',
        builtin: true,
      }),
    );
    await store.registerRelationshipType({
      name: 'mentors',
      inverse: 'mentoredBy',
      description: 'Subject mentors target.',
      inverseDescription: 'Subject is mentored by target.',
    });
    expect(
      await readFile(join(directory, '..', 'relationships.json'), 'utf8'),
    ).toContain('mentors');
    const isolated = await fixture();
    expect(
      isolated.store
        .listRelationshipTypes()
        .some(({ name }) => name === 'mentors'),
    ).toBe(false);
    await store.mutateRelations('Ada', (relations) => [
      ...relations,
      { target: { kind: 'entity', id: 'Babbage' }, relationship: 'mentors' },
      {
        target: { kind: 'skill', id: 'learning/deploy' },
        relationship: 'mentors',
      },
    ]);
    await store.mutateRelations('Babbage', (relations) => [
      ...relations,
      { target: { kind: 'entity', id: 'Ada' }, relationship: 'mentoredBy' },
    ]);
    const types = (await app.relationshipTypes()).relationshipTypes;
    expect(types).toEqual(
      expect.arrayContaining([
        {
          name: 'mentors',
          inverse: 'mentoredBy',
          description: 'Subject mentors target.',
          builtin: false,
        },
        {
          name: 'mentoredBy',
          inverse: 'mentors',
          description: 'Subject is mentored by target.',
          builtin: false,
        },
      ]),
    );
    const detail = await app.detail('Ada');
    expect(detail.formatVersion).toBe(9);
    expect(
      detail.relations.outgoing.filter((r) => r.relationship === 'mentors'),
    ).toHaveLength(2);
    expect(
      detail.relations.outgoing
        .filter((r) => r.relationship === 'mentors')
        .every((r) => r.inverseRelationship === 'mentoredBy'),
    ).toBe(true);
    expect(detail.relations.incoming).toContainEqual(
      expect.objectContaining({
        relationship: 'mentoredBy',
        inverseRelationship: 'mentors',
      }),
    );
    const graph = await app.graph();
    expect(
      graph.edges.filter(
        (e) => e.relationship === 'mentors' || e.relationship === 'mentoredBy',
      ),
    ).toHaveLength(2);
    expect(
      graph.edges
        .filter(
          (e) =>
            e.relationship === 'mentors' || e.relationship === 'mentoredBy',
        )
        .filter((e) => e.reciprocal),
    ).toHaveLength(1);
    expect((await app.graph('dedupeInverses=false')).totalEdges).toBe(
      graph.totalEdges + 2,
    );
    expect(recordRead).not.toHaveBeenCalled();
    expect(
      (await store.snapshot()).map((e) => e.frontmatter.LastReadAt),
    ).toEqual(before.map((e) => e.frontmatter.LastReadAt));
  });

  it('lists symmetric custom types once and deduplicates their entity edges', async () => {
    const { app, store } = await fixture();
    await store.registerRelationshipType({
      name: 'peersWith',
      inverse: 'peersWith',
      description: 'Peers.',
      inverseDescription: 'Peers.',
    });
    await store.mutateRelations('Ada', (relations) => [
      ...relations,
      { target: { kind: 'entity', id: 'Babbage' }, relationship: 'peersWith' },
    ]);
    await store.mutateRelations('Babbage', (relations) => [
      ...relations,
      { target: { kind: 'entity', id: 'Ada' }, relationship: 'peersWith' },
    ]);
    expect(
      (await app.relationshipTypes()).relationshipTypes.filter(
        (t) => t.name === 'peersWith',
      ),
    ).toHaveLength(1);
    expect(
      (await app.graph()).edges.filter((e) => e.relationship === 'peersWith'),
    ).toEqual([
      expect.objectContaining({
        inverseRelationship: 'peersWith',
        reciprocal: true,
      }),
    ]);
  });

  it('counts distinct descendants and includes implied ancestor tags', async () => {
    const { app } = await fixture();
    const result = await app.tags();
    expect(result.totalEntities).toBe(3);
    expect(result.tags.find((t) => t.tag === 'people')).toEqual({
      tag: 'people',
      directCount: 1,
      totalCount: 2,
      isDefault: true,
    });
    expect(
      result.tags
        .filter((t) => t.tag.startsWith('custom'))
        .map((t) => [t.tag, t.directCount, t.totalCount]),
    ).toEqual([
      ['custom', 0, 1],
      ['custom/deep', 0, 1],
      ['custom/deep/leaf', 1, 1],
    ]);
  });

  it('deduplicates global topology and paginates nodes with induced edges', async () => {
    const { app } = await fixture();
    const graph = await app.graph();
    expect(graph).toMatchObject({ totalNodes: 5, totalEdges: 3 });
    expect(graph.edges.filter((e) => e.reciprocal)).toHaveLength(1);
    expect(graph.nodes.find((n) => n.id === 'Missing')?.exists).toBe(false);
    expect((await app.graph('dedupeInverses=false')).totalEdges).toBe(4);
    const first = await app.graph('maxNodes=2');
    expect(first.truncated).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(first.edges).toHaveLength(1);
    const second = await app.graph(`maxNodes=2&cursor=${first.nextCursor}`);
    expect(second.nodes.map((n) => n.id)).toEqual(['Missing', 'Orphan']);
    expect(second.edges).toHaveLength(0);
    const third = await app.graph(`maxNodes=2&cursor=${second.nextCursor}`);
    expect(third.nodes.map((n) => n.id)).toEqual(['learning/deploy']);
    expect(third.nextCursor).toBeNull();
  });

  it('traverses local neighborhoods by undirected BFS', async () => {
    const { app } = await fixture();
    const local = await app.graph('centerId=ADA.md');
    expect(local.nodes.map((n) => [n.id, n.distance])).toEqual([
      ['Ada', 0],
      ['Babbage', 1],
    ]);
    expect(local.nodes[1]?.unloadedNeighborCount).toBe(2);
    const deeper = await app.graph('centerId=learning%2Fdeploy&depth=2');
    expect(deeper.totalNodes).toBe(4);
  });

  it.each([
    'entities?limit=0',
    'entities?searchFacts=yes',
    'entities?sortBy=nope',
    'entities?cursor=garbage',
    'graph?depth=4',
    'graph?includeSkills=yes',
    'graph?centerId=A&cursor=x',
    'graph?cursor=invalid',
  ])('rejects invalid query %s', async (path) => {
    expect((await appFor().request(path)).status).toBe(400);
  });
});
