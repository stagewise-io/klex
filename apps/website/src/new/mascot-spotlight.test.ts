import { afterEach, expect, test, vi } from 'vitest';

import {
  claimSpotlight,
  joinSpotlight,
  SPOTLIGHT_TURN_MS,
  spotlightLit,
} from './mascot-spotlight';

afterEach(() => {
  vi.useRealTimers();
});

const lit = (...members: string[]) => members.filter(spotlightLit);

test('mascots in view take turns, one at a time', () => {
  vi.useFakeTimers();
  const leaveA = joinSpotlight('a');
  const leaveB = joinSpotlight('b');
  const leaveC = joinSpotlight('c');

  expect(lit('a', 'b', 'c')).toEqual(['a']);
  vi.advanceTimersByTime(SPOTLIGHT_TURN_MS);
  expect(lit('a', 'b', 'c')).toEqual(['b']);
  vi.advanceTimersByTime(SPOTLIGHT_TURN_MS);
  expect(lit('a', 'b', 'c')).toEqual(['c']);

  // The lit mascot leaving passes the turn on at once, for a full turn.
  vi.advanceTimersByTime(SPOTLIGHT_TURN_MS - 100);
  leaveC();
  expect(lit('a', 'b')).toEqual(['a']);
  vi.advanceTimersByTime(SPOTLIGHT_TURN_MS - 100);
  expect(lit('a', 'b')).toEqual(['a']);
  vi.advanceTimersByTime(100);
  expect(lit('a', 'b')).toEqual(['b']);
  leaveA();
  leaveB();
  expect(lit('a', 'b')).toEqual([]);
});

test('a claim takes the spotlight and pauses the turns', () => {
  vi.useFakeTimers();
  const leaveA = joinSpotlight('a');
  const leaveB = joinSpotlight('b');
  const release = claimSpotlight('b');

  expect(lit('a', 'b')).toEqual(['b']);
  vi.advanceTimersByTime(SPOTLIGHT_TURN_MS * 3);
  expect(lit('a', 'b')).toEqual(['b']);

  // The released mascot keeps a full turn before the next one moves.
  release();
  vi.advanceTimersByTime(SPOTLIGHT_TURN_MS - 100);
  expect(lit('a', 'b')).toEqual(['b']);
  vi.advanceTimersByTime(100);
  expect(lit('a', 'b')).toEqual(['a']);
  leaveA();
  leaveB();
});
