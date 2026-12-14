import { describe, expect, it, vi } from 'vitest';

import { createLogger } from '@stagewise/logger';

import { buildBotIssue, createBotIssues } from './bot-issues';
import type { BotIssueReport, BotIssueSink } from './types';

function providerError(message: string): Error {
  const cause = Object.assign(new Error(message), {
    name: 'AI_APICallError',
    statusCode: 401,
  });
  return Object.assign(new Error('Failed after 3 attempts', { cause }), {
    name: 'AI_RetryError',
  });
}

const turnFailure = (error: unknown): BotIssueReport => ({
  kind: 'turn_failed',
  severity: 'degraded',
  component: 'generation',
  scope: 'session:default:main',
  category: 'auth',
  error,
  context: { sessionKind: 'default', consecutiveFailures: 2 },
});

function capturedLogs() {
  const records: Record<string, unknown>[] = [];
  const logging = createLogger({
    name: 'test',
    console: false,
    capture: (entry) => {
      const name = entry.fields?.['event.name'];
      if (name === 'klex.bot_issue' || name === 'klex.bot_issue_resolved')
        records.push(entry.fields ?? {});
    },
  });
  return { logging, records };
}

describe('bot issues', () => {
  it('fingerprints the same failure identically regardless of its message', () => {
    const at = new Date('2026-12-07T10:00:00Z');
    const a = buildBotIssue(
      turnFailure(providerError('key sk-aaaaaaaaaaaaaaaaaaaa')),
      at,
    );
    const b = buildBotIssue(turnFailure(providerError('different text')), at);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.cause.at(-1)).toMatchObject({
      type: 'AI_APICallError',
      statusCode: 401,
    });
    expect(a.cause[0]?.frames[0]).toMatch(/bot-issues\.test\.ts:\d+:\d+\)$/);
    expect(JSON.stringify(a)).not.toContain('sk-aaaaaaaaaaaaaaaaaaaa');
  });

  it('counts occurrences, rate-limits logs and records a metric each time', () => {
    const { logging, records } = capturedLogs();
    const recordBotIssue = vi.fn();
    let now = new Date('2026-12-07T10:00:00Z');
    const issues = createBotIssues({
      logging,
      metrics: { recordBotIssue },
      exportMessages: () => false,
      now: () => now,
    });
    issues.report(turnFailure(providerError('rejected')));
    now = new Date('2026-12-07T10:00:10Z');
    issues.report(turnFailure(providerError('rejected')));
    now = new Date('2026-12-07T10:01:10Z');
    issues.report(turnFailure(providerError('rejected')));
    expect(recordBotIssue).toHaveBeenCalledTimes(3);
    expect(records.map((record) => record['klex.issue.count'])).toEqual([1, 3]);
    expect(records[0]?.['klex.issue.kind']).toBe('turn_failed');
    expect(records[0]?.['klex.issue.root_cause_type']).toBe('AI_APICallError');
    expect(String(records[0]?.['klex.issue.cause'])).not.toContain('rejected');
    expect(records[0]?.['klex.issue.root_cause_message']).toBeUndefined();
  });

  it('drops session identifiers and free-text reasons unless details are allowed', () => {
    const report = {
      ...turnFailure(new Error('x')),
      context: {
        sessionKind: 'default',
        sessionName: 'main',
        sessionInstanceId: 'abc',
        failureReason: 'model error: echoed user text',
        terminationReason: 'model error: echoed user text',
      },
    };
    const basic = capturedLogs();
    createBotIssues({
      logging: basic.logging,
      exportMessages: () => false,
    }).report(report);
    expect(
      JSON.parse(String(basic.records[0]?.['klex.issue.context'])),
    ).toEqual({
      sessionKind: 'default',
    });
    const managed = capturedLogs();
    createBotIssues({
      logging: managed.logging,
      exportMessages: () => true,
    }).report(report);
    expect(
      JSON.parse(String(managed.records[0]?.['klex.issue.context'])),
    ).toMatchObject({
      sessionName: 'main',
      sessionInstanceId: 'abc',
      failureReason: 'model error: echoed user text',
    });
  });

  it('exports the scrubbed root cause message when allowed', () => {
    const { logging, records } = capturedLogs();
    const issues = createBotIssues({ logging, exportMessages: () => true });
    issues.report(
      turnFailure(providerError('invalid key Bearer abc.def.ghi rejected')),
    );
    expect(records[0]?.['klex.issue.root_cause_message']).toBe(
      'invalid key Bearer [REDACTED] rejected',
    );
  });

  it('exports the provider error envelope, with its message only when allowed', () => {
    const rejected = Object.assign(new Error("Invalid 'input[57].arguments'"), {
      name: 'AI_APICallError',
      statusCode: 400,
      data: {
        error: {
          message:
            "Invalid 'input[57].arguments': the full provider text, key sk-abcdefghijklmnopqrstuvwx",
          type: 'invalid_request_error',
          code: 'invalid_value',
          param: 'input[57].arguments',
        },
      },
    });
    const basic = capturedLogs();
    createBotIssues({
      logging: basic.logging,
      exportMessages: () => false,
    }).report(turnFailure(rejected));
    expect(
      JSON.parse(String(basic.records[0]?.['klex.issue.provider_error'])),
    ).toEqual({
      statusCode: 400,
      code: 'invalid_value',
      type: 'invalid_request_error',
      param: 'input[57].arguments',
    });
    const managed = capturedLogs();
    createBotIssues({
      logging: managed.logging,
      exportMessages: () => true,
    }).report(turnFailure(rejected));
    const exported = JSON.parse(
      String(managed.records[0]?.['klex.issue.provider_error']),
    ) as { message: string };
    expect(exported.message).toContain('the full provider text');
    expect(exported.message).not.toContain('sk-abcdefghijklmnopqrstuvwx');
  });

  it('resolves by scope and logs a reopened issue immediately', () => {
    const { logging, records } = capturedLogs();
    const sink: BotIssueSink = { record: vi.fn(), resolve: vi.fn() };
    let now = new Date('2026-12-07T10:00:00Z');
    const issues = createBotIssues({
      logging,
      exportMessages: () => false,
      sinks: [sink],
      now: () => now,
    });
    issues.report(turnFailure(providerError('x')));
    now = new Date('2026-12-07T10:00:05Z');
    issues.resolve('session:default:main');
    issues.resolve('session:default:main');
    now = new Date('2026-12-07T10:00:06Z');
    issues.report(turnFailure(providerError('x')));
    expect(records.map((record) => record['event.name'])).toEqual([
      'klex.bot_issue',
      'klex.bot_issue_resolved',
      'klex.bot_issue',
    ]);
    expect(records[2]?.['klex.issue.reopened']).toBe(true);
    expect(sink.record).toHaveBeenCalledTimes(2);
    expect(sink.resolve).toHaveBeenCalledTimes(1);
  });

  it('tracks the same fingerprint separately per scope', () => {
    const { logging, records } = capturedLogs();
    const issues = createBotIssues({ logging, exportMessages: () => false });
    const failure = providerError('x');
    issues.report({ ...turnFailure(failure), scope: 'session:a' });
    issues.report({ ...turnFailure(failure), scope: 'session:b' });
    issues.resolve('session:a');
    issues.report({ ...turnFailure(failure), scope: 'session:b' });
    expect(
      records.map((record) => [
        record['event.name'],
        record['klex.issue.count'],
      ]),
    ).toEqual([
      ['klex.bot_issue', 1],
      ['klex.bot_issue', 1],
      ['klex.bot_issue_resolved', undefined],
    ]);
  });

  it('describes a detail-only report', () => {
    const issue = buildBotIssue(
      {
        kind: 'compaction_failed',
        severity: 'degraded',
        component: 'context-compaction',
        detail: 'model-a: overloaded; model-b: password=hunter2',
      },
      new Date(),
    );
    expect(issue.cause).toEqual([
      {
        type: 'compaction_failed',
        message: 'model-a: overloaded; model-b: [REDACTED]',
        frames: [],
      },
    ]);
  });

  it('keeps a long cause chain valid JSON within the attribute cap', () => {
    const { logging, records } = capturedLogs();
    let error: unknown = Object.assign(new Error('é'.repeat(2_000)), {
      name: 'RootError',
    });
    for (let depth = 0; depth < 4; depth++)
      error = new Error('x'.repeat(2_000), { cause: error });
    createBotIssues({ logging, exportMessages: () => true }).report(
      turnFailure(error),
    );
    const raw = String(records[0]?.['klex.issue.cause']);
    expect(raw.length).toBeLessThanOrEqual(8_192);
    const cause = JSON.parse(raw) as { type: string }[];
    expect(cause.at(-1)?.type).toBe('RootError');
  });

  it('never throws from report', () => {
    const { logging } = capturedLogs();
    const issues = createBotIssues({
      logging,
      metrics: {
        recordBotIssue: () => {
          throw new Error('metrics down');
        },
      },
      exportMessages: () => false,
    });
    expect(() => issues.report(turnFailure(new Error('x')))).not.toThrow();
  });

  it('never throws from resolve', () => {
    const { logging } = capturedLogs();
    const sink: BotIssueSink = {
      record: () => undefined,
      resolve: () => {
        throw new Error('sink down');
      },
    };
    const issues = createBotIssues({
      logging,
      exportMessages: () => false,
      sinks: [sink],
    });
    issues.report(turnFailure(new Error('x')));
    expect(() => issues.resolve('session:default:main')).not.toThrow();
  });
});
