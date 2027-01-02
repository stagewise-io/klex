import { describe, expect, it, vi } from 'vitest';

import { createInteraction, type RealtimeOutput } from './interaction';

function setup(capacity = 8) {
  const bridge = createInteraction({ capacity });
  const accept = vi.fn();
  const endpoint = bridge.registerEndpoint(accept);
  const call = bridge.attach('call');
  const request = call.submit({
    eventId: 'task',
    intent: 'task',
    text: 'Do work',
  });
  const output: RealtimeOutput = {
    callId: 'call',
    requestId: request.requestId,
    revision: 1,
    eventId: 'output',
    kind: 'result',
    text: 'Done',
    delivery: 'when-idle',
  };
  return { bridge, accept, endpoint, call, request, output };
}

describe('interaction bridge', () => {
  it('reclaims execution capacity after completed requests in the same call', async () => {
    const { bridge, call, endpoint, output } = setup(1);
    const updates = call.updates[Symbol.asyncIterator]();
    expect(endpoint.publish(output)).toBe('accepted');
    const delivered = (await updates.next()).value!;
    const next = call.submit({
      eventId: 'next',
      intent: 'task',
      text: 'Next task',
    });
    expect(next.requestId).not.toBe(output.requestId);
    expect(
      bridge.requests().filter((request) => request.state === 'accepted'),
    ).toHaveLength(1);
    expect(call.isCurrent(delivered)).toBe(true);
  });

  it('admits only one call and deduplicates requests', () => {
    const { bridge, call, request, accept } = setup();
    expect(() => bridge.attach('other')).toThrow();
    expect(
      call.submit({ eventId: 'task', intent: 'task', text: 'Do work' }),
    ).toEqual(request);
    expect(accept).toHaveBeenCalledTimes(1);
    const second = call.submit({
      eventId: 'second',
      intent: 'task',
      text: 'Other work',
    });
    expect(second.requestId).not.toBe(request.requestId);
    expect(second).toMatchObject({ revision: 1, intent: 'task' });
    expect(bridge.requests().map((item) => item.requestId)).toEqual([
      request.requestId,
      second.requestId,
    ]);
  });

  it('folds task speech into an open clarification', () => {
    const { call, endpoint, request, output } = setup();
    endpoint.publish({ ...output, kind: 'clarification', text: 'Which day?' });
    expect(
      call.submit({ eventId: 'answer', intent: 'task', text: 'Thursday' }),
    ).toMatchObject({
      requestId: request.requestId,
      revision: 2,
      intent: 'correction',
    });
  });

  it('keeps a request open when its result overflows the delivery queue', () => {
    const { bridge, endpoint, output } = setup(1);
    expect(endpoint.publish({ ...output, kind: 'progress' })).toBe('accepted');
    expect(
      endpoint.publish({ ...output, eventId: 'result', kind: 'result' }),
    ).toBe('overflow');
    expect(bridge.requests()[0]?.state).toBe('active');
  });

  it('keeps an open clarification through progress and context updates', () => {
    const { bridge, call, endpoint, request, output } = setup();
    endpoint.publish({ ...output, kind: 'clarification', text: 'Which day?' });
    expect(
      endpoint.publish({ ...output, eventId: 'progress', kind: 'progress' }),
    ).toBe('accepted');
    expect(
      endpoint.publish({ ...output, eventId: 'context', kind: 'context' }),
    ).toBe('accepted');
    expect(bridge.requests()[0]?.state).toBe('waiting-for-clarification');
    expect(
      call.submit({ eventId: 'answer', intent: 'task', text: 'Thursday' }),
    ).toMatchObject({ requestId: request.requestId, intent: 'correction' });
  });

  it('accepts the revision a voice model expects to create, but not an older one', () => {
    const { call, request } = setup();
    const ahead = call.submit({
      eventId: 'ahead',
      intent: 'correction',
      requestId: request.requestId,
      revision: 2,
      text: 'Porto instead',
    });
    expect(ahead).toMatchObject({ requestId: request.requestId, revision: 2 });
    expect(() =>
      call.submit({
        eventId: 'stale',
        intent: 'correction',
        requestId: request.requestId,
        revision: 1,
        text: 'Lisbon again',
      }),
    ).toThrow('current request revision');
    expect(() =>
      call.submit({
        eventId: 'far',
        intent: 'cancel',
        requestId: request.requestId,
        revision: 4,
        text: 'Stop',
      }),
    ).toThrow('current request revision');
  });

  it('folds a task naming a live request into it and starts new work for a finished one', () => {
    const { call, endpoint, request, output } = setup();
    expect(
      call.submit({
        eventId: 'hotels',
        intent: 'task',
        requestId: request.requestId,
        revision: 1,
        text: 'Also look for hotels',
      }),
    ).toMatchObject({
      requestId: request.requestId,
      revision: 2,
      intent: 'correction',
    });
    endpoint.publish({ ...output, revision: 2, kind: 'result' });
    const fresh = call.submit({
      eventId: 'car',
      intent: 'task',
      requestId: request.requestId,
      text: 'And a rental car',
    });
    expect(fresh.requestId).not.toBe(request.requestId);
    expect(fresh).toMatchObject({ revision: 1, intent: 'task' });
  });

  it('does not let unfinished work from ended calls block later calls', () => {
    const bridge = createInteraction({ capacity: 1 });
    bridge.registerEndpoint(vi.fn());
    const first = bridge.attach('first');
    first.submit({ eventId: 'task', intent: 'task', text: 'Book a table' });
    expect(() =>
      first.submit({ eventId: 'more', intent: 'task', text: 'And a taxi' }),
    ).toThrow('Request capacity reached');
    first.detach();
    expect(
      bridge
        .attach('second')
        .submit({ eventId: 'task', intent: 'task', text: 'What time is it?' }),
    ).toMatchObject({ callId: 'second', intent: 'task' });
  });

  it('rejects stale results and drops queued output after corrections', async () => {
    const { call, endpoint, request, output } = setup();
    endpoint.publish({ ...output, kind: 'progress' });
    const revised = call.submit({
      eventId: 'correction',
      intent: 'correction',
      requestId: request.requestId,
      revision: 1,
      text: 'Use another destination',
    });
    expect(revised.revision).toBe(2);
    expect(endpoint.publish(output)).toBe('stale');
    endpoint.publish({ ...output, eventId: 'new', revision: 2 });
    expect(
      (await call.updates[Symbol.asyncIterator]().next()).value?.revision,
    ).toBe(2);
  });

  it('detaches delivery without cancelling accepted work or leaking into a new call', () => {
    const { bridge, call, endpoint, output } = setup();
    call.detach();
    bridge.attach('next-call');
    expect(endpoint.publish(output)).toBe('detached');
    expect(bridge.requests()[0]?.state).toBe('completed');
  });

  it('fences replaced endpoints', () => {
    const { bridge, endpoint, output } = setup();
    bridge.registerEndpoint(vi.fn());
    expect(endpoint.publish(output)).toBe('stale');
    endpoint.close();
    expect(bridge.activeCallId).toBe('call');
  });

  it('reports overflow rather than discarding terminal updates silently', async () => {
    const { call, endpoint, output } = setup(1);
    endpoint.publish({
      ...output,
      requestId: undefined,
      revision: undefined,
      kind: 'context',
    });
    expect(endpoint.publish({ ...output, eventId: 'terminal' })).toBe(
      'overflow',
    );
    await expect(call.closed).resolves.toBe('delivery-overflow');
  });

  it('stops deliveries on hangup or overflow but holds the call until detach', async () => {
    for (const stop of ['end-call', 'overflow', 'consumer-closed'] as const) {
      const { bridge, call, endpoint, output } = setup(1);
      const updates = call.updates[Symbol.asyncIterator]();
      if (stop === 'end-call')
        expect(endpoint.endCall('call')).toBe('accepted');
      else if (stop === 'overflow') {
        endpoint.publish({ ...output, kind: 'progress' });
        endpoint.publish({ ...output, eventId: 'result', kind: 'result' });
      } else await updates.return?.();
      await expect(call.closed).resolves.toBe(
        stop === 'end-call'
          ? 'agent-ended-call'
          : stop === 'overflow'
            ? 'delivery-overflow'
            : 'consumer-closed',
      );
      expect(bridge.activeCallId).toBeUndefined();
      expect(endpoint.endCall('call')).toBe('detached');
      expect(endpoint.publish({ ...output, eventId: 'late' })).toBe('detached');
      expect(() =>
        call.submit({ eventId: 'late', intent: 'task', text: 'More' }),
      ).toThrow('detached');
      await expect(updates.next()).resolves.toMatchObject({ done: true });
      expect(() => bridge.attach('next')).toThrow('already active');
      call.detach();
      expect(bridge.attach('next').id).toBe('next');
    }
  });

  it('prioritizes cancellation without accepting obsolete success', () => {
    const { call, request, endpoint, output } = setup();
    call.submit({
      eventId: 'cancel',
      intent: 'cancel',
      text: 'Stop',
      requestId: request.requestId,
      revision: 1,
    });
    expect(endpoint.publish({ ...output, revision: 2 })).toBe('stale');
    expect(
      endpoint.publish({ ...output, revision: 2, kind: 'cancelled' }),
    ).toBe('accepted');
  });
});

describe('interaction tool activity', () => {
  const mcp = (type: 'mcp-started' | 'mcp-ended', toolCallId = 'call') =>
    ({ type, toolCallId, namespace: 'linear', name: 'search' }) as const;

  it('replays MCP calls already running to a call that subscribes late', () => {
    const interaction = createInteraction();
    interaction.reportToolActivity(mcp('mcp-started'));
    interaction.reportToolActivity(mcp('mcp-started'));
    interaction.reportToolActivity(mcp('mcp-started', 'finished'));
    interaction.reportToolActivity(mcp('mcp-ended', 'finished'));
    interaction.reportToolActivity(mcp('mcp-ended', 'never-started'));
    interaction.reportToolActivity({
      type: 'tool-started',
      toolCallId: 'todo',
      name: 'createTodo',
    });

    const events: unknown[] = [];
    interaction.onToolActivity((event) => events.push(event));

    expect(events).toEqual([mcp('mcp-started'), mcp('mcp-started')]);
  });

  it('ends relayed MCP calls when the session resets, so later calls do not type forever', () => {
    const interaction = createInteraction();
    const events: unknown[] = [];
    interaction.onToolActivity((event) => events.push(event));
    interaction.reportToolActivity(mcp('mcp-started'));

    interaction.resetToolActivity();
    interaction.resetToolActivity();
    const late: unknown[] = [];
    interaction.onToolActivity((event) => late.push(event));

    expect(events).toEqual([mcp('mcp-started'), mcp('mcp-ended')]);
    expect(late).toEqual([]);
  });
});
