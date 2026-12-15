import type { BotIssueReporter } from '@/bot-issues';
import type { PlanLimit, PlanLimitCode } from '@/utils/llm';

/**
 * Longest a refused model is skipped before one request checks it again, so
 * an upgrade or the credits opt-in applies without waiting for the reset.
 */
export const PLAN_LIMIT_RECHECK_MS = 15 * 60 * 1000;
/** Shortest skip, so a stale or missing reset time cannot cause a retry loop. */
const MIN_BLOCK_MS = 60 * 1000;
const UNKNOWN_RESET_KEY = 'unknown';

export const INFERENCE_DOWNGRADED_ISSUE_SCOPE = 'inference-plan:downgraded';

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
  /** Earliest known reset among the refused models. */
  earliestResetAt(): number | null;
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
      const key = String(limit.resetAt ?? UNKNOWN_RESET_KEY);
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

  // Blocks stay recorded after they lapse and leave only when the refused
  // model answers again, so a lapsed skip does not count as a recovery.
  // `usage_limit_reached` refuses every model of the provider, so any answer
  // from that provider ends it.
  recordSuccess(model: PlanLimitModelRef): void {
    let cleared = this.blocks.delete(modelKey(model));
    const prefix = modelKey({ providerId: model.providerId, modelId: '' });
    for (const [key, block] of this.blocks) {
      if (block.code !== 'usage_limit_reached' || !key.startsWith(prefix))
        continue;
      this.blocks.delete(key);
      cleared = true;
    }
    if (!cleared || this.blocks.size > 0) return;
    // Without a reset time the period is unknown; recovery ends it.
    this.deliveredNotices.delete(UNKNOWN_RESET_KEY);
    this.pendingNotice = null;
    if (this.downgradedReported) {
      this.downgradedReported = false;
      this.deps.issues?.resolve(INFERENCE_DOWNGRADED_ISSUE_SCOPE);
    }
  }

  isBlocked(model: PlanLimitModelRef): boolean {
    const block = this.blocks.get(modelKey(model));
    return block !== undefined && block.until > this.now();
  }

  downgradeNotice(): PlanNotice | null {
    return this.pendingNotice;
  }

  // A notice withdrawn by a recovery mid-turn stays undelivered: the turn may
  // not have carried it, and repeating it beats never showing it.
  confirmDowngradeNotice(key: string): void {
    if (this.pendingNotice?.key !== key) return;
    this.deliveredNotices.add(key);
    this.pendingNotice = null;
  }

  earliestResetAt(): number | null {
    const now = this.now();
    let earliest: number | null = null;
    for (const block of this.blocks.values()) {
      if (
        block.resetAt !== null &&
        block.resetAt > now &&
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
