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
it('commits Cloud writes to Self, isolates private history and rejects competing profile changes', async () => {
  const { soul, entities, path } = await setup();
  const app = setupTestApp((app) => {
    app.openapi(createSoulRoute, post({ soul }));
    app.openapi(patchSoulRoute, patchSoul({ soul }));
    app.openapi(putSoulRoute, putSoul({ soul }));
    app.openapi(getSoulRoute, getSoul({ soul }));
  });
  const request = (method: string) =>
    app.request('/v1/soul', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instructions: 'Help with launches' }),
    });
  generate.mockResolvedValueOnce(result('## Character\n\n- Curious'));
  expect((await request('POST')).status).toBe(201);
  expect(entities.get('self')?.sections.Job).toBeUndefined();
  generate.mockClear();
  const content = '## Character\n\nDirect\n\n## Job\n\nOwn launches';
  generate.mockResolvedValueOnce(result(content));
  const created = await request('POST');
  expect(created.status).toBe(201);
  const saved = await created.json();
  expect(saved).toBe('## Character\n\n- Direct\n\n## Job\n\n- Own launches');
  expect(saved).toBe(soul.get());
  const fact = (text: string) => ({ text, history: [], sources: [] });
  await entities.update(
    'self',
    {},
    { Reflections: [fact('Private observation')] },
  );
  generate.mockResolvedValueOnce(
    result(content.replace('Direct', 'Considerate')),
  );
  expect((await request('PATCH')).status).toBe(200);
  const args = generate.mock.calls[1]![0];
  expect(args.prompt).toContain('Own launches');
  expect(args.prompt).not.toContain('Private observation');
  expect(args.tools).toBeUndefined();
  const restored = createEntityStore(path);
  await restored.start();
  expect(restored.get('self')?.sections.Character?.[0]?.text).toBe(
    'Considerate',
  );
  expect(await (await app.request('/v1/soul')).json()).not.toContain(
    'Private observation',
  );
  generate.mockResolvedValueOnce(result('## Character\n\n- Calm'));
  expect((await request('PATCH')).status).toBe(200);
  expect(soul.get()).toContain('Own launches');
  generate.mockResolvedValueOnce(
    result('## Character\n- Calm\n## Job\n- Invented assignment'),
  );
  await soul.update('');
  expect(soul.get()).toContain('Own launches');
  expect(soul.get()).not.toContain('Invented');
  const before = soul.get();
  generate.mockResolvedValue(result('## Character\n\n## Job'));
  expect((await request('POST')).status).toBe(502);
  expect(soul.get()).toBe(before);
  await entities.update(
    'self',
    {},
    { Reflections: [fact('Unrelated activity')] },
  );
  expect((await soul.getStatus()).failure?.category).toBe('invalid_output');
  generate.mockResolvedValueOnce(result(content));
  expect(await (await request('PATCH')).json()).toEqual(saved);
  expect((await soul.getStatus()).failure).toBeNull();
  generate.mockImplementationOnce(async () => {
    await entities.update(
      'self',
      {},
      { Job: [fact('New assignment')] },
      [],
      undefined,
      'admin',
    );
    return result(content);
  });
  expect((await request('PATCH')).status).toBe(409);
  expect(soul.get()).toContain('New assignment');
  generate.mockClear();
  const put = (soul: string) =>
    app.request('/v1/soul', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ soul }),
    });
  expect(
    await (
      await put(' <so<soul>ul>Direct</soul>\n## Job\n- Own billing ')
    ).json(),
  ).toBe('Direct\n## Job\n- Own billing');
  expect(soul.get()).toBe(
    '## Character\n\n- Direct\n\n## Job\n\n- Own billing',
  );
  expect(entities.get('self')?.sections.Reflections?.[0]?.text).toBe(
    'Unrelated activity',
  );
  expect((await put('<soul>' + 'x'.repeat(10000) + '</soul>')).status).toBe(
    200,
  );
  for (const invalid of [
    '<soul></soul>',
    'x'.repeat(10001),
    '\x60\x60\x60fenced',
  ])
    expect((await put(invalid)).status).toBe(400);
  expect(generate).not.toHaveBeenCalled();
});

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
  expect(generate).toHaveBeenCalledTimes(2);
  expect((await soul.getStatus()).failure).toBeNull();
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
  expect(await soul.put('  Direct  ')).toBe('Direct');
  expect(soul.get()).toBe(
    '## Character\n\n- Direct\n\n## Job\n\n- Own releases',
  );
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
