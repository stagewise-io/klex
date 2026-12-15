import { describe, expect, it, vi } from 'vitest';

import type { BotIssueReporter } from '@/bot-issues';

import {
  createPlanLimits,
  INFERENCE_BLOCKED_ISSUE_SCOPE,
  INFERENCE_DOWNGRADED_ISSUE_SCOPE,
  PLAN_LIMIT_RECHECK_MS,
} from './plan-limits';

const premium = { providerId: 'klex-cloud', modelId: 'premium' };
const auto = { providerId: 'klex-cloud', modelId: 'klex-cloud/auto' };

function setup() {
  let now = Date.parse('2026-12-15T10:00:00Z');
  const issues = {
    report: vi.fn(),
    resolve: vi.fn(),
  } satisfies BotIssueReporter;
  const limits = createPlanLimits({ issues, now: () => now });
  return {
    limits,
    issues,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

describe('PlanLimits', () => {
  it('skips a refused model until its reset, rechecking at least every 15 minutes', () => {
    const { limits, advance, now } = setup();
    limits.record(premium, {
      code: 'allowance_exhausted',
      resetAt: now() + 5 * 60_000,
    });
    expect(limits.isBlocked(premium)).toBe(true);
    expect(limits.isBlocked(auto)).toBe(false);
    advance(5 * 60_000);
    expect(limits.isBlocked(premium)).toBe(false);

    limits.record(premium, {
      code: 'allowance_exhausted',
      resetAt: now() + 30 * 86_400_000,
    });
    advance(PLAN_LIMIT_RECHECK_MS - 1);
    expect(limits.isBlocked(premium)).toBe(true);
    advance(1);
    expect(limits.isBlocked(premium)).toBe(false);
  });

  it('skips for at least a minute when the reset time is stale', () => {
    const { limits, advance, now } = setup();
    limits.record(premium, { code: 'model_not_in_plan', resetAt: now() - 1 });
    expect(limits.isBlocked(premium)).toBe(true);
    advance(60_000);
    expect(limits.isBlocked(premium)).toBe(false);
  });

  it('offers the downgrade notice once per allowance period', () => {
    const { limits, now } = setup();
    limits.record(premium, { code: 'model_not_in_plan', resetAt: null });
    expect(limits.downgradeNotice()).toBeNull();

    const resetAt = now() + 86_400_000;
    limits.record(premium, { code: 'allowance_exhausted', resetAt });
    const notice = limits.downgradeNotice();
    expect(notice?.text).toContain('2026-12-16 10:00 UTC');
    expect(notice?.text).toContain('upgrade');

    limits.confirmDowngradeNotice(notice?.key ?? '');
    expect(limits.downgradeNotice()).toBeNull();
    limits.record(premium, { code: 'allowance_exhausted', resetAt });
    expect(limits.downgradeNotice()).toBeNull();

    limits.record(premium, {
      code: 'allowance_exhausted',
      resetAt: resetAt + 30 * 86_400_000,
    });
    expect(limits.downgradeNotice()).not.toBeNull();
  });

  it('reports and resolves the downgraded and blocked issues', () => {
    const { limits, issues, advance } = setup();
    limits.record(premium, { code: 'allowance_exhausted', resetAt: null });
    expect(issues.report).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'inference_downgraded',
        severity: 'degraded',
        scope: INFERENCE_DOWNGRADED_ISSUE_SCOPE,
        category: 'allowance_exhausted',
        code: 403,
      }),
    );
    limits.record(auto, { code: 'usage_limit_reached', resetAt: null });
    limits.reportBlocked('blocking');
    expect(issues.report).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'inference_blocked',
        severity: 'blocking',
        scope: INFERENCE_BLOCKED_ISSUE_SCOPE,
      }),
    );

    // Answering on Auto again unblocks the bot but premium is still skipped.
    limits.recordSuccess(auto);
    expect(issues.resolve).toHaveBeenCalledWith(INFERENCE_BLOCKED_ISSUE_SCOPE);
    expect(issues.resolve).not.toHaveBeenCalledWith(
      INFERENCE_DOWNGRADED_ISSUE_SCOPE,
    );

    advance(PLAN_LIMIT_RECHECK_MS);
    limits.recordSuccess(premium);
    expect(issues.resolve).toHaveBeenCalledWith(
      INFERENCE_DOWNGRADED_ISSUE_SCOPE,
    );
  });
});
