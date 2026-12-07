import { describe, expect, it } from 'vitest';

import type { BotIssueRecord } from '@/bot-issues';

import { groupIssues, IssueLogSink } from './issue-log';
import type { IssueLogLine } from './types';

function issue(at: string): BotIssueRecord {
  return {
    fingerprint: 'f-1',
    kind: 'soul_failed',
    severity: 'degraded',
    component: 'soul',
    scope: 'soul',
    category: null,
    code: null,
    cause: [],
    context: {},
    count: 1,
    firstSeenAt: at,
    lastSeenAt: at,
    reopened: false,
  };
}

describe('IssueLogSink', () => {
  it('keeps the count of a dropped line for the next write', () => {
    const written: IssueLogLine[] = [];
    let accept = false;
    let now = new Date('2026-12-07T10:00:00Z');
    const sink = new IssueLogSink(
      (line) => {
        if (accept) written.push(line);
        return accept;
      },
      () => now,
    );
    sink.record(issue(now.toISOString()));
    now = new Date('2026-12-07T10:00:01Z');
    sink.record(issue(now.toISOString()));
    expect(written).toEqual([]);
    accept = true;
    now = new Date('2026-12-07T10:00:02Z');
    sink.record(issue(now.toISOString()));
    expect(written).toMatchObject([{ type: 'bot_issue', occurrences: 3 }]);
  });

  it('holds a count it could not flush on resolve and writes it later', () => {
    const written: IssueLogLine[] = [];
    let accept = true;
    const sink = new IssueLogSink(
      (line) => {
        if (accept) written.push(line);
        return accept;
      },
      () => new Date('2026-12-07T10:00:00Z'),
    );
    const record = issue('2026-12-07T10:00:00.000Z');
    sink.record(record);
    sink.record(record);
    accept = false;
    sink.resolve([record], '2026-12-07T10:00:01.000Z');
    accept = true;
    sink.flushAll();
    expect(written).toMatchObject([
      { type: 'bot_issue', occurrences: 1 },
      { type: 'bot_issue', occurrences: 1 },
    ]);
  });
});

async function* lines(values: unknown[]): AsyncIterable<string> {
  for (const value of values) yield JSON.stringify(value);
}

describe('groupIssues', () => {
  const line = (at: string, scope: string, occurrences = 1) => ({
    v: 1,
    type: 'bot_issue',
    at,
    fingerprint: 'f-1',
    kind: 'mcp_unavailable',
    severity: 'degraded',
    component: 'mcp',
    scope,
    category: null,
    code: null,
    cause: [],
    context: {},
    occurrences,
    reopened: false,
  });

  it('keeps the newest occurrence when held-back counts arrive late', async () => {
    const result = await groupIssues(
      lines([
        line('2026-12-07T10:00:00.000Z', 'mcp:a'),
        line('2026-12-07T10:05:00.000Z', 'mcp:b'),
        {
          v: 1,
          type: 'bot_issue_resolved',
          at: '2026-12-07T10:01:00.000Z',
          fingerprint: 'f-1',
          kind: 'mcp_unavailable',
          component: 'mcp',
          scope: 'mcp:a',
        },
        line('2026-12-07T10:00:30.000Z', 'mcp:a', 4),
      ]),
      { limit: 10 },
    );
    expect(result.issues).toMatchObject([
      {
        count: 6,
        firstSeenAt: '2026-12-07T10:00:00.000Z',
        lastSeenAt: '2026-12-07T10:05:00.000Z',
        sample: { scope: 'mcp:b' },
        scopes: ['mcp:b', 'mcp:a'],
        status: 'open',
      },
    ]);
    const since = await groupIssues(
      lines([
        line('2026-12-07T10:05:00.000Z', 'mcp:b'),
        line('2026-12-07T10:00:30.000Z', 'mcp:a'),
      ]),
      { since: new Date('2026-12-07T10:04:00.000Z'), limit: 10 },
    );
    expect(since.issues).toHaveLength(1);
  });

  it('does not reopen a scope for counts seen before its resolution', async () => {
    const result = await groupIssues(
      lines([
        line('2026-12-07T10:00:00.000Z', 'mcp:a'),
        {
          v: 1,
          type: 'bot_issue_resolved',
          at: '2026-12-07T10:01:00.000Z',
          fingerprint: 'f-1',
          kind: 'mcp_unavailable',
          component: 'mcp',
          scope: 'mcp:a',
        },
        line('2026-12-07T10:00:30.000Z', 'mcp:a', 3),
      ]),
      { limit: 10 },
    );
    expect(result.issues).toMatchObject([{ count: 4, status: 'resolved' }]);
  });
});
