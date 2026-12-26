import { describe, expect, it, vi } from 'vitest';

import type { ExtendedUIMessage } from '@/session/chat/message-types';
import { SessionInboxUrgency } from '@/session/inbox';
import { createInteraction, type RealtimeOutput } from '@/session/interaction';
import { makeDeps } from '@/shared-utilities/test-utils';

import { createRealtimeBridgeExt } from './realtime-bridge';

async function setup() {
  const interaction = createInteraction();
  const deps = makeDeps();
  const extension = createRealtimeBridgeExt(interaction).create(deps);
  await extension.onStart?.();
  const call = interaction.attach('call');
  const request = call.submit({
    eventId: 'task',
    intent: 'task',
    text: 'Find the destination',
  });
  const tool = extension.getTools?.({} as never).sendRealtimeUpdate;
  const execute = tool?.execute as (
    input: Omit<RealtimeOutput, 'eventId'>,
  ) => Promise<unknown>;
  const output = {
    callId: 'call',
    requestId: request.requestId,
    revision: 1,
    kind: 'result' as const,
    text: 'Found it',
    delivery: 'when-idle' as const,
  };
  return { interaction, deps, extension, call, request, execute, output };
}

describe('default-session realtime bridge extension', () => {
  it('ends only the referenced call and leaves authorized work pending', async () => {
    const { extension, call, interaction } = await setup();
    const end = extension.getTools!({} as never).endRealtimeCall!
      .execute as (input: { callId: string }) => Promise<unknown>;
    expect(await end({ callId: 'wrong' })).toEqual({ status: 'detached' });
    expect(interaction.activeCallId).toBe('call');
    expect(await end({ callId: 'call' })).toEqual({
      status: 'accepted',
    });
    await expect(call.closed).resolves.toBe('agent-ended-call');
    expect(interaction.requests()[0]?.state).toBe('accepted');
    expect(interaction.activeCallId).toBeUndefined();
    call.detach();
    interaction.attach('later');
    expect(await end({ callId: 'call' })).toEqual({ status: 'detached' });
    expect(interaction.activeCallId).toBe('later');
    await extension.onClose?.();
  });

  it('routes tasks and corrections without aborting generation; cancellation is explicit', async () => {
    const { deps, extension, call, request } = await setup();
    expect(deps.inbox.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        urgency: SessionInboxUrgency.Default,
        context: expect.objectContaining({
          metadata: expect.objectContaining({
            requestId: request.requestId,
            revision: 1,
          }),
        }),
      }),
    );
    call.submit({
      eventId: 'correction',
      intent: 'correction',
      requestId: request.requestId,
      revision: 1,
      text: 'Use the other destination',
    });
    expect(deps.inbox.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ urgency: SessionInboxUrgency.Default }),
    );
    call.submit({
      eventId: 'cancel',
      intent: 'cancel',
      requestId: request.requestId,
      revision: 2,
      text: 'Stop',
    });
    expect(deps.inbox.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ urgency: SessionInboxUrgency.Critical }),
    );
    await extension.onClose?.();
  });

  it('inspects requests and sends silent context without completing work or waking Chat', async () => {
    const { extension, call, deps, interaction, request } = await setup();
    const tools = extension.getTools!({} as never);
    const inspect = tools.getRealtimeState!
      .execute as (input: {}) => Promise<unknown>;
    const context = tools.sendRealtimeContext!.execute as (input: {
      callId: string;
      text: string;
    }) => Promise<unknown>;
    expect(await inspect({})).toMatchObject({
      activeCallId: 'call',
      requests: [
        expect.objectContaining({ requestId: request.requestId, revision: 1 }),
      ],
    });
    expect(await context({ callId: 'wrong', text: 'Wrong call' })).toEqual({
      status: 'detached',
    });
    expect(await context({ callId: 'call', text: 'Alex joined' })).toEqual({
      status: 'accepted',
    });
    const updates = call.updates[Symbol.asyncIterator]();
    const delivery = await updates.next();
    expect(delivery.value).toMatchObject({
      kind: 'context',
      delivery: 'silent',
      text: 'Alex joined',
    });
    expect(interaction.requests()[0]?.state).toBe('accepted');
    expect(interaction.requests()[0]?.revision).toBe(1);
    expect(deps.inbox.send).toHaveBeenCalledTimes(1);
    call.detach();
    expect(await context({ callId: 'call', text: 'Late context' })).toEqual({
      status: 'detached',
    });
    expect(await inspect({})).toMatchObject({ activeCallId: null });
    await extension.onClose?.();
    expect(await context({ callId: 'call', text: 'Closed' })).toEqual({
      status: 'unavailable',
    });
  });

  it.each([
    ['context', 'interrupt', 'silent'],
    ['progress', undefined, 'silent'],
    ['progress', 'when-idle', 'when-idle'],
    ['clarification', undefined, 'when-idle'],
    ['result', undefined, 'when-idle'],
  ] as const)(
    'uses safe delivery for %s with %s',
    async (kind, delivery, expected) => {
      const { extension, call, execute, output } = await setup();
      expect(
        await execute({ ...output, kind, delivery } as Omit<
          RealtimeOutput,
          'eventId'
        >),
      ).toEqual({ status: 'accepted' });
      expect(
        (await call.updates[Symbol.asyncIterator]().next()).value?.delivery,
      ).toBe(expected);
      await extension.onClose?.();
      call.detach();
    },
  );

  it('publishes results and reports detached delivery without cancelling work', async () => {
    const { extension, call, interaction, execute, output } = await setup();
    call.detach();
    expect(await execute(output)).toEqual({ status: 'detached' });
    expect(interaction.requests()[0]?.state).toBe('completed');
    await extension.onClose?.();
    expect(await execute(output)).toEqual({ status: 'unavailable' });
  });

  it('bounds replacement reconciliation while retaining every pending identity', async () => {
    const { interaction, call, extension } = await setup();
    for (let index = 0; index < 200; index++) {
      const request = call.submit({
        eventId: `large-${index}`,
        intent: 'task',
        text: 'x'.repeat(16_000),
      });
      call.submit({
        eventId: `cancel-${index}`,
        intent: 'cancel',
        requestId: request.requestId,
        revision: request.revision,
        text: 'Cancel',
      });
    }
    expect(interaction.requests()).toHaveLength(201);
    const deps = makeDeps();
    const replacement = createRealtimeBridgeExt(interaction).create(deps);
    await replacement.onStart?.();
    const serialized = JSON.stringify(vi.mocked(deps.inbox.send).mock.calls);
    expect(serialized.length).toBeLessThan(64_000);
    for (const request of interaction.requests())
      expect(serialized).toContain(request.requestId);
    await replacement.onClose?.();
    await extension.onClose?.();
  });

  it('fences replaced extensions and reconciles rather than replaying actions', async () => {
    const { interaction, extension, execute, output } = await setup();
    const deps = makeDeps();
    const replacement = createRealtimeBridgeExt(interaction).create(deps);
    await replacement.onStart?.();
    expect(deps.inbox.send).toHaveBeenCalledTimes(1);
    expect(await execute(output)).toEqual({ status: 'stale' });
    await extension.onClose?.();
    expect(interaction.activeCallId).toBe('call');
    await replacement.onClose?.();
  });

  it('lists only the newest unfinished requests in voice work state', async () => {
    const { extension, call } = await setup();
    const submitted = Array.from({ length: 30 }, (_, index) =>
      call.submit({
        eventId: `task-${index}`,
        intent: 'task',
        text: `Task ${index}`,
      }),
    );
    const context = await extension.getProvisionalStepContext?.(
      [],
      {} as never,
    );
    const part = context?.parts[0];
    const state =
      part?.type === 'data-context' && part.data.content[0]?.type === 'text'
        ? (JSON.parse(part.data.content[0].text) as {
            requests: { requestId: string }[];
          })
        : undefined;
    expect(state?.requests).toHaveLength(20);
    expect(state?.requests.at(-1)?.requestId).toBe(submitted.at(-1)?.requestId);
    await extension.onClose?.();
  });

  it('reminds Chat once per revision when it idles without answering the voice', async () => {
    const { deps, extension, call, request, execute, output } = await setup();
    const reminders = () =>
      vi
        .mocked(deps.inbox.send)
        .mock.calls.filter(
          ([event]) => event.context.metadata.kind === 'unanswered-voice-work',
        );
    extension.onIdle?.([]);
    expect(reminders()).toHaveLength(1);
    expect(JSON.stringify(reminders()[0]![0].context.content)).toContain(
      request.requestId,
    );
    extension.onIdle?.([]);
    expect(reminders()).toHaveLength(1);
    const revised = call.submit({
      eventId: 'correct',
      intent: 'correction',
      text: 'Find the hotel too',
      requestId: request.requestId,
      revision: 1,
    });
    extension.onIdle?.([]);
    expect(reminders()).toHaveLength(2);
    await execute({ ...output, revision: revised.revision, kind: 'progress' });
    const next = call.submit({ eventId: 'other', intent: 'task', text: 'x' });
    await execute({
      ...output,
      requestId: next.requestId,
      revision: next.revision,
    });
    extension.onIdle?.([]);
    expect(reminders()).toHaveLength(2);
    call.detach();
    extension.onIdle?.([]);
    expect(reminders()).toHaveLength(2);
    await extension.onClose?.();
  });

  it('reminds Chat when it idles after only a progress update', async () => {
    const { deps, extension, request, execute, output } = await setup();
    const reminders = () =>
      vi
        .mocked(deps.inbox.send)
        .mock.calls.filter(
          ([event]) => event.context.metadata.kind === 'unanswered-voice-work',
        );
    await execute({ ...output, kind: 'progress' });
    extension.onIdle?.([]);
    expect(reminders()).toHaveLength(1);
    expect(JSON.stringify(reminders()[0]![0].context.content)).toContain(
      `\\"requestId\\":\\"${request.requestId}\\",\\"revision\\":${request.revision},\\"state\\":\\"active\\"`,
    );
    await execute(output);
    extension.onIdle?.([]);
    expect(reminders()).toHaveLength(1);
    await extension.onClose?.();
  });

  it('keeps a freshly revised old request in voice work state', async () => {
    const { extension, call } = await setup();
    const submitted = Array.from({ length: 30 }, (_, index) =>
      call.submit({
        eventId: `task-${index}`,
        intent: 'task',
        text: `Task ${index}`,
      }),
    );
    const first = submitted[0]!;
    call.submit({
      eventId: 'correct-0',
      intent: 'correction',
      text: 'Task 0, revised',
      requestId: first.requestId,
      revision: first.revision,
    });
    const context = await extension.getProvisionalStepContext?.(
      [],
      {} as never,
    );
    const part = context?.parts[0];
    const state =
      part?.type === 'data-context' && part.data.content[0]?.type === 'text'
        ? (JSON.parse(part.data.content[0].text) as {
            requests: { requestId: string; revision: number }[];
          })
        : undefined;
    expect(state?.requests.at(-1)).toMatchObject({
      requestId: first.requestId,
      revision: 2,
    });
    await extension.onClose?.();
  });

  it('carries voice state in existing context envelopes without inventing restart work', async () => {
    const { extension } = await setup();
    const context = await extension.getProvisionalStepContext?.(
      [],
      {} as never,
    );
    const message: ExtendedUIMessage = {
      id: 'context',
      role: 'user',
      parts: context!.parts,
    };
    expect(extension.getCheckpointCarry?.([message])).toEqual(message.parts);
    expect(
      await extension.getProvisionalStepContext?.([message], {} as never),
    ).toEqual({ parts: [] });
    const fresh = createRealtimeBridgeExt(createInteraction()).create(
      makeDeps(),
    );
    await fresh.onStart?.();
    expect(
      await fresh.getProvisionalStepContext?.([message], {} as never),
    ).toEqual({ parts: [] });
    await fresh.onClose?.();
    await extension.onClose?.();
  });
});
