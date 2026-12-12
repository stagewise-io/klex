import { describe, expect, it } from 'vitest';

import { ActiveToolCalls, type ToolActivityEvent } from './active-tool-calls';

describe('ActiveToolCalls activity', () => {
  it('reports tool and MCP starts and ends once each, closing leftover MCP calls on end', () => {
    const calls = new ActiveToolCalls();
    const events: ToolActivityEvent[] = [];
    calls.subscribe((event) => events.push(event));

    const handle = calls.start('call-1', 'runInSandbox');
    const endFirst = handle.startMcp({ namespace: 'linear', name: 'search' });
    handle.startMcp({ namespace: 'github', name: 'get_issue' });
    endFirst();
    endFirst();
    handle.end();
    handle.end();

    expect(events).toEqual([
      { type: 'tool-started', toolCallId: 'call-1', name: 'runInSandbox' },
      {
        type: 'mcp-started',
        toolCallId: 'call-1',
        namespace: 'linear',
        name: 'search',
      },
      {
        type: 'mcp-started',
        toolCallId: 'call-1',
        namespace: 'github',
        name: 'get_issue',
      },
      {
        type: 'mcp-ended',
        toolCallId: 'call-1',
        namespace: 'linear',
        name: 'search',
      },
      {
        type: 'mcp-ended',
        toolCallId: 'call-1',
        namespace: 'github',
        name: 'get_issue',
      },
      { type: 'tool-ended', toolCallId: 'call-1', name: 'runInSandbox' },
    ]);
    expect(calls.snapshot()).toEqual([]);
  });

  it('isolates tool execution from failing or removed listeners', () => {
    const calls = new ActiveToolCalls();
    const events: string[] = [];
    calls.subscribe(() => {
      throw new Error('observer failed');
    });
    const unsubscribe = calls.subscribe((event) => events.push(event.type));

    calls.start('call-1', 'createTodo').end();
    unsubscribe();
    calls.start('call-2', 'clearTodo').end();

    expect(events).toEqual(['tool-started', 'tool-ended']);
  });
});
