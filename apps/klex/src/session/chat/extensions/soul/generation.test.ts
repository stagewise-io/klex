import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateText } from 'ai';
import { expect, it, vi } from 'vitest';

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

it('commits Cloud writes to Self, isolates private history and rejects competing profile changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cloud-self-'));
  try {
    const path = join(root, 'memory/entities');
    const entities = createEntityStore(path);
    await entities.start();
    const soul = createSoul({
      entities,
      soulDirectory: join(root, 'soul'),
      logging: { child: () => ({ warn: vi.fn() }) },
      config: {
        getModelSelection: () => [{ providerId: 'test', modelId: 'test' }],
      },
      modelResolver: {
        getLanguageModel: () => ({}),
        resolveModel: () => ({ providerType: 'openai' }),
      },
    } as unknown as SoulDependencies);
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
    const result = (text: string) =>
      ({ text, finishReason: 'stop' }) as Awaited<
        ReturnType<typeof generateText>
      >;
    const generate = vi.mocked(generateText);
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
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
