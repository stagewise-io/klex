import { describe, expect, it } from 'vitest';

import type { BotIssueRecord } from '@/bot-issues';

import { IssueLogSink } from './issue-log';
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
});
