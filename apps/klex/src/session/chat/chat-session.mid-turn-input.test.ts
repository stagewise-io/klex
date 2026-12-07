import { describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { Config } from '@/config';
import type { IntrospectionScope } from '@/introspection';
import { SessionInboxUrgency } from '@/session/inbox';
import type { SessionHistory, SessionHistoryRecorder } from '@/session-history';

import { createChatSession } from './chat-session';
import {
  createDataPart,
  type ExtensionDeps,
  type ExtensionFactory,
  type GenerateTextArgs,
} from './extensions/extension-api';
import { wrapMemoryResult } from './extensions/memory/retrieval/memory-result';
import type { ExtendedUIMessage } from './message-types';
import type { createTurn as createTurnType, Turn, TurnResult } from './turn';

const { createTurn } = vi.hoisted(() => ({ createTurn: vi.fn() }));

vi.mock('./turn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./turn')>()),
  createTurn,
}));

const logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  trace: vi.fn(),
  warn: vi.fn(),
};

function createScope(path: string[] = []): IntrospectionScope {
  return {
    path,
    introspect: vi.fn(),
    child: vi.fn((id: string) => createScope([...path, id])),
    removeChild: vi.fn(),
  };
}

const success: TurnResult = {
  fatalError: false,
  fatalErrorReason: null,
  completeFailure: false,
  requestRejected: false,
  stopReason: 'completed',
  stepCount: 1,
  usage: null,
};

function fakeTurn(run: () => void): Turn {
  return {
    run: vi.fn(async () => {
      run();
      return success;
    }),
    abortGeneration: vi.fn(),
    abortTools: vi.fn(),
  } as unknown as Turn;
}

const leaseRequest = () => ({
  mode: 'realtime' as const,
  externalSessionId: 'test-call',
  namespace: 'test',
  signal: new AbortController().signal,
  model: { modelId: 'test', contextSize: 32_000, inputCapabilities: {} },
});

describe('ChatSession mid-turn input', () => {
  it.each(
    ['completed', 'rejected', 'step_cap_reached'].flatMap((ending) =>
      [
        'consumed',
        'unconsumed',
        'during-success',
        'during-skip',
        'after-turn',
      ].map((arrival) => ({ ending, arrival })),
    ),
  )(
    '$ending with $arrival input retries only unseen input',
    async ({ ending, arrival }) => {
      const session = createChatSession({
        logging: { child: () => logger } as unknown as RootLogger,
        config: {
          get: () => ({
            officialName: '  Knuth  ',
            modelSelection: { chat: ['test:model'] },
          }),
        } as unknown as Config,
        modelResolver: { resolveModelInfo: () => undefined } as never,
        dataDirectory: '/tmp/klex-chat-session-watermark-test',
        mcp: null,
        extensionFactories: [],
        introspectionScope: createScope(),
        sessionContext: { kind: 'default', name: 'main', sessionId: 'default' },
        basePrompt: 'You are Klex.',
      });
      await session.start();
      const send = (id: string) =>
        session.inbox.sendMessage(
          {
            id,
            role: 'user',
            parts: [{ type: 'text', text: id }],
          } as ExtendedUIMessage,
          SessionInboxUrgency.Default,
        );
      createTurn
        .mockImplementationOnce(
          (turnDeps: Parameters<typeof createTurnType>[0]) =>
            ({
              ...fakeTurn(() => undefined),
              run: async () => {
                const first = turnDeps.beginStepInputWindow?.();
                send('input-1');
                expect(turnDeps.messages.some((m) => m.id === 'input-1')).toBe(
                  false,
                );
                turnDeps.flushPendingImmediate?.();
                first?.();
                expect(turnDeps.messages.some((m) => m.id === 'input-1')).toBe(
                  true,
                );
                const second = turnDeps.beginStepInputWindow?.();
                if (arrival === 'during-success') send('input-2');
                turnDeps.flushPendingImmediate?.();
                if (arrival !== 'unconsumed') second?.();
                // A skipped final step must not consume its snapshot.
                turnDeps.beginStepInputWindow?.();
                if (arrival === 'during-skip') send('input-2');
                turnDeps.flushPendingImmediate?.();
                if (arrival === 'after-turn') send('input-2');
                return {
                  ...success,
                  completeFailure: ending === 'rejected',
                  requestRejected: ending === 'rejected',
                  stopReason:
                    ending === 'step_cap_reached'
                      ? 'step_cap_reached'
                      : 'completed',
                };
              },
            }) as Turn,
        )
        .mockImplementationOnce(() => fakeTurn(() => undefined));

      try {
        send('start');
        await expect(session.waitForIdle(1_000)).resolves.toBe(true);
        const retry = arrival !== 'consumed';
        expect(createTurn).toHaveBeenCalledTimes(retry ? 2 : 1);
        if (retry)
          expect(createTurn.mock.calls[1]?.[0]).toMatchObject({
            forceCheck: true,
          });
      } finally {
        await session.close();
        createTurn.mockReset();
      }
    },
  );

  function createWatermarkSession(
    sessionHistory?: SessionHistory,
    extensionFactories: ExtensionFactory[] = [],
  ) {
    const session = createChatSession({
      logging: { child: () => logger } as unknown as RootLogger,
      config: {
        get: () => ({
          officialName: '  Knuth  ',
          modelSelection: { chat: ['test:model'] },
        }),
      } as unknown as Config,
      modelResolver: { resolveModelInfo: () => undefined } as never,
      dataDirectory: '/tmp/klex-chat-session-watermark-test',
      mcp: null,
      extensionFactories,
      introspectionScope: createScope(),
      sessionContext: { kind: 'default', name: 'main', sessionId: 'default' },
      basePrompt: 'You are Klex.',
      ...(sessionHistory && { sessionHistory }),
    });
    const send = (id: string) =>
      session.inbox.sendMessage(
        {
          id,
          role: 'user',
          parts: [{ type: 'text', text: id }],
        } as ExtendedUIMessage,
        SessionInboxUrgency.Default,
      );
    return { session, send };
  }

  it('records passive voice observations without waking or retrying the model', async () => {
    const { session, send } = createWatermarkSession();
    await session.start();
    session.recordRealtimeObservation({
      id: 'idle-observation',
      role: 'user',
      parts: [{ type: 'text', text: 'Passive speech' }],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createTurn).not.toHaveBeenCalled();
    createTurn.mockImplementationOnce(
      (deps: Parameters<typeof createTurnType>[0]) =>
        ({
          ...fakeTurn(() => undefined),
          run: async () => {
            const consumed = deps.beginStepInputWindow?.();
            session.recordRealtimeObservation({
              id: 'busy-observation',
              role: 'user',
              parts: [{ type: 'text', text: 'Spoken echo' }],
            });
            expect(
              session
                .getMessages()
                .some((message) => message.id === 'busy-observation'),
            ).toBe(false);
            deps.flushPendingImmediate?.();
            consumed?.();
            return success;
          },
        }) as Turn,
    );
    try {
      send('action');
      await expect(session.waitForIdle(1_000)).resolves.toBe(true);
      expect(createTurn).toHaveBeenCalledTimes(1);
      expect(session.getMessages().map((message) => message.id)).toContain(
        'busy-observation',
      );
    } finally {
      await session.close();
      createTurn.mockReset();
    }
  });

  it('prepares an isolated voice snapshot while new work arrives', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const annotate = vi.fn(async () => []);
    const transform = vi.fn();
    const collectTools = vi.fn(() => ({}));
    const { session, send } = createWatermarkSession(undefined, [
      {
        identifier: 'test/voice-snapshot',
        create: () => ({
          getSystemPromptPart: () =>
            '<soul>Test identity</soul>\nPrivate execution instructions',
          prepareHistoryAnnotations: annotate,
          historyTransformer: transform,
          getTools: collectTools,
          prepareHistoryPresentation: async (history) => {
            started();
            await gate;
            const first = history[0]?.parts[0];
            if (first?.type === 'text') first.text = 'Presented voice evidence';
            return { history };
          },
        }),
      },
    ]);
    const briefing = vi
      .spyOn(
        session as unknown as {
          generateTextForExtension(args: GenerateTextArgs): Promise<unknown>;
        },
        'generateTextForExtension',
      )
      .mockResolvedValue({
        success: true,
        usage: {},
        text: '',
        output: {
          briefing:
            'Briefed situation, not raw history. Caller prefers German.',
          startupUserGreeting: 'Hallo',
        },
      });
    await session.start();
    session.recordRealtimeObservation({
      id: 'snapshot',
      role: 'user',
      parts: [{ type: 'text', text: 'Original evidence' }],
    });
    let watermark = 7;
    const preparing = session.prepareRealtimeContext(
      leaseRequest(),
      () => watermark,
    );
    await entered;
    createTurn.mockImplementationOnce(
      (deps: Parameters<typeof createTurnType>[0]) => cleanStepTurn(deps),
    );
    try {
      watermark = 8;
      send('arrived-during-presentation');
      await expect(session.waitForIdle(1_000)).resolves.toBe(true);
      release();
      const prepared = await preparing;
      expect(prepared.context.updateWatermark).toBe(7);
      expect(prepared.context.tools).toEqual([]);
      expect(prepared.context.instructions).toContain(
        '<soul>Test identity</soul>',
      );
      expect(prepared.context.instructions).not.toContain(
        'Private execution instructions',
      );
      expect(briefing).toHaveBeenCalledWith(
        expect.objectContaining({
          modelIds: ['test:model'],
          maxOutputTokens: 1_400,
        }),
      );
      expect(JSON.stringify(briefing.mock.calls[0]?.[0].messages)).toContain(
        'Presented voice evidence',
      );
      expect(briefing.mock.calls[0]?.[0].tools).toBeUndefined();
      expect(prepared.context.instructions).toContain(
        'Briefed situation, not raw history',
      );
      expect(prepared.context.startupUserGreeting).toBe('Hallo');
      expect(JSON.stringify(prepared.context.messages)).not.toContain(
        'Briefed situation',
      );
      expect(JSON.stringify(session.getMessages())).not.toContain(
        'startupUserGreeting',
      );
      expect(JSON.stringify(prepared.context.messages)).not.toContain(
        'Presented voice evidence',
      );
      expect(JSON.stringify(prepared.context.messages)).not.toContain(
        'arrived-during-presentation',
      );
      expect(session.getMessages()[0]?.parts[0]).toEqual({
        type: 'text',
        text: 'Original evidence',
      });
      expect(annotate).toHaveBeenCalledOnce();
      expect(transform).not.toHaveBeenCalled();
      expect(collectTools).not.toHaveBeenCalled();
    } finally {
      release();
      await session.close();
      createTurn.mockReset();
    }
  });

  it('bounds voice history and excludes reasoning and raw tool payloads', async () => {
    const { session } = createWatermarkSession(undefined, [
      {
        identifier: 'test/briefing',
        create: () => ({
          getSystemPromptPart: () => '<soul>Test identity</soul>',
        }),
      },
    ]);
    const generate = vi
      .spyOn(
        session as unknown as {
          generateTextForExtension(args: GenerateTextArgs): Promise<unknown>;
        },
        'generateTextForExtension',
      )
      .mockResolvedValue({
        success: true,
        output: { briefing: 'Current situation', startupUserGreeting: 'Hi' },
        usage: {},
      });
    await session.start();
    try {
      for (let i = 0; i < 30; i++)
        session.recordRealtimeObservation({
          id: `voice-history-${i}`,
          role: 'assistant',
          parts: [
            { type: 'text', text: `Recent update ${i}: ${'x'.repeat(500)}` },
            { type: 'reasoning', text: 'PRIVATE_REASONING' },
            {
              type: 'dynamic-tool',
              toolCallId: `tool-${i}`,
              toolName: 'inspect',
              state: 'output-available',
              input: { value: 'RAW_INPUT' },
              output: { value: 'RAW_OUTPUT' },
            },
          ],
        });
      await session.prepareRealtimeContext(leaseRequest());
      const evidence = String(
        generate.mock.calls[0]?.[0].messages?.[0]?.content,
      );
      const history = evidence.split(
        '## Recent history (before this new call)\n',
      )[1];
      expect(history?.length).toBeLessThanOrEqual(5_000);
      expect(evidence).toContain('Knuth');
      const prepared = await session.prepareRealtimeContext(leaseRequest());
      expect(prepared.context.instructions).toContain('## Your name\n\nKnuth');
      expect(evidence).toContain('Recent update 29');
      expect(evidence).toContain('inspect');
      expect(evidence).not.toMatch(/PRIVATE_REASONING|RAW_INPUT|RAW_OUTPUT/);
    } finally {
      await session.close();
      createTurn.mockReset();
    }
  });

  it('loads caller facts before briefing without committing call-local state', async () => {
    const committed = vi.fn();
    const prepare = vi.fn(async (history: readonly ExtendedUIMessage[]) => {
      expect(history).toHaveLength(1);
      expect(JSON.stringify(history.at(-1))).toContain('caller-42');
      return [
        createDataPart('loadedMemories', {
          caller: JSON.stringify({
            version: 1,
            kind: 'entity',
            title: 'Maya',
            body: 'Preferred language: German',
            linkedIdentities: [
              { server: 'test', match: { userId: 'caller-42' } },
            ],
            sections: [],
          }),
        }) as never,
      ];
    });
    const { session } = createWatermarkSession(undefined, [
      {
        identifier: 'test/caller-memory',
        create: () => ({
          getSystemPromptPart: () => '<soul>Test identity</soul>',
          dataPartTransformers: { loadedMemories: () => [] },
          prepareHistoryAnnotations: prepare,
          prepareHistoryPresentation: async (history) => {
            // MCP ingress requires recovery bindings for every event context.
            // The temporary caller evidence must not reach that projection.
            for (const part of history.at(-1)?.parts ?? []) {
              if (part.type === 'data-context')
                throw new Error('Input event recovery binding unavailable');
            }
            return { history };
          },
          onHistoryAnnotationsCommitted: committed,
        }),
      },
    ]);
    const generate = vi
      .spyOn(
        session as unknown as {
          generateTextForExtension(args: GenerateTextArgs): Promise<unknown>;
        },
        'generateTextForExtension',
      )
      .mockResolvedValue({
        success: true,
        output: {
          briefing: 'Maya prefers German',
          startupUserGreeting: 'Hallo',
        },
        usage: { inputTokens: 23, outputTokens: 7 },
      });
    await session.start();
    try {
      session.recordRealtimeObservation({
        id: 'previous-caller',
        role: 'user',
        parts: [
          createDataPart('loadedMemories', {
            previous: JSON.stringify({
              version: 1,
              kind: 'entity',
              title: 'Previous caller',
              body: 'PRIVATE_PREVIOUS_CALLER_FACT',
              sections: [],
            }),
          }) as never,
        ],
      });
      await session.prepareRealtimeContext({
        ...leaseRequest(),
        externalContext: {
          metadata: { userId: 'caller-42', displayName: 'Maya' },
        },
      });
      const evidence = JSON.stringify(generate.mock.calls[0]?.[0].messages);
      expect(evidence).toContain('Preferred language: German');
      expect(evidence).toContain('caller-42');
      expect(evidence).not.toContain('PRIVATE_PREVIOUS_CALLER_FACT');
      expect(
        session.getSessionInfo().usage.extensions['core:realtime-briefing']
          ?.total,
      ).toMatchObject({ inputTokens: 23, outputTokens: 7 });
      expect(prepare).toHaveBeenCalledOnce();
      expect(committed).not.toHaveBeenCalled();
      expect(session.getMessages().map((message) => message.id)).toEqual([
        'previous-caller',
      ]);
    } finally {
      await session.close();
    }
  });

  it.each(['empty', 'failure', 'abort'] as const)(
    'fails voice startup on %s briefing, without waking execution',
    async (outcome) => {
      const { session } = createWatermarkSession(undefined, [
        {
          identifier: 'test/briefing',
          create: () => ({
            getSystemPromptPart: () => '<soul>Test identity</soul>',
          }),
        },
      ]);
      const controller = new AbortController();
      const generate = vi
        .spyOn(
          session as unknown as {
            generateTextForExtension(args: GenerateTextArgs): Promise<unknown>;
          },
          'generateTextForExtension',
        )
        .mockImplementation(async () => {
          if (outcome === 'abort') controller.abort(new Error('Call ended'));
          return outcome === 'failure'
            ? { success: false, failureReason: 'all-models-failed' }
            : { success: true, text: '', usage: {} };
        });
      await session.start();
      const turnsBefore = createTurn.mock.calls.length;
      try {
        await expect(
          session.prepareRealtimeContext({
            ...leaseRequest(),
            signal: controller.signal,
          }),
        ).rejects.toThrow(
          outcome === 'abort'
            ? 'Call ended'
            : 'Could not prepare voice briefing',
        );
        expect(generate).toHaveBeenCalledOnce();
        expect(createTurn.mock.calls.length).toBe(turnsBefore);
      } finally {
        await session.close();
        createTurn.mockReset();
      }
    },
  );

  it('rejects voice bootstrap without an identity', async () => {
    const { session } = createWatermarkSession();
    await session.start();
    try {
      await expect(
        session.prepareRealtimeContext(leaseRequest()),
      ).rejects.toThrow('soul');
    } finally {
      await session.close();
    }
  });

  /** One clean step that consumes the input in history when it starts. */
  function cleanStepTurn(
    turnDeps: Parameters<typeof createTurnType>[0],
    onRun: () => void = () => undefined,
    result: TurnResult = success,
  ): Turn {
    return {
      ...fakeTurn(() => undefined),
      run: async () => {
        onRun();
        const markConsumed = turnDeps.beginStepInputWindow?.();
        turnDeps.flushPendingImmediate?.();
        if (!result.completeFailure) markConsumed?.();
        return result;
      },
    } as Turn;
  }

  it('reviews input that arrives while the turn outcome is being recorded', async () => {
    let send: (id: string) => boolean = () => false;
    const recorder = {
      instanceId: 'recorder',
      scheduleSync: vi.fn(),
      seed: vi.fn(),
      markTrimmed: vi.fn(),
      commitCheckpoint: vi.fn(async () => undefined),
      end: vi.fn(async () => undefined),
      recordGenerationFailure: vi.fn(async () => undefined),
      clearGenerationFailure: vi.fn(async () => {
        if (recorder.clearGenerationFailure.mock.calls.length === 1) {
          send('during-clear');
        }
      }),
    } satisfies SessionHistoryRecorder;
    const sessionHistory = {
      openRecorder: () => recorder,
      loadWindow: async () => ({ entries: [] }),
    } as unknown as SessionHistory;
    const created = createWatermarkSession(sessionHistory);
    const { session } = created;
    send = created.send;
    await session.start();
    let sawInput = false;
    createTurn
      .mockImplementationOnce(
        (turnDeps: Parameters<typeof createTurnType>[0]) =>
          cleanStepTurn(turnDeps),
      )
      .mockImplementationOnce(
        (turnDeps: Parameters<typeof createTurnType>[0]) =>
          cleanStepTurn(turnDeps, () => {
            sawInput = turnDeps.messages.some((m) => m.id === 'during-clear');
          }),
      );

    try {
      send('start');
      await expect(session.waitForIdle(1_000)).resolves.toBe(true);
      expect(createTurn).toHaveBeenCalledTimes(2);
      expect(createTurn.mock.calls[1]?.[0]).toMatchObject({ forceCheck: true });
      expect(sawInput).toBe(true);
      expect(logger.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          'event.name': 'session.input_watermark',
          'klex.session.appended_input_seq': 1,
          'klex.session.consumed_input_seq': 0,
          'klex.session.check_retry_scheduled': true,
        }),
        'Check-retry turn scheduled for unconsumed input',
      );
    } finally {
      await session.close();
      createTurn.mockReset();
    }
  });

  it('shows input that arrives during a backoff wait to the retry turn', async () => {
    const { session, send } = createWatermarkSession();
    await session.start();
    let sawInput = false;
    createTurn
      .mockImplementationOnce(
        (turnDeps: Parameters<typeof createTurnType>[0]) =>
          cleanStepTurn(
            turnDeps,
            () => {
              // Lands in the 2 s backoff wait and interrupts it.
              setTimeout(() => send('during-backoff'), 20);
            },
            { ...success, completeFailure: true },
          ),
      )
      .mockImplementationOnce(
        (turnDeps: Parameters<typeof createTurnType>[0]) =>
          cleanStepTurn(turnDeps, () => {
            sawInput = turnDeps.messages.some((m) => m.id === 'during-backoff');
          }),
      );

    try {
      send('start');
      await expect(session.waitForIdle(1_000)).resolves.toBe(true);
      expect(createTurn).toHaveBeenCalledTimes(2);
      expect(createTurn.mock.calls[1]?.[0]).toMatchObject({
        forceContinue: true,
      });
      expect(sawInput).toBe(true);
    } finally {
      await session.close();
      createTurn.mockReset();
    }
  });

  it('runs a check turn for input sent during a turn instead of going idle', async () => {
    let deps: ExtensionDeps | undefined;
    const extension: ExtensionFactory = {
      identifier: 'test/mid-turn',
      create: (extensionDeps) => {
        deps = extensionDeps;
        return {};
      },
    };
    const session = createChatSession({
      logging: { child: () => logger } as unknown as RootLogger,
      config: {
        get: () => ({
          officialName: '  Knuth  ',
          modelSelection: { chat: ['test:model'] },
        }),
      } as unknown as Config,
      modelResolver: { resolveModelInfo: () => undefined } as never,
      dataDirectory: '/tmp/klex-chat-session-mid-turn-test',
      mcp: null,
      extensionFactories: [extension],
      introspectionScope: createScope(),
      sessionContext: { kind: 'default', name: 'main', sessionId: 'default' },
      basePrompt: 'You are Klex.',
    });
    await session.start();

    // Mirrors a todo reminder firing while the agent is mid-step.
    const reminder = {
      id: 'reminder-1',
      role: 'user',
      parts: [{ type: 'text', text: 'reminder' }],
    } as ExtendedUIMessage;
    createTurn
      .mockImplementationOnce(() =>
        fakeTurn(() =>
          deps?.inbox.sendMessage(reminder, SessionInboxUrgency.Default),
        ),
      )
      .mockImplementationOnce(() => fakeTurn(() => undefined));

    session.inbox.send({
      sourceEnv: 'test',
      urgency: SessionInboxUrgency.Default,
      context: {
        sourceEnv: 'test',
        metadata: {},
        content: [{ type: 'text', text: 'start' }],
      },
    });

    await expect(session.waitForIdle(1_000)).resolves.toBe(true);
    expect(createTurn).toHaveBeenCalledTimes(2);
    expect(createTurn.mock.calls[1]?.[0]).toMatchObject({ forceCheck: true });
    expect(session.getMessages()).toContainEqual(reminder);

    await session.close();
  });
});

describe('ChatSession turn trigger', () => {
  function createSession() {
    let deps: ExtensionDeps | undefined;
    const extension: ExtensionFactory = {
      identifier: 'test/memory',
      create: (extensionDeps) => {
        deps = extensionDeps;
        return {};
      },
    };
    const session = createChatSession({
      logging: { child: () => logger } as unknown as RootLogger,
      config: {
        get: () => ({
          officialName: '  Knuth  ',
          modelSelection: { chat: ['test:model'] },
        }),
      } as unknown as Config,
      modelResolver: { resolveModelInfo: () => undefined } as never,
      dataDirectory: '/tmp/klex-chat-session-turn-trigger-test',
      mcp: null,
      extensionFactories: [extension],
      introspectionScope: createScope(),
      sessionContext: { kind: 'default', name: 'main', sessionId: 'default' },
      basePrompt: 'You are Klex.',
    });
    const sendMemory = () =>
      deps?.inbox.sendMessage(
        {
          id: 'memory-result:memory-1',
          role: 'user',
          parts: [{ type: 'text', text: wrapMemoryResult('remembered') }],
        } as ExtendedUIMessage,
        SessionInboxUrgency.Deferrable,
      );
    // Drains deferred input like a real turn, recording the flag it sees.
    const seen: (boolean | undefined)[] = [];
    createTurn.mockImplementationOnce(
      (turnDeps: Parameters<typeof createTurnType>[0]) =>
        fakeTurn(() => {
          turnDeps.inbox.drain(turnDeps.messages, turnDeps.logger);
          seen.push(session.getSessionInfo().triggeredByMemoryOnly);
        }),
    );
    return { session, sendMemory, seen };
  }

  it('flags a busy period woken only by memory results', async () => {
    const { session, sendMemory, seen } = createSession();
    await session.start();

    sendMemory();

    await expect(session.waitForIdle(1_000)).resolves.toBe(true);
    expect(seen).toEqual([true]);
    expect(session.getSessionInfo().triggeredByMemoryOnly).toBe(false);
    await session.close();
  });

  it('does not flag a busy period that other input also woke', async () => {
    const { session, sendMemory, seen } = createSession();
    await session.start();

    sendMemory();
    session.inbox.send({
      sourceEnv: 'test',
      urgency: SessionInboxUrgency.Deferrable,
      context: {
        sourceEnv: 'test',
        metadata: {},
        content: [{ type: 'text', text: 'user message' }],
      },
    });

    await expect(session.waitForIdle(1_000)).resolves.toBe(true);
    expect(seen).toEqual([false]);
    await session.close();
  });
});
