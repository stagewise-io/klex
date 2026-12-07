import type { DiagnosticLogEntry } from '@stagewise/logger';

import type {
  BotIssueComponent,
  BotIssueContextValue,
  BotIssueKind,
  BotIssueSeverity,
  BotIssueSink,
} from '@/bot-issues';
import type { ErrorCauseEntry } from '@/error-diagnostics';

/** Latest access setting pushed by Klex Cloud. */
export interface DiagnosticsAccessGrant {
  enabled: boolean;
  /** Null for a permanent grant; the grant is off once this instant passes. */
  expiresAt: string | null;
  updatedAt: string;
}

export interface DiagnosticsAccessState {
  /** Whether platform admins can read issues and the debug log right now. */
  enabled: boolean;
  mode: 'permanent' | 'time_boxed' | 'off';
  /** Expiry of the active time-boxed grant, otherwise null. */
  expiresAt: string | null;
  /** What decided `enabled`. */
  source: 'default' | 'cloud' | 'local_override';
  /** On for managed (Cloud-hosted) bots, off for self-hosted bots. */
  deploymentDefault: boolean;
  /** `disableDiagnosticsAccess` in config.json; Cloud cannot override it. */
  disabledLocally: boolean;
  /** Stored Cloud grant, also while it is overridden or expired. */
  grant: DiagnosticsAccessGrant | null;
}

/** Identity of a verified platform-admin read, from the Cloud token. */
export interface DiagnosticsReader {
  adminId: string;
  adminEmail: string | null;
  reason: string;
  tokenId: string;
}

export type DiagnosticsRoute = 'issues' | 'debug_log';

export interface IssueOccurrenceLine {
  v: 1;
  type: 'bot_issue';
  at: string;
  fingerprint: string;
  kind: BotIssueKind;
  severity: BotIssueSeverity;
  component: BotIssueComponent;
  scope: string | null;
  category: string | null;
  code: string | number | null;
  cause: ErrorCauseEntry[];
  context: Record<string, BotIssueContextValue>;
  /** Occurrences since the previous line for this scope and fingerprint. */
  occurrences: number;
  reopened: boolean;
  /** Set when cause and context were dropped to fit the line cap. */
  omittedBytes?: number;
}

export interface IssueResolvedLine {
  v: 1;
  type: 'bot_issue_resolved';
  at: string;
  fingerprint: string;
  kind: BotIssueKind;
  component: BotIssueComponent;
  scope: string | null;
}

export interface AccessAuditLine {
  v: 1;
  type: 'diagnostics_access';
  at: string;
  adminId: string;
  adminEmail: string | null;
  reason: string;
  tokenId: string;
  route: DiagnosticsRoute;
}

export type IssueLogLine =
  | IssueOccurrenceLine
  | IssueResolvedLine
  | AccessAuditLine;

export interface IssueGroup {
  fingerprint: string;
  kind: BotIssueKind;
  severity: BotIssueSeverity;
  component: BotIssueComponent;
  category: string | null;
  code: string | number | null;
  /**
   * `open`: a scope has an occurrence after its last resolution. `resolved`:
   * every scope was resolved. `unscoped`: only occurrences that no success
   * clears, such as crashes, remain; judge them by `lastSeenAt`.
   */
  status: 'open' | 'resolved' | 'unscoped';
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  lastResolvedAt: string | null;
  /** Up to 20 most recently seen scopes, e.g. `session:<id>`. */
  scopes: string[];
  /** The latest occurrence. */
  sample: {
    at: string;
    scope: string | null;
    cause: ErrorCauseEntry[];
    context: Record<string, BotIssueContextValue>;
  };
}

export interface IssuesQuery {
  since?: Date;
  limit: number;
}

export interface IssuesResult {
  issues: IssueGroup[];
  /** Newest first. */
  accessLog: Omit<AccessAuditLine, 'v' | 'type'>[];
  /** Oldest retained line, i.e. how far back the history reaches. */
  retainedSince: string | null;
}

export type DiagnosticLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface DebugLogQuery {
  from?: Date;
  to?: Date;
  minLevel: DiagnosticLogLevel;
  tail: number;
}

export interface DebugLogResult {
  /** The newest `tail` matching entries, oldest first. */
  entries: DiagnosticLogEntry[];
  /** True when older matching entries were left out. */
  truncated: boolean;
  retainedSince: string | null;
}

export interface Diagnostics {
  start(): Promise<void>;
  close(): Promise<void>;
  readonly issueSink: BotIssueSink;
  recordLog(entry: DiagnosticLogEntry): void;
  getAccess(): Promise<DiagnosticsAccessState>;
  setAccess(input: {
    enabled: boolean;
    expiresAt: string | null;
  }): Promise<DiagnosticsAccessState>;
  /** Appends the audit entry before any data is returned. */
  readIssues(
    reader: DiagnosticsReader,
    query: IssuesQuery,
  ): Promise<IssuesResult>;
  readDebugLog(
    reader: DiagnosticsReader,
    query: DebugLogQuery,
  ): Promise<DebugLogResult>;
}
