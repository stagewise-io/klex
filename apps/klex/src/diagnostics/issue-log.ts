import { scrubCredentials } from '@stagewise/logger';

import type { BotIssueRecord, BotIssueSink } from '@/bot-issues';
import type { ErrorCauseEntry } from '@/error-diagnostics';

import type {
  AccessAuditLine,
  IssueGroup,
  IssueLogLine,
  IssueOccurrenceLine,
  IssuesQuery,
  IssuesResult,
} from './types';

/** One line per scope and fingerprint at most this often; counts carry over. */
const WRITE_INTERVAL_MS = 60_000;
const MAX_THROTTLED_KEYS = 256;
const MAX_GROUP_SCOPES = 20;
const MAX_ACCESS_LOG = 100;

interface Throttled {
  lastWrittenAt: number;
  unwritten: number;
  latest: BotIssueRecord | null;
}

function scrubCause(cause: ErrorCauseEntry[]): ErrorCauseEntry[] {
  return cause.map((entry) => ({
    ...entry,
    message:
      typeof entry.message === 'string'
        ? scrubCredentials(entry.message)
        : entry.message,
  }));
}

function occurrenceLine(
  issue: BotIssueRecord,
  at: string,
  occurrences: number,
): IssueOccurrenceLine {
  return {
    v: 1,
    type: 'bot_issue',
    at,
    fingerprint: issue.fingerprint,
    kind: issue.kind,
    severity: issue.severity,
    component: issue.component,
    scope: issue.scope,
    category: issue.category,
    code: issue.code,
    cause: scrubCause(issue.cause),
    context: issue.context,
    occurrences,
    reopened: issue.reopened,
  };
}

/**
 * Persists occurrences and resolutions to `issues.jsonl`. A hot failure loop
 * writes one line a minute per scope and fingerprint, carrying the count of
 * the occurrences in between, so it cannot rotate weeks of history away.
 */
export class IssueLogSink implements BotIssueSink {
  private readonly throttled = new Map<string, Throttled>();

  constructor(
    /** Returns false when the line was dropped. */
    private readonly append: (line: IssueLogLine) => boolean,
    private readonly now: () => Date,
  ) {}

  record(issue: BotIssueRecord): void {
    const key = `${issue.scope ?? ''}\u0000${issue.fingerprint}`;
    const at = this.now();
    const entry = this.throttled.get(key);
    if (
      entry &&
      !issue.reopened &&
      at.getTime() - entry.lastWrittenAt < WRITE_INTERVAL_MS
    ) {
      entry.unwritten += 1;
      entry.latest = issue;
      return;
    }
    this.throttled.delete(key);
    const count = 1 + (entry?.unwritten ?? 0);
    const written = this.append(occurrenceLine(issue, at.toISOString(), count));
    // A dropped line keeps its count for the next write.
    this.throttled.set(
      key,
      written
        ? { lastWrittenAt: at.getTime(), unwritten: 0, latest: null }
        : { lastWrittenAt: 0, unwritten: count, latest: issue },
    );
    // Eviction keeps memory bounded even while writes fail, at the cost of
    // the evicted key's unwritten count.
    for (const oldest of this.throttled.keys()) {
      if (this.throttled.size <= MAX_THROTTLED_KEYS) break;
      this.flushKey(oldest);
      this.throttled.delete(oldest);
    }
  }

  resolve(issues: readonly BotIssueRecord[], at: string): void {
    for (const issue of issues) {
      const key = `${issue.scope ?? ''}\u0000${issue.fingerprint}`;
      // A count that could not be written stays held for the next write.
      if (this.flushKey(key)) this.throttled.delete(key);
      this.append({
        v: 1,
        type: 'bot_issue_resolved',
        at,
        fingerprint: issue.fingerprint,
        kind: issue.kind,
        component: issue.component,
        scope: issue.scope,
      });
    }
  }

  /** Writes counts still held back by the throttle. */
  flushAll(): void {
    for (const key of [...this.throttled.keys()])
      if (this.flushKey(key)) this.throttled.delete(key);
  }

  /** Returns false when a held count could not be written. */
  private flushKey(key: string): boolean {
    const entry = this.throttled.get(key);
    if (!entry?.latest || entry.unwritten === 0) return true;
    const written = this.append(
      occurrenceLine(entry.latest, entry.latest.lastSeenAt, entry.unwritten),
    );
    if (!written) return false;
    entry.unwritten = 0;
    entry.latest = null;
    return true;
  }
}

function parseLine(line: string): IssueLogLine | null {
  try {
    const value = JSON.parse(line) as Partial<IssueLogLine> | null;
    if (!value || value.v !== 1 || typeof value.at !== 'string') return null;
    if (
      value.type === 'bot_issue' ||
      value.type === 'bot_issue_resolved' ||
      value.type === 'diagnostics_access'
    )
      return value as IssueLogLine;
  } catch {
    // A torn final line after a crash is skipped, not fatal.
  }
  return null;
}

interface MutableGroup
  extends Omit<IssueGroup, 'status' | 'scopes' | 'sample'> {
  latest: IssueOccurrenceLine;
  scopes: Map<string, { lastSeenAt: string; resolvedAt: string | null }>;
  unscopedSeen: boolean;
}

/** Groups `issues.jsonl` lines by fingerprint. Lines arrive oldest first. */
export async function groupIssues(
  lines: AsyncIterable<string>,
  query: IssuesQuery,
): Promise<IssuesResult> {
  const groups = new Map<string, MutableGroup>();
  const accessLog: AccessAuditLine[] = [];
  let retainedSince: string | null = null;
  const since = query.since?.getTime();
  for await (const raw of lines) {
    const line = parseLine(raw);
    if (!line) continue;
    retainedSince ??= line.at;
    if (line.type === 'diagnostics_access') {
      accessLog.push(line);
      if (accessLog.length > MAX_ACCESS_LOG) accessLog.shift();
      continue;
    }
    if (line.type === 'bot_issue_resolved') {
      const group = groups.get(line.fingerprint);
      const scope = line.scope === null ? null : group?.scopes.get(line.scope);
      if (!group || !scope) continue;
      scope.resolvedAt = line.at;
      group.lastResolvedAt = line.at;
      continue;
    }
    let group = groups.get(line.fingerprint);
    if (!group) {
      group = {
        fingerprint: line.fingerprint,
        kind: line.kind,
        severity: line.severity,
        component: line.component,
        category: line.category,
        code: line.code,
        count: 0,
        firstSeenAt: line.at,
        lastSeenAt: line.at,
        lastResolvedAt: null,
        latest: line,
        scopes: new Map(),
        unscopedSeen: false,
      };
      groups.set(line.fingerprint, group);
    }
    group.count += Math.max(1, line.occurrences);
    if (line.at < group.firstSeenAt) group.firstSeenAt = line.at;
    // Held-back counts are written late with the time they were last seen.
    if (line.at >= group.lastSeenAt) {
      group.severity = line.severity;
      group.lastSeenAt = line.at;
      group.latest = line;
    }
    if (line.scope === null) {
      group.unscopedSeen = true;
    } else {
      const scope = group.scopes.get(line.scope);
      if (!scope || line.at >= scope.lastSeenAt) {
        group.scopes.delete(line.scope);
        group.scopes.set(line.scope, {
          lastSeenAt: line.at,
          resolvedAt:
            scope?.resolvedAt && scope.resolvedAt >= line.at
              ? scope.resolvedAt
              : null,
        });
      }
    }
  }
  const issues = [...groups.values()]
    .filter(
      (group) => since === undefined || Date.parse(group.lastSeenAt) >= since,
    )
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
    .slice(0, query.limit)
    .map(({ scopes, unscopedSeen, latest, ...group }): IssueGroup => {
      const open = [...scopes.values()].some(
        (scope) => scope.resolvedAt === null,
      );
      return {
        ...group,
        status: open ? 'open' : unscopedSeen ? 'unscoped' : 'resolved',
        scopes: [...scopes.entries()]
          .reverse()
          .sort(([, a], [, b]) => b.lastSeenAt.localeCompare(a.lastSeenAt))
          .slice(0, MAX_GROUP_SCOPES)
          .map(([scope]) => scope),
        sample: {
          at: latest.at,
          scope: latest.scope,
          cause: latest.cause,
          context: latest.context,
        },
      };
    });
  return {
    issues,
    accessLog: accessLog
      .reverse()
      .map(({ v: _v, type: _type, ...entry }) => entry),
    retainedSince,
  };
}
