import type {
  ErrorCauseEntry,
  ProviderErrorDetails,
} from '@/error-diagnostics';

export const BOT_ISSUE_KINDS = [
  'turn_failed',
  'session_terminated',
  'session_start_failed',
  'session_replacement_failed',
  'session_restore_failed',
  'compaction_failed',
  'background_generation_failed',
  'realtime_briefing_fallback',
  'history_write_failed',
  'mcp_unavailable',
  'soul_failed',
  'process_crashed',
  'unhandled_rejection',
  'inference_downgraded',
  'inference_blocked',
] as const;
export type BotIssueKind = (typeof BOT_ISSUE_KINDS)[number];

/** Reporting subsystem; a closed set so the metric stays low-cardinality. */
export const BOT_ISSUE_COMPONENTS = [
  'generation',
  'chat-session',
  'context-compaction',
  'extension',
  'session-history',
  'session-host',
  'mcp',
  'soul',
  'process',
  'startup',
] as const;
export type BotIssueComponent = (typeof BOT_ISSUE_COMPONENTS)[number];

/**
 * `blocking`: the bot cannot answer. `degraded`: it answers with reduced
 * capability or lost state. `transient`: a single failure it recovers from.
 */
export type BotIssueSeverity = 'blocking' | 'degraded' | 'transient';

export type BotIssueContextValue = string | number | boolean | null;

export interface BotIssueReport {
  kind: BotIssueKind;
  severity: BotIssueSeverity;
  component: BotIssueComponent;
  /**
   * Groups issues that one success clears, e.g. `session:<id>` or
   * `mcp:<namespace>`. Never exported to telemetry; kept in the bot's local
   * issue log, which platform admins read only through diagnostics access.
   */
  scope?: string;
  error?: unknown;
  /** Safe classification such as a generation failure category. */
  category?: string | null;
  code?: string | number | null;
  /** Safe summary used when there is no error object. */
  detail?: string | null;
  context?: Record<string, BotIssueContextValue | undefined>;
}

/** One reported occurrence, already scrubbed and bounded. */
export interface BotIssueRecord {
  fingerprint: string;
  kind: BotIssueKind;
  severity: BotIssueSeverity;
  component: BotIssueComponent;
  scope: string | null;
  category: string | null;
  code: string | number | null;
  cause: ErrorCauseEntry[];
  /** The provider's error envelope, when the cause chain carries one. */
  providerError?: ProviderErrorDetails;
  context: Record<string, BotIssueContextValue>;
  /** Occurrences of this fingerprint in this process, including this one. */
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /** True when the scope had been resolved since the previous occurrence. */
  reopened: boolean;
}

export interface BotIssueReporter {
  report(report: BotIssueReport): void;
  /** Marks every open issue in `scope` resolved; a later report reopens it. */
  resolve(scope: string): void;
}

/**
 * Receives every occurrence and resolution. The OTel log is the built-in
 * sink; a persisted ledger can be added as another without changing callers.
 */
export interface BotIssueSink {
  record(issue: BotIssueRecord, error: unknown): void;
  resolve(issues: readonly BotIssueRecord[], at: string): void;
}

export interface BotIssues extends BotIssueReporter {
  close(): Promise<void>;
}
