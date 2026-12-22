import {
  BOT_ISSUE_EVENT_NAME,
  type ModuleLogger,
  type RootLogger,
  redactText,
  scrubCredentials,
} from '@stagewise/logger';

import {
  describeErrorChain,
  describeProviderError,
  type ErrorCauseEntry,
  fingerprintIssue,
  fitCauseChain,
  rootCause,
  withoutMessages,
} from '@/error-diagnostics';
import type { BotIssueMetric } from '@/telemetry-metrics';

import type {
  BotIssueContextValue,
  BotIssueRecord,
  BotIssueReport,
  BotIssueReporter,
  BotIssueSink,
  BotIssues,
} from './types';

/** Bounds the per-process occurrence state, not what is exported. */
const MAX_TRACKED_ISSUES = 256;
const MAX_CONTEXT_ENTRIES = 24;
const MAX_CONTEXT_STRING = 256;
const MAX_DETAIL_LENGTH = 2_048;
const LOG_INTERVAL_MS = 60_000;
/**
 * Below the logger's 8,192-character `klex.issue.*` cap, which cuts longer
 * values, with headroom for its re-scrubbing.
 */
const CAUSE_JSON_MAX_LENGTH = 7_680;

/** Serializes the chain small enough that the logger never cuts the JSON. */
function causeJson(cause: ErrorCauseEntry[]): string {
  return JSON.stringify(
    fitCauseChain(
      cause,
      (candidate) => JSON.stringify(candidate).length <= CAUSE_JSON_MAX_LENGTH,
    ),
  );
}

export interface BotIssuesDependencies {
  logging: RootLogger;
  metrics?: { recordBotIssue(issue: BotIssueMetric): void };
  /**
   * Whether exported records may carry credential-scrubbed error messages:
   * managed deployments and the `advanced`/`debug` telemetry levels.
   */
  exportMessages: () => boolean;
  /** Additional sinks, e.g. a persisted ledger. */
  sinks?: readonly BotIssueSink[];
  now?: () => Date;
}

function boundedContext(
  context: BotIssueReport['context'],
): Record<string, BotIssueContextValue> {
  const output: Record<string, BotIssueContextValue> = {};
  for (const [key, value] of Object.entries(context ?? {}).slice(
    0,
    MAX_CONTEXT_ENTRIES,
  )) {
    if (value === undefined) continue;
    output[key] =
      typeof value === 'string'
        ? scrubCredentials(redactText(value)).slice(0, MAX_CONTEXT_STRING)
        : value;
  }
  return output;
}

function causeFor(report: BotIssueReport): ErrorCauseEntry[] {
  const chain = describeErrorChain(report.error);
  if (chain.length > 0 || !report.detail) return chain;
  return [
    {
      type: report.kind,
      message: scrubCredentials(redactText(report.detail)).slice(
        0,
        MAX_DETAIL_LENGTH,
      ),
      frames: [],
    },
  ];
}

/** Pure projection of a single occurrence. */
export function buildBotIssue(
  report: BotIssueReport,
  at: Date,
): BotIssueRecord {
  const cause = causeFor(report);
  const providerError = describeProviderError(report.error);
  const timestamp = at.toISOString();
  return {
    fingerprint: fingerprintIssue({
      kind: report.kind,
      component: report.component,
      category: report.category,
      code: report.code,
      causes: cause,
    }),
    kind: report.kind,
    severity: report.severity,
    component: report.component,
    scope: report.scope ?? null,
    category: report.category ?? null,
    code: report.code ?? null,
    cause,
    ...(providerError && { providerError }),
    context: boundedContext(report.context),
    count: 1,
    firstSeenAt: timestamp,
    lastSeenAt: timestamp,
    reopened: false,
  };
}

/**
 * Context keys that identify a session or can carry provider free text
 * (`model error: …`); exported under the same rule as messages.
 */
const MESSAGE_GATED_CONTEXT_KEYS = new Set([
  'sessionName',
  'sessionInstanceId',
  'failureReason',
  'terminationReason',
]);

function withoutGatedContext(
  context: BotIssueRecord['context'],
): BotIssueRecord['context'] {
  return Object.fromEntries(
    Object.entries(context).filter(
      ([key]) => !MESSAGE_GATED_CONTEXT_KEYS.has(key),
    ),
  );
}

interface TrackedIssue {
  issue: BotIssueRecord;
  resolved: boolean;
  lastLoggedAt: number | null;
}

/** Exports each occurrence as the `klex.bot_issue` OTel log record. */
class OtelLogSink {
  constructor(
    private readonly logger: ModuleLogger,
    private readonly exportMessages: () => boolean,
  ) {}

  record(issue: BotIssueRecord, error: unknown): void {
    const detailed = this.exportMessages();
    const cause = detailed ? issue.cause : withoutMessages(issue.cause);
    const context = detailed
      ? issue.context
      : withoutGatedContext(issue.context);
    const root = rootCause(cause);
    const fields = {
      event: BOT_ISSUE_EVENT_NAME,
      ...(error === undefined ? {} : { error }),
      'klex.issue.fingerprint': issue.fingerprint,
      'klex.issue.kind': issue.kind,
      'klex.issue.severity': issue.severity,
      'klex.issue.component': issue.component,
      'klex.issue.count': issue.count,
      'klex.issue.first_seen_at': issue.firstSeenAt,
      'klex.issue.reopened': issue.reopened,
      ...(issue.category ? { 'klex.issue.category': issue.category } : {}),
      ...(issue.code !== null ? { 'klex.issue.code': String(issue.code) } : {}),
      ...(root
        ? {
            'klex.issue.root_cause_type': root.type,
            ...(root.message
              ? { 'klex.issue.root_cause_message': root.message }
              : {}),
          }
        : {}),
      'klex.issue.cause': causeJson(cause),
      ...(issue.providerError
        ? {
            'klex.issue.provider_error': JSON.stringify(
              detailed
                ? issue.providerError
                : { ...issue.providerError, message: undefined },
            ),
          }
        : {}),
      'klex.issue.context': JSON.stringify(context),
    };
    if (issue.severity === 'transient') this.logger.warn(fields, 'Bot issue');
    else this.logger.error(fields, 'Bot issue');
  }

  resolve(issues: readonly BotIssueRecord[]): void {
    for (const issue of issues)
      this.logger.info(
        {
          event: 'klex.bot_issue_resolved',
          'klex.issue.fingerprint': issue.fingerprint,
          'klex.issue.kind': issue.kind,
          'klex.issue.component': issue.component,
        },
        'Bot issue resolved',
      );
  }
}

class BotIssueReporterModule implements BotIssues {
  private readonly logger: ModuleLogger;
  private readonly otelSink: OtelLogSink;
  private readonly tracked = new Map<string, TrackedIssue>();
  private closed = false;

  constructor(private readonly deps: BotIssuesDependencies) {
    this.logger = deps.logging.child({
      name: 'bot-issues',
      bindings: { module: 'bot-issues' },
    });
    this.otelSink = new OtelLogSink(this.logger, deps.exportMessages);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  report(report: BotIssueReport): void {
    try {
      this.record(report);
    } catch (error) {
      // Reporting must never turn a handled failure into a crash.
      this.logger.warn({ error }, 'Bot issue could not be recorded');
    }
  }

  resolve(scope: string): void {
    try {
      this.resolveScope(scope);
    } catch (error) {
      // Callers resolve on their success path, which must not fail on this.
      this.logger.warn({ error }, 'Bot issue resolution could not be recorded');
    }
  }

  private resolveScope(scope: string): void {
    const resolved: BotIssueRecord[] = [];
    for (const entry of this.tracked.values()) {
      if (entry.issue.scope !== scope || entry.resolved) continue;
      entry.resolved = true;
      resolved.push(entry.issue);
    }
    if (resolved.length === 0) return;
    const at = this.now().toISOString();
    this.otelSink.resolve(resolved);
    for (const sink of this.deps.sinks ?? []) sink.resolve(resolved, at);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private record(report: BotIssueReport): void {
    const at = this.now();
    const built = buildBotIssue(report, at);
    // Per scope, so one session's recovery never resolves another's issue.
    const key = `${built.scope ?? ''}\u0000${built.fingerprint}`;
    const previous = this.tracked.get(key);
    const reopened = previous?.resolved === true;
    const issue: BotIssueRecord = previous
      ? {
          ...built,
          count: previous.issue.count + 1,
          firstSeenAt: previous.issue.firstSeenAt,
          reopened,
        }
      : built;
    const last = previous?.lastLoggedAt ?? null;
    const shouldLog =
      !this.closed &&
      (reopened || last === null || at.getTime() - last >= LOG_INTERVAL_MS);
    this.tracked.delete(key);
    this.tracked.set(key, {
      issue,
      resolved: false,
      lastLoggedAt: shouldLog ? at.getTime() : last,
    });
    this.evict();
    this.deps.metrics?.recordBotIssue({
      kind: issue.kind,
      severity: issue.severity,
      component: issue.component,
    });
    // The metric counts every occurrence; logs are one per scope and fingerprint a minute.
    if (shouldLog) this.otelSink.record(issue, report.error);
    for (const sink of this.deps.sinks ?? []) sink.record(issue, report.error);
  }

  private evict(): void {
    // Map order is least recently reported first.
    for (const key of this.tracked.keys()) {
      if (this.tracked.size <= MAX_TRACKED_ISSUES) return;
      this.tracked.delete(key);
    }
  }
}

export function createBotIssues(deps: BotIssuesDependencies): BotIssues {
  return new BotIssueReporterModule(deps);
}

export const NOOP_BOT_ISSUE_REPORTER: BotIssueReporter = {
  report: () => undefined,
  resolve: () => undefined,
};
