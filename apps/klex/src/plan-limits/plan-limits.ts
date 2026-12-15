import type { BotIssueReporter, BotIssueSeverity } from '@/bot-issues';
import type { PlanLimit, PlanLimitCode } from '@/utils/llm';

/**
 * Longest a refused model is skipped before one request checks it again, so
 * an upgrade or the credits opt-in applies without waiting for the reset.
 */
export const PLAN_LIMIT_RECHECK_MS = 15 * 60 * 1000;
/** Shortest skip, so a stale or missing reset time cannot cause a retry loop. */
const MIN_BLOCK_MS = 60 * 1000;

export const INFERENCE_DOWNGRADED_ISSUE_SCOPE = 'inference-plan:downgraded';
export const INFERENCE_BLOCKED_ISSUE_SCOPE = 'inference-plan:blocked';

export interface PlanLimitModelRef {
  providerId: string;
  modelId: string;
}

export interface PlanNotice {
  /** Identifies the allowance period; the notice is shown once per key. */
  key: string;
  text: string;
}

interface Block {
  code: PlanLimitCode;
  until: number;
  resetAt: number | null;
}

/**
 * Process-wide record of models the Klex Cloud gateway refused under the
 * org's plan. The plan is per org, so every session of the bot shares it.
 */
export interface PlanLimits {
  record(model: PlanLimitModelRef, limit: PlanLimit, error?: unknown): void;
  recordSuccess(model: PlanLimitModelRef): void;
  isBlocked(model: PlanLimitModelRef): boolean;
  /** Reports that a session has no chat model left to try. */
  reportBlocked(severity: BotIssueSeverity): void;
  /** The pending one-time downgrade notice for the user, if any. */
  downgradeNotice(): PlanNotice | null;
  /** Marks the notice delivered once a turn that showed it completed. */
  confirmDowngradeNotice(key: string): void;
}

export interface PlanLimitsDependencies {
  issues?: BotIssueReporter;
  now?: () => number;
}

function modelKey({ providerId, modelId }: PlanLimitModelRef): string {
  return `${providerId}\u0000${modelId}`;
}

function formatResetAt(resetAt: number | null): string {
  if (resetAt === null) return 'the next reset';
  return `${new Date(resetAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function noticeText(resetAt: number | null): string {
  return [
    '# Plan notice',
    `The Klex Cloud plan allowance for your usual model is used up until ${formatResetAt(resetAt)}; you now run on a cheaper model.`,
    'In your next message to the user, say once and briefly that answers may be weaker until then, and that they can connect their own ChatGPT or Gemini, turn on credits, or upgrade their plan.',
  ].join('\n');
}

class PlanLimitsModule implements PlanLimits {
  private readonly blocks = new Map<string, Block>();
  private pendingNotice: PlanNotice | null = null;
  private readonly deliveredNotices = new Set<string>();
  private downgradedReported = false;
  private blockedReported = false;

  constructor(private readonly deps: PlanLimitsDependencies) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  record(model: PlanLimitModelRef, limit: PlanLimit, error?: unknown): void {
    const now = this.now();
    const recheckAt = now + PLAN_LIMIT_RECHECK_MS;
    const until = Math.max(
      now + MIN_BLOCK_MS,
      limit.resetAt === null ? recheckAt : Math.min(limit.resetAt, recheckAt),
    );
    this.blocks.set(modelKey(model), {
      code: limit.code,
      until,
      resetAt: limit.resetAt,
    });

    if (limit.code === 'allowance_exhausted') {
      const key = String(limit.resetAt ?? 'unknown');
      if (!this.deliveredNotices.has(key) && this.pendingNotice?.key !== key) {
        this.pendingNotice = { key, text: noticeText(limit.resetAt) };
      }
    }

    this.downgradedReported = true;
    this.deps.issues?.report({
      kind: 'inference_downgraded',
      severity: 'degraded',
      component: 'generation',
      scope: INFERENCE_DOWNGRADED_ISSUE_SCOPE,
      category: limit.code,
      code: limit.code === 'usage_limit_reached' ? 402 : 403,
      error,
      context: {
        providerId: model.providerId,
        modelId: model.modelId,
        resetAt:
          limit.resetAt === null ? null : new Date(limit.resetAt).toISOString(),
      },
    });
  }

  recordSuccess(model: PlanLimitModelRef): void {
    this.blocks.delete(modelKey(model));
    if (this.blockedReported) {
      this.blockedReported = false;
      this.deps.issues?.resolve(INFERENCE_BLOCKED_ISSUE_SCOPE);
    }
    if (this.downgradedReported && this.activeBlockCount() === 0) {
      this.downgradedReported = false;
      this.deps.issues?.resolve(INFERENCE_DOWNGRADED_ISSUE_SCOPE);
    }
  }

  isBlocked(model: PlanLimitModelRef): boolean {
    const key = modelKey(model);
    const block = this.blocks.get(key);
    if (!block) return false;
    if (block.until > this.now()) return true;
    this.blocks.delete(key);
    return false;
  }

  reportBlocked(severity: BotIssueSeverity): void {
    this.blockedReported = true;
    const resetAt = this.earliestResetAt();
    this.deps.issues?.report({
      kind: 'inference_blocked',
      severity,
      component: 'generation',
      scope: INFERENCE_BLOCKED_ISSUE_SCOPE,
      category: 'plan_limit',
      detail: 'Every configured chat model is refused by the Klex Cloud plan',
      context: {
        resetAt: resetAt === null ? null : new Date(resetAt).toISOString(),
      },
    });
  }

  downgradeNotice(): PlanNotice | null {
    return this.pendingNotice;
  }

  confirmDowngradeNotice(key: string): void {
    this.deliveredNotices.add(key);
    if (this.pendingNotice?.key === key) this.pendingNotice = null;
  }

  private activeBlockCount(): number {
    const now = this.now();
    for (const [key, block] of this.blocks) {
      if (block.until <= now) this.blocks.delete(key);
    }
    return this.blocks.size;
  }

  private earliestResetAt(): number | null {
    let earliest: number | null = null;
    for (const block of this.blocks.values()) {
      if (
        block.resetAt !== null &&
        (earliest === null || block.resetAt < earliest)
      )
        earliest = block.resetAt;
    }
    return earliest;
  }
}

export function createPlanLimits(
  deps: PlanLimitsDependencies = {},
): PlanLimits {
  return new PlanLimitsModule(deps);
}
