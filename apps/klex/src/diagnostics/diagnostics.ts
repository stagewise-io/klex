import { join } from 'node:path';

import type {
  DiagnosticLogEntry,
  ModuleLogger,
  RootLogger,
} from '@stagewise/logger';

import type { BotIssueSink } from '@/bot-issues';

import { readAccessGrant, resolveAccess, writeAccessGrant } from './access';
import { groupIssues, IssueLogSink } from './issue-log';
import { RotatingJsonlFile } from './rotating-jsonl';
import type {
  DebugLogQuery,
  DebugLogResult,
  DiagnosticLogLevel,
  Diagnostics,
  DiagnosticsAccessGrant,
  DiagnosticsAccessState,
  DiagnosticsReader,
  DiagnosticsRoute,
  IssueLogLine,
  IssuesQuery,
  IssuesResult,
} from './types';

export const DIAGNOSTICS_DIRECTORY = 'diagnostics';
export const DEBUG_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const ISSUE_LOG_MAX_BYTES = 1024 * 1024;
const DEBUG_LINE_MAX_BYTES = 256 * 1024;
const ISSUE_LINE_MAX_BYTES = 64 * 1024;

const LEVEL_RANK: Record<string, number> = {
  silly: 0,
  trace: 1,
  debug: 2,
  info: 3,
  warn: 4,
  error: 5,
  fatal: 6,
};

export class DiagnosticsAccessDisabledError extends Error {
  constructor() {
    super('Diagnostics access is off for this bot');
    this.name = 'DiagnosticsAccessDisabledError';
  }
}

export interface DiagnosticsDependencies {
  logging: RootLogger;
  dataDirectory: string;
  /** Managed (Cloud-hosted) bots default to access on. */
  managed: boolean;
  /** `disableDiagnosticsAccess` from config.json, read on every check. */
  disabledLocally: () => boolean;
  now?: () => Date;
  /** Overrides the rotation sizes, for tests. */
  limits?: { debugLogBytes?: number; issueLogBytes?: number };
}

class DiagnosticsModule implements Diagnostics {
  readonly issueSink: BotIssueSink;
  private readonly debugLog: RotatingJsonlFile;
  private readonly issueLog: RotatingJsonlFile;
  private readonly sink: IssueLogSink;
  private grant: DiagnosticsAccessGrant | null = null;
  private started = false;
  private closed = false;

  constructor(
    private readonly deps: Omit<DiagnosticsDependencies, 'logging'> & {
      logger: ModuleLogger;
    },
  ) {
    const directory = join(deps.dataDirectory, DIAGNOSTICS_DIRECTORY);
    // Never log from these handlers: the debug log would feed itself. One
    // warning per error code: during ENOSPC every retry fails, and each
    // warning is a synchronous stderr write.
    const warnedCodes = new Set<string>();
    const onError = (error: unknown) => {
      const code =
        error instanceof Error && 'code' in error
          ? String((error as NodeJS.ErrnoException).code)
          : 'UNKNOWN';
      if (warnedCodes.has(code)) return;
      warnedCodes.add(code);
      process.emitWarning(
        `Klex diagnostics log write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    };
    const droppedNotice = (count: number) => ({
      time: this.now().toISOString(),
      level: 'WARN',
      logger: 'diagnostics',
      message: 'Log entries dropped',
      fields: { count },
    });
    this.debugLog = new RotatingJsonlFile({
      path: join(directory, 'debug.jsonl'),
      maxBytes: deps.limits?.debugLogBytes ?? DEBUG_LOG_MAX_BYTES,
      maxLineBytes: Math.min(
        DEBUG_LINE_MAX_BYTES,
        deps.limits?.debugLogBytes ?? DEBUG_LOG_MAX_BYTES,
      ),
      oversized: (_entry, bytes) => ({
        time: this.now().toISOString(),
        level: 'WARN',
        logger: 'diagnostics',
        message: 'Log entry omitted: too large',
        fields: { bytes },
      }),
      droppedNotice,
      onError,
    });
    this.issueLog = new RotatingJsonlFile({
      path: join(directory, 'issues.jsonl'),
      maxBytes: deps.limits?.issueLogBytes ?? ISSUE_LOG_MAX_BYTES,
      maxLineBytes: Math.min(
        ISSUE_LINE_MAX_BYTES,
        deps.limits?.issueLogBytes ?? ISSUE_LOG_MAX_BYTES,
      ),
      oversized: (entry, bytes) => withoutDetail(entry as IssueLogLine, bytes),
      onError,
    });
    this.sink = new IssueLogSink(
      (line) => this.appendIssueLine(line),
      () => this.now(),
    );
    this.issueSink = this.sink;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.grant = await readAccessGrant(this.deps.dataDirectory);
  }

  async close(): Promise<void> {
    if (!this.started || this.closed) return;
    this.sink.flushAll();
    this.closed = true;
    await Promise.all([this.issueLog.close(), this.debugLog.close()]);
  }

  recordLog(entry: DiagnosticLogEntry): void {
    if (this.closed) return;
    this.debugLog.append(entry);
  }

  async getAccess(): Promise<DiagnosticsAccessState> {
    return resolveAccess({
      grant: this.grant,
      managed: this.deps.managed,
      disabledLocally: this.deps.disabledLocally(),
      now: this.now(),
    });
  }

  async setAccess(input: {
    enabled: boolean;
    expiresAt: string | null;
  }): Promise<DiagnosticsAccessState> {
    const grant: DiagnosticsAccessGrant = {
      enabled: input.enabled,
      expiresAt: input.enabled ? input.expiresAt : null,
      updatedAt: this.now().toISOString(),
    };
    await writeAccessGrant(this.deps.dataDirectory, grant);
    this.grant = grant;
    const state = await this.getAccess();
    this.deps.logger.info(
      {
        event: 'klex.diagnostics_access_changed',
        enabled: state.enabled,
        mode: state.mode,
        source: state.source,
        expiresAt: state.expiresAt,
      },
      'Diagnostics access changed',
    );
    return state;
  }

  async readIssues(
    reader: DiagnosticsReader,
    query: IssuesQuery,
  ): Promise<IssuesResult> {
    await this.authorizeRead(reader, 'issues');
    return this.issueLog.read((lines) => groupIssues(lines, query));
  }

  async readDebugLog(
    reader: DiagnosticsReader,
    query: DebugLogQuery,
  ): Promise<DebugLogResult> {
    await this.authorizeRead(reader, 'debug_log');
    return this.debugLog.read((lines) => windowDebugLog(lines, query));
  }

  /** Enforces the flag again and makes the audit entry durable before reading. */
  private async authorizeRead(
    reader: DiagnosticsReader,
    route: DiagnosticsRoute,
  ): Promise<void> {
    if (!(await this.getAccess()).enabled)
      throw new DiagnosticsAccessDisabledError();
    const audited = this.appendIssueLine({
      v: 1,
      type: 'diagnostics_access',
      at: this.now().toISOString(),
      adminId: reader.adminId,
      adminEmail: reader.adminEmail,
      reason: reader.reason,
      tokenId: reader.tokenId,
      route,
    });
    if (!audited)
      throw new Error('Diagnostics audit entry could not be recorded');
    await this.issueLog.flush();
    this.deps.logger.info(
      {
        event: 'klex.diagnostics_access',
        route,
        adminId: reader.adminId,
        tokenId: reader.tokenId,
      },
      'Diagnostics read by platform admin',
    );
  }

  private appendIssueLine(line: IssueLogLine): boolean {
    return !this.closed && this.issueLog.append(line);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

/** Keeps an oversized occurrence countable by dropping its cause and context. */
function withoutDetail(
  line: IssueLogLine,
  bytes: number,
): IssueLogLine | undefined {
  if (line.type !== 'bot_issue') return undefined;
  return { ...line, cause: [], context: {}, omittedBytes: bytes };
}

function levelRank(level: string): number {
  return LEVEL_RANK[level.toLowerCase()] ?? 0;
}

async function windowDebugLog(
  lines: AsyncIterable<string>,
  query: DebugLogQuery,
): Promise<DebugLogResult> {
  const from = query.from?.getTime() ?? Number.NEGATIVE_INFINITY;
  const to = query.to?.getTime() ?? Number.POSITIVE_INFINITY;
  const minimum = levelRank(query.minLevel satisfies DiagnosticLogLevel);
  const entries: DiagnosticLogEntry[] = [];
  let truncated = false;
  let retainedSince: string | null = null;
  for await (const line of lines) {
    let entry: DiagnosticLogEntry;
    try {
      entry = JSON.parse(line) as DiagnosticLogEntry;
    } catch {
      continue;
    }
    if (typeof entry?.time !== 'string' || typeof entry.level !== 'string')
      continue;
    retainedSince ??= entry.time;
    const time = Date.parse(entry.time);
    if (time < from || time > to || levelRank(entry.level) < minimum) continue;
    entries.push(entry);
    if (entries.length >= 2 * query.tail) {
      entries.splice(0, entries.length - query.tail);
      truncated = true;
    }
  }
  if (entries.length > query.tail) {
    entries.splice(0, entries.length - query.tail);
    truncated = true;
  }
  return { entries, truncated, retainedSince };
}

export function createDiagnostics(deps: DiagnosticsDependencies): Diagnostics {
  return new DiagnosticsModule({
    logger: deps.logging.child({
      name: 'diagnostics',
      bindings: { module: 'diagnostics' },
    }),
    dataDirectory: deps.dataDirectory,
    managed: deps.managed,
    disabledLocally: deps.disabledLocally,
    now: deps.now,
    limits: deps.limits,
  });
}
