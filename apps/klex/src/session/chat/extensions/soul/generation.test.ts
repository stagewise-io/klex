import { mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateText } from 'ai';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';

import {
  createSoulRoute,
  getSoul,
  getSoulRoute,
  patchSoul,
  patchSoulRoute,
  createSoul as post,
  putSoul,
  putSoulRoute,
} from '@/admin-api/routes/v1/soul';
import { setupTestApp } from '@/admin-api/routes/v1/test-utils';

import { createEntityStore } from '../memory/writer/entities';
import { createSoul, type SoulDependencies } from './soul';

vi.mock('ai', async (original) => ({
  ...(await original<typeof import('ai')>()),
  generateText: vi.fn(),
}));

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(generateText).mockReset();
  vi.mocked(rename).mockReset();
});
const result = (text: string) =>
  ({ text, finishReason: 'stop' }) as Awaited<ReturnType<typeof generateText>>;
const generate = vi.mocked(generateText);
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'cloud-self-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const models = [
    { providerId: 'test', modelId: 'first' },
    { providerId: 'test', modelId: 'second' },
  ];
  const resolveModel = vi.fn((_entry: { modelId: string }) => ({
    providerType: 'openai',
  }));
  const path = join(root, 'memory/entities');
  const entities = createEntityStore(path);
  await entities.start();
  const soul = createSoul({
    entities,
    soulDirectory: join(root, 'soul'),
    logging: { child: () => ({ warn: vi.fn() }) },
    config: {
      getModelSelection: () => models,
    },
    modelResolver: {
      getLanguageModel: () => ({}),
      resolveModel,
    },
  } as unknown as SoulDependencies);

  return { soul, entities, path, models, resolveModel };
}
async function cloud() {
  const { soul, entities, path } = await setup();
  const app = setupTestApp((app) => {
    app.openapi(createSoulRoute, post({ soul }));
    app.openapi(patchSoulRoute, patchSoul({ soul }));
    app.openapi(putSoulRoute, putSoul({ soul }));
    app.openapi(getSoulRoute, getSoul({ soul }));
  });
  const request = (
    method: string,
    body: object = { instructions: 'Help with launches' },
  ) =>
    app.request('/v1/soul', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return {
    soul,
    entities,
    path,
    request,
    read: async () => (await app.request('/v1/soul')).json(),
  };
}
const fact = (text: string) => ({ text, history: [], sources: [] });
const profile = '## Character\n\n- Direct\n\n## Job\n\n- Own launches';

it('round trips the Cloud profile without exposing private Self facts', async () => {
  const { request, read, entities, path } = await cloud();
  generate
    .mockResolvedValueOnce(result(profile))
    .mockResolvedValueOnce(result('## Character\n- Calm'));
  const created = await request('POST');
  expect(created.status).toBe(201);
  expect(await created.json()).toBe(profile);
  await entities.update(
    'self',
    {},
    { Reflections: [fact('Private observation')] },
  );
  expect((await request('PATCH')).status).toBe(200);
  expect(generate.mock.calls[1]![0].prompt).toContain('Own launches');
  expect(generate.mock.calls[1]![0].prompt).not.toContain(
    'Private observation',
  );
  expect(await read()).toBe(profile.replace('Direct', 'Calm'));
  const restored = createEntityStore(path);
  await restored.start();
  expect(restored.get('self')?.sections.Reflections).toEqual([
    fact('Private observation'),
  ]);
});
it('does not replace Job during optimization or a competing edit', async () => {
  const { request, soul, entities } = await cloud();
  await soul.put(profile);
  generate.mockResolvedValueOnce(
    result(profile.replace('Own launches', 'Invented')),
  );
  expect(await soul.update('')).toBe(profile);
  generate.mockImplementationOnce(async () => {
    await entities.update(
      'self',
      {},
      { Job: [fact('New assignment')] },
      [],
      undefined,
      'admin',
    );
    return result(profile);
  });
  expect((await request('PATCH')).status).toBe(409);
  expect(soul.get()).toContain('New assignment');
});
it('retains the profile and failure status through unrelated edits until a successful save', async () => {
  const { request, soul, entities } = await cloud();
  await soul.put(profile);
  generate.mockResolvedValue(result('## Character\n\n## Job'));
  expect((await request('POST')).status).toBe(502);
  await entities.update(
    'self',
    {},
    { Reflections: [fact('Unrelated activity')] },
  );
  expect(soul.get()).toBe(profile);
  expect((await soul.getStatus()).failure?.category).toBe('invalid_output');
  generate.mockResolvedValueOnce(result(profile));
  await request('PATCH');
  expect((await soul.getStatus()).failure).toBeNull();
});
it('PUT returns sanitized input and GET reports the full profile without generation', async () => {
  const { request, read, soul } = await cloud();
  await soul.put(profile);
  const response = await request('PUT', { soul: ' <so<soul>ul>Kind</soul> ' });
  expect(await response.json()).toBe('Kind');
  expect(await read()).toBe(profile.replace('Direct', 'Kind'));
  expect(generate).not.toHaveBeenCalled();
});
it.each([
  ['empty', '<soul></soul>', 400],
  ['fenced', '\x60\x60\x60fenced', 400],
  ['at limit', '<soul>' + 'x'.repeat(10000) + '</soul>', 200],
  ['oversized', 'x'.repeat(10001), 400],
] as const)(
  'PUT validates %s content after stripping tags',
  async (_, soul, status) => {
    const { request } = await cloud();
    const response = await request('PUT', { soul });
    expect(response.status).toBe(status);
    if (status === 200) expect(await response.json()).toBe('x'.repeat(10_000));
  },
);

it('retries resolution and provider failures in model order and commits only the successful attempt', async () => {
  const { soul, resolveModel } = await setup();
  resolveModel.mockImplementationOnce(() => {
    throw new Error('Unavailable');
  });
  generate
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(result('## Character\n- Calm'));
  expect(await soul.create('Calm')).toContain('Calm');
  expect(resolveModel.mock.calls.map((args) => args[0].modelId)).toEqual([
    'first',
    'second',
    'first',
  ]);
  expect(soul.get()).not.toContain('## Job');
});
it('keeps failure status until a successful save, including direct PUT', async () => {
  const { soul, models } = await setup();
  models.length = 0;
  await expect(soul.create('Test')).rejects.toMatchObject({
    code: 'no_chat_models',
  });
  expect(generate).not.toHaveBeenCalled();
  expect((await soul.getStatus()).failure?.reason).toBe('no_chat_models');
  await soul.put('## Character\n- Calm\n## Job\n- Own releases');
  expect((await soul.getStatus()).failure).toBeNull();
});
it('allows reads but rejects competing writes and discards late cancelled output', async () => {
  const { soul } = await setup();
  await soul.put('First');
  const before = soul.get();
  const controller = new AbortController();
  const pending = Promise.withResolvers<ReturnType<typeof result>>();
  generate.mockReturnValueOnce(pending.promise);
  const request = soul.update('Change', controller.signal);
  expect(soul.get()).toBe(before);
  await expect(soul.create('Other')).rejects.toMatchObject({
    code: 'operation_in_progress',
  });
  await expect(soul.put('Other')).rejects.toMatchObject({
    code: 'operation_in_progress',
  });
  controller.abort();
  await expect(request).rejects.toMatchObject({ code: 'request_cancelled' });
  pending.resolve(result('## Character\n- Late'));
  expect(generate).toHaveBeenCalledOnce();
  expect(soul.get()).toBe(before);
  expect((await soul.getStatus()).failure).toBeNull();
});
it.each(['create', 'update'] as const)(
  'checks cancellation inside the queued %s before persisting',
  async (mode) => {
    const { soul, entities, path } = await setup();
    if (mode === 'update') await soul.put('Original');
    const before = soul.get();
    const controller = new AbortController();
    // Abort synchronously after scheduling, before the queued callback can run.
    if (mode === 'create') {
      const create = entities.create.bind(entities);
      vi.spyOn(entities, 'create').mockImplementationOnce((...args) => {
        const write = create(...args);
        controller.abort();
        return write;
      });
    } else {
      const update = entities.update.bind(entities);
      vi.spyOn(entities, 'update').mockImplementationOnce((...args) => {
        const write = update(...args);
        controller.abort();
        return write;
      });
    }
    generate.mockResolvedValueOnce(result('## Character\n- Late'));
    await expect(soul[mode]('Change', controller.signal)).rejects.toMatchObject(
      { code: 'request_cancelled' },
    );
    expect(soul.get()).toBe(before);
    const restored = createEntityStore(path);
    await restored.start();
    expect(restored.get('self')).toEqual(entities.get('self'));
  },
);
it('preserves Self and removes temporary files if atomic replacement fails', async () => {
  const { soul, path } = await setup();
  await soul.put('Original');
  const file = join(path, 'self.md');
  const bytes = await readFile(file);
  const before = soul.get();
  generate.mockResolvedValueOnce(result('## Character\n- Changed'));
  vi.mocked(rename).mockRejectedValueOnce(new Error('Rename failed'));
  await expect(soul.update('Change')).rejects.toThrow('Rename failed');
  expect(soul.get()).toBe(before);
  expect(await readFile(file)).toEqual(bytes);
  expect((await readdir(path)).filter((name) => name.endsWith('.tmp'))).toEqual(
    [],
  );
});
it('bounds unresponsive generation to three attempts of 60 seconds', async () => {
  const { soul } = await setup();
  vi.useFakeTimers();
  const pending = Promise.withResolvers<ReturnType<typeof result>>();
  generate.mockReturnValue(pending.promise);
  const failed = expect(soul.create('Create')).rejects.toMatchObject({
    code: 'generation_failed',
  });
  await vi.advanceTimersByTimeAsync(180000);
  await failed;
  expect(generate).toHaveBeenCalledTimes(3);
  expect(generate.mock.calls.every(([args]) => args.abortSignal?.aborted)).toBe(
    true,
  );
  pending.resolve(result('## Character\n- Late'));
  expect(soul.get()).toBeNull();
});
