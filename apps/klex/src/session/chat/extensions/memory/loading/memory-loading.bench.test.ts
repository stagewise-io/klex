import { setTimeout as sleep } from 'node:timers/promises';

import { describe, it } from 'vitest';

import { createRealisticSession } from './realistic-session.fixture';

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
      let last = performance.now();
      let longest = 0;
      const probe = setInterval(() => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
      }, 1);
      const percentile = (values: number[], p: number) =>
        values.toSorted((a, b) => a - b)[
          Math.min(values.length - 1, Math.floor(values.length * p))
        ]!;
      try {
        for (let index = 1; index <= steps; index++) {
          await session.advance();
          await sleep(5);
          last = performance.now();
          longest = 0;
          const result = await session.step();
          await sleep(5);
          totals.push(result.annotationMs + result.copyMs + result.convertMs);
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
      } finally {
        clearInterval(probe);
      }
      console.log(
        [
          'steps | messages | history KiB | annotate ms | copy ms | convert ms | p50 ms | p90 ms | max ms | longest event-loop block ms',
          ...rows,
        ].join('\n'),
      );
    });
  },
);
