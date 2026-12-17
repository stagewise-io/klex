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
 * Digests of every step's model input and annotated history, recorded from
 * the non-incremental implementation. Any byte of rendered context that
 * changes across caching or incremental preparation fails these tests.
 */
const GOLDEN: Record<
  string,
  { options: RealisticSessionOptions; steps: number; digest: string }
> = {
  'voice call': {
    options: { seed: 1 },
    steps: 50,
    digest: '7a7e70a0dd936bd512fe4378701db5864c07a37f268131bf82d3328d0f13e20e',
  },
  'tool-heavy session': {
    options: { seed: 2, entities: 160, skills: 20, toolOutputBytes: 4000 },
    steps: 45,
    digest: '7408de46a7194f68fa8634f96559b7c689b4b9f874b3bfc9dbd523320ff99457',
  },
  'voice fragments with rule changes and idle': {
    options: {
      seed: 3,
      transcriptFragments: 6,
      ruleChanges: true,
      idleEvery: 5,
    },
    steps: 80,
    digest: '9f56729cbcecbab6c3f95980d6f3017bcf06145d3229192803658c001493bc8c',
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
