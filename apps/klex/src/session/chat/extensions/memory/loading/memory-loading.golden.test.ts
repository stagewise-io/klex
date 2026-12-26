import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRealisticSession,
  type RealisticSessionOptions,
} from './realistic-session.fixture';

const uuids = vi.hoisted(() => ({ counter: 0 }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: () =>
      `00000000-0000-4000-8000-${String(++uuids.counter).padStart(12, '0')}`,
  };
});
beforeEach(() => {
  uuids.counter = 0;
});

/**
 * Digests of every step's model input and annotated history, including
 * the always-loaded Self detail section. Any byte of rendered context that
 * changes across caching or incremental preparation fails these tests.
 */
const GOLDEN: Record<
  string,
  { options: RealisticSessionOptions; steps: number; digest: string }
> = {
  'voice call': {
    options: { seed: 1 },
    steps: 50,
    digest: '8a3f5c1c4ccd4282d0f13b06081f438e426bd86b00235a06a093e0fc4276a71a',
  },
  'tool-heavy session': {
    options: { seed: 2, entities: 160, skills: 20, toolOutputBytes: 4000 },
    steps: 45,
    digest: 'd603993862c5b4e53c15c0789c42e76a189e48be06c396d9ebe57394cc3a7808',
  },
  'voice fragments with rule changes and idle': {
    options: {
      seed: 3,
      transcriptFragments: 6,
      ruleChanges: true,
      idleEvery: 5,
    },
    steps: 80,
    digest: 'c56abdc384c94f64ae9df874f4d7a44059ead053a4a6b5e6b09bef096123e675',
  },
};

async function digest(options: RealisticSessionOptions, steps: number) {
  const session = createRealisticSession(options);
  const hash = createHash('sha256');
  const rendered = { memory: 0, update: 0, skill: 0 };
  for (let index = 0; index < steps; index++) {
    await session.advance();
    const { modelMessages } = await session.step();
    const text = JSON.stringify(modelMessages);
    expect(
      text.includes('entity: self\\nsection: Experience & Milestones'),
    ).toBe(true);
    hash.update(text);
    hash.update(JSON.stringify(session.history.at(-1)));
    if (text.includes('memory')) rendered.memory++;
    if (text.includes('memory-update')) rendered.update++;
    if (text.includes('skill')) rendered.skill++;
  }
  return { digest: hash.digest('hex'), rendered };
}

describe('memory loading output stays byte-identical', () => {
  for (const [name, golden] of Object.entries(GOLDEN))
    it(name, { timeout: 120_000 }, async () => {
      const result = await digest(golden.options, golden.steps);
      expect(result.rendered.memory).toBe(golden.steps);
      expect(result.rendered.update).toBeGreaterThan(0);
      expect(result.rendered.skill).toBeGreaterThan(0);
      expect(result.digest).toBe(golden.digest);
    });
});
