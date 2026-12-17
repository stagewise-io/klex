import { setTimeout as sleep } from 'node:timers/promises';

import { describe, it } from 'vitest';

import { toCanonicalMessage } from '@/session/interaction/commit-messages';

import {
  createRealisticSession,
  type RealisticStepResult,
} from './realistic-session.fixture';

const percentile = (values: number[], p: number) =>
  values.toSorted((a, b) => a - b)[
    Math.min(values.length - 1, Math.floor(values.length * p))
  ]!;
const total = (result: RealisticStepResult) =>
  result.annotationMs + result.copyMs + result.convertMs;

/** Longest gap between 1 ms timer ticks while `run` executes. */
async function probed<T>(run: () => Promise<T>) {
  let last = performance.now();
  let longest = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    await sleep(5);
    last = performance.now();
    longest = 0;
    const value = await run();
    await sleep(5);
    return { value, longest };
  } finally {
    clearInterval(probe);
  }
}

/**
 * Per-step main-thread cost of the history pipeline on a long realistic
 * session. Opt in with KLEX_MEMORY_BENCH=1; prints a table instead of asserting.
 */
describe.runIf(process.env.KLEX_MEMORY_BENCH === '1')(
  'memory loading benchmark',
  () => {
    it('reports per-step history pipeline time', {
      timeout: 900_000,
    }, async () => {
      const steps = Number(process.env.KLEX_MEMORY_BENCH_STEPS ?? 240);
      const session = createRealisticSession({ seed: 7 });
      const rows: string[] = [];
      const totals: number[] = [];
      const blocks: number[] = [];
      for (let index = 1; index <= steps; index++) {
        await session.advance();
        const { value: result, longest } = await probed(() => session.step());
        totals.push(total(result));
        blocks.push(longest);
        if (index % 40 === 0) {
          rows.push(
            [
              index,
              session.history.length,
              Buffer.byteLength(JSON.stringify(session.history)) >> 10,
              result.annotationMs.toFixed(1),
              result.copyMs.toFixed(1),
              result.convertMs.toFixed(1),
              percentile(totals, 0.5).toFixed(1),
              percentile(totals, 0.9).toFixed(1),
              Math.max(...totals).toFixed(1),
              Math.max(...blocks).toFixed(1),
            ].join(' | '),
          );
          totals.length = 0;
          blocks.length = 0;
        }
      }
      console.log(
        [
          'steps | messages | history KiB | annotate ms | copy ms | convert ms | p50 ms | p90 ms | max ms | longest event-loop block ms',
          ...rows,
        ].join('\n'),
      );
    });

    /**
     * A 30-minute Gemini Live call on top of a long session: every input
     * transcription fragment becomes its own history message, and main
     * steps about every 6 s while the call runs.
     */
    it('reports step time across a long voice call', {
      timeout: 900_000,
    }, async () => {
      const preTurns = Number(process.env.KLEX_MEMORY_BENCH_PRE_TURNS ?? 240);
      const fragments = Number(process.env.KLEX_MEMORY_BENCH_FRAGMENTS ?? 657);
      const perStep = Number(
        process.env.KLEX_MEMORY_BENCH_FRAGMENTS_PER_STEP ?? 15,
      );
      const session = createRealisticSession({ seed: 7 });
      for (let index = 0; index < preTurns; index++) await session.advance();
      await session.step();
      const warm = async () => {
        const runs: { ms: number; annotate: number; block: number }[] = [];
        for (let index = 0; index < 5; index++) {
          const { value, longest } = await probed(() => session.step());
          runs.push({
            ms: total(value),
            annotate: value.annotationMs,
            block: longest,
          });
        }
        return runs.toSorted((a, b) => a.ms - b.ms)[2]!;
      };
      const row = (
        label: string,
        result: { ms: number; annotate: number; block: number },
      ) =>
        [
          label,
          session.history.length,
          Buffer.byteLength(JSON.stringify(session.history)) >> 10,
          result.annotate.toFixed(1),
          result.ms.toFixed(1),
          result.block.toFixed(1),
        ].join(' | ');
      const rows = [row('before call', await warm())];

      // Distinct syllable words so fragments don't share projections.
      const syllables = [
        'ka',
        'lo',
        'mi',
        're',
        'tu',
        'sa',
        'ne',
        'vo',
        'di',
        'pa',
      ];
      let seed = 11;
      const rand = () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed / 2_147_483_648;
      };
      const word = () =>
        Array.from(
          { length: 2 + Math.floor(rand() * 3) },
          () => syllables[Math.floor(rand() * syllables.length)],
        ).join('');
      const during: { ms: number; block: number }[] = [];
      for (let index = 0; index < fragments; index++) {
        session.history.push(
          toCanonicalMessage({
            type: 'user-transcript',
            eventId: `fragment-${index}`,
            timestamp: new Date(
              1_800_000_000_000 + index * 2_700,
            ).toISOString(),
            text: Array.from({ length: 4 }, word).join(' '),
          }),
        );
        if ((index + 1) % perStep === 0) {
          const { value, longest } = await probed(() => session.step());
          during.push({ ms: total(value), block: longest });
        }
      }
      const quarter = Math.max(1, Math.floor(during.length / 4));
      for (let start = 0; start < during.length; start += quarter) {
        const slice = during.slice(start, start + quarter);
        rows.push(
          [
            `call steps ${start + 1}-${start + slice.length}`,
            '',
            '',
            '',
            `p50 ${percentile(
              slice.map((item) => item.ms),
              0.5,
            ).toFixed(
              1,
            )} max ${Math.max(...slice.map((item) => item.ms)).toFixed(1)}`,
            Math.max(...slice.map((item) => item.block)).toFixed(1),
          ].join(' | '),
        );
      }
      rows.push(row('after call', await warm()));
      console.log(
        [
          `pre-call turns ${preTurns}, fragments ${fragments}, one step per ${perStep} fragments`,
          'phase | messages | history KiB | annotate ms | step ms | longest event-loop block ms',
          ...rows,
        ].join('\n'),
      );
    });
  },
);
