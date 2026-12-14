import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { BotIssueReporter } from '@/bot-issues';
import type { Config } from '@/config';
import type { IntrospectionScope } from '@/introspection';
import { SessionInboxUrgency } from '@/session/inbox';

import { createChatSession } from './chat-session';
import type { ExtendedUIMessage } from './message-types';
import type { createTurn as createTurnType, Turn, TurnResult } from './turn';

const { createTurn } = vi.hoisted(() => ({ createTurn: vi.fn() }));

vi.mock('./turn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./turn')>()),
  createTurn,
}));

type TurnDeps = Parameters<typeof createTurnType>[0];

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

const completed: TurnResult = {
  fatalError: false,
  fatalErrorReason: null,
  completeFailure: false,
  requestRejected: false,
  stopReason: 'completed',
  stepCount: 1,
  usage: null,
};
const stalled: TurnResult = {
  ...completed,
  stopReason: 'todo_progress_stalled',
  stepCount: 500,
};

function queueTurns(
  ...turns: (TurnResult | ((deps: TurnDeps) => TurnResult))[]
): void {
  for (const turn of turns) {
    createTurn.mockImplementationOnce(
      (deps: TurnDeps) =>
        ({
          run: vi.fn(async () =>
            typeof turn === 'function' ? turn(deps) : turn,
          ),
          abortGeneration: vi.fn(),
          abortTools: vi.fn(),
        }) as unknown as Turn,
    );
  }
}

function turnDeps(index: number): TurnDeps {
  return createTurn.mock.calls[index]?.[0] as TurnDeps;
}

async function startSession() {
  const issues: BotIssueReporter = { report: vi.fn(), resolve: vi.fn() };
  const session = createChatSession({
    logging: { child: () => logger } as unknown as RootLogger,
    config: {
      get: () => ({
        officialName: 'Knuth',
        modelSelection: { chat: ['test:model'] },
      }),
    } as unknown as Config,
    modelResolver: { resolveModelInfo: () => undefined } as never,
    dataDirectory: '/tmp/klex-chat-session-runaway-test',
    mcp: null,
    extensionFactories: [],
    introspectionScope: createScope(),
    sessionContext: { kind: 'default', name: 'main', sessionId: 'default' },
    basePrompt: 'You are Klex.',
    issues,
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
  const runawayIssues = () =>
    vi
      .mocked(issues.report)
      .mock.calls.filter(
        ([report]) => report.category === 'todo_progress_stalled',
      );
  return { session, send, runawayIssues };
}

describe('ChatSession runaway stop', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
    createTurn.mockReset();
  });

  it('re-triggers once with the note after a runaway stop', async () => {
    const { session, send, runawayIssues } = await startSession();
    close = () => session.close();
    queueTurns(stalled, completed);

    send('work');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(2);
    expect(turnDeps(0).runawayStopReason).toBeUndefined();
    expect(turnDeps(1)).toMatchObject({
      runawayStopReason: 'todo_progress_stalled',
      forceCheck: false,
      forceContinue: false,
    });
    expect(runawayIssues()).toHaveLength(0);
  });

  it('files a degraded bot issue instead of a second re-trigger', async () => {
    const { session, send, runawayIssues } = await startSession();
    close = () => session.close();
    queueTurns(stalled, stalled);

    send('work');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(2);
    expect(runawayIssues()).toEqual([
      [
        expect.objectContaining({
          kind: 'turn_failed',
          severity: 'degraded',
          component: 'chat-session',
          category: 'todo_progress_stalled',
        }),
      ],
    ]);
  });

  it('starts a normal turn on new inbox input and resets the streak', async () => {
    const { session, send, runawayIssues } = await startSession();
    close = () => session.close();
    queueTurns(stalled, stalled);
    send('work');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    queueTurns(stalled, completed);
    send('more');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(4);
    expect(turnDeps(2).runawayStopReason).toBeUndefined();
    expect(turnDeps(3).runawayStopReason).toBe('todo_progress_stalled');
    expect(runawayIssues()).toHaveLength(1);
  });

  it('re-triggers again when input arrived during the re-triggered turn', async () => {
    const { session, send, runawayIssues } = await startSession();
    close = () => session.close();
    queueTurns(
      stalled,
      (deps) => {
        send('mid-turn');
        deps.flushPendingImmediate?.();
        deps.beginStepInputWindow?.()();
        return stalled;
      },
      completed,
    );

    send('work');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(3);
    expect(turnDeps(2).runawayStopReason).toBe('todo_progress_stalled');
    expect(runawayIssues()).toHaveLength(0);
  });

  it('runs a check-retry without the note when a runaway turn left input unconsumed', async () => {
    const { session, send } = await startSession();
    close = () => session.close();
    queueTurns(() => {
      send('late');
      return stalled;
    }, completed);

    send('work');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(2);
    expect(turnDeps(1)).toMatchObject({ forceCheck: true });
    expect(turnDeps(1).runawayStopReason).toBeUndefined();
  });

  it('re-triggers a stall whose last step was an unsalvaged rejection', async () => {
    const { session, send, runawayIssues } = await startSession();
    close = () => session.close();
    const rejectedStall: TurnResult = {
      ...stalled,
      completeFailure: true,
      requestRejected: true,
    };
    queueTurns(rejectedStall, rejectedStall);

    send('work');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(2);
    expect(turnDeps(1).runawayStopReason).toBe('todo_progress_stalled');
    expect(runawayIssues()).toHaveLength(1);
  });

  it('backs off instead of re-triggering after failure_budget_exhausted', async () => {
    const { session, send, runawayIssues } = await startSession();
    close = () => session.close();
    queueTurns(
      {
        ...completed,
        completeFailure: true,
        stopReason: 'failure_budget_exhausted',
      },
      completed,
    );

    send('work');
    await vi.waitFor(() =>
      expect(session.getSessionInfo().runtimeState).toBe('retrying'),
    );
    send('wake');
    await expect(session.waitForIdle(1_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(2);
    expect(turnDeps(1)).toMatchObject({ forceContinue: true });
    expect(turnDeps(1).runawayStopReason).toBeUndefined();
    expect(runawayIssues()).toHaveLength(0);
  });

  it.each([
    { name: 'completed', result: completed, turns: 1 },
    {
      name: 'request rejection',
      result: {
        ...completed,
        completeFailure: true,
        requestRejected: true,
        stopReason: 'failure_budget_exhausted',
      } satisfies TurnResult,
      turns: 1,
    },
  ])('does not re-trigger after a $name stop', async ({ result, turns }) => {
    const { session, send, runawayIssues } = await startSession();
    close = () => session.close();
    queueTurns(result, completed);

    send('work');
    await expect(session.waitForIdle(2_000)).resolves.toBe(true);

    expect(createTurn).toHaveBeenCalledTimes(turns);
    for (const [deps] of createTurn.mock.calls) {
      expect((deps as TurnDeps).runawayStopReason).toBeUndefined();
    }
    expect(runawayIssues()).toHaveLength(0);
  });
});
