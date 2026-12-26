import { context, trace } from '@opentelemetry/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { summarizeGenerationFailure } from '@/session-history/generation-health';

import type { StepCompleteEvent } from '../extensions/extension-api';
import type { ExtendedUIMessage } from '../message-types';
import { createStep } from '../step';
import {
  testLogger as logger,
  makeExtensionHandler,
  makeFallbackManager,
  makeInbox,
  makeModelResolver,
} from '../test-helpers';
import {
  createTurn,
  MAX_STEPS_WITHOUT_TODO_PROGRESS,
  type TurnDependencies,
} from './turn';

// --- mocks (hoisted by vitest) ---

vi.mock('../step', () => ({
  createStep: vi.fn(),
}));

function makeDeps(overrides: Partial<TurnDependencies> = {}): TurnDependencies {
  const sessionSpan = trace.getTracer('test').startSpan('session');
  const sessionContext = trace.setSpan(context.active(), sessionSpan);

  return {
    logger,
    sessionId: 'session-test',
    sessionContext,
    sessionSpan,
    messages: [],
    inbox: makeInbox(),
    extensionHandler: makeExtensionHandler() as never,
    modelResolver: makeModelResolver() as never,
    fallbackManager: makeFallbackManager() as never,
    config: {
      resolveModel: vi.fn(() => ({
        modelId: 'test:model',
        contextSize: 128_000,
      })),
    } as never,
    basePrompt: 'mock system prompt',
    ...overrides,
  };
}

/** Standard no-op step result — tests override individual fields as needed. */
const NOOP_RESULT: StepCompleteEvent = {
  shouldContinue: false,
  forceNextStep: false,
  fatalError: false,
  fatalErrorReason: null,
  generationFailed: false,
  generation: null,
  toolCalls: [],
  modelFallbackOccurred: false,
  requestRejected: false,
};

function makeMockStep(overrides: Partial<StepCompleteEvent> = {}, delay = 0) {
  const runResult: StepCompleteEvent = { ...NOOP_RESULT, ...overrides };
  return {
    run: vi.fn(async () => {
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      return runResult;
    }),
    abortGeneration: vi.fn(),
    abortTools: vi.fn(),
  };
}

// --- tests ---

describe('Turn — step input consumption', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each<[string, Partial<StepCompleteEvent>, boolean]>([
    ['continuing success', { shouldContinue: true }, true],
    [
      'final generation',
      {
        generation: {
          modelId: 'test',
          finishReason: 'stop',
          usage: {} as never,
        },
      },
      true,
    ],
    ['skipped', {}, false],
    ['aborted', { shouldContinue: true, instinctAborted: true }, false],
    ['salvaged', { shouldContinue: true, forceNextStep: true }, false],
    ['fallback', { shouldContinue: true, modelFallbackOccurred: true }, false],
    ['failed', { shouldContinue: true, generationFailed: true }, false],
    ['rejected', { shouldContinue: true, requestRejected: true }, false],
  ])('marks only clean input consumed: %s', async (_name, result, consumes) => {
    const markConsumed = vi.fn();
    const beginStepInputWindow = vi.fn(() => markConsumed);
    const step = makeMockStep(result);
    step.run.mockImplementation(async () => {
      expect(beginStepInputWindow).toHaveBeenCalledOnce();
      expect(markConsumed).not.toHaveBeenCalled();
      return { ...NOOP_RESULT, ...result };
    });
    vi.mocked(createStep)
      .mockReturnValueOnce(step)
      .mockReturnValue(makeMockStep());
    await createTurn(makeDeps({ beginStepInputWindow })).run();
    expect(markConsumed).toHaveBeenCalledTimes(consumes ? 1 : 0);
  });

  it('consumes the pre-step snapshot, leaving later input unconsumed even after a skipped step', async () => {
    let inputSeq = 0;
    let consumedSeq = 0;
    const snapshots: number[] = [];
    const step = () => {
      const mock = makeMockStep();
      mock.run.mockImplementation(async () => {
        inputSeq++;
        return { ...NOOP_RESULT, shouldContinue: true };
      });
      return mock;
    };
    vi.mocked(createStep)
      .mockReturnValueOnce(step())
      .mockReturnValueOnce(step())
      .mockReturnValueOnce(makeMockStep());
    await createTurn(
      makeDeps({
        beginStepInputWindow: () => {
          const snapshot = inputSeq;
          snapshots.push(snapshot);
          return () => {
            consumedSeq = snapshot;
          };
        },
      }),
    ).run();
    expect(snapshots).toEqual([0, 1, 2]);
    expect(consumedSeq).toBe(1);
    expect(inputSeq).toBe(2);
  });

  it('does not consume input when salvaged steps stall without todo progress', async () => {
    const markConsumed = vi.fn();
    vi.mocked(createStep).mockReturnValue(
      makeMockStep({ shouldContinue: true, forceNextStep: true }),
    );
    const result = await createTurn(
      makeDeps({ beginStepInputWindow: () => markConsumed }),
    ).run();
    expect(result.stopReason).toBe('todo_progress_stalled');
    expect(markConsumed).not.toHaveBeenCalled();
  });
});

describe('Turn — inbox draining', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('drains deferred inbox at the start of the turn', async () => {
    const step = makeMockStep();
    vi.mocked(createStep).mockReturnValue(step);

    const inbox = makeInbox();
    const turn = createTurn(makeDeps({ inbox }));
    await turn.run();

    expect(inbox.drain).toHaveBeenCalledOnce();
    expect(inbox.drain).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('Turn — step loop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('counts a silent post-tool stop as success after a failed attempt', async () => {
    vi.mocked(createStep)
      .mockReturnValueOnce(
        makeMockStep({
          shouldContinue: true,
          modelFallbackOccurred: true,
        }),
      )
      .mockReturnValueOnce(
        makeMockStep({
          shouldContinue: false,
          generation: {
            modelId: 'model-a',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 0 } as never,
          },
        }),
      );
    expect(await createTurn(makeDeps()).run()).toMatchObject({
      completeFailure: false,
      stopReason: 'completed',
    });
    expect(createStep).toHaveBeenCalledTimes(2);
  });

  it('drops a failed provider attempt when a fallback completes the turn', async () => {
    const failure = summarizeGenerationFailure(new Error('rate limit'), {
      providerId: 'google',
      providerType: 'google',
      modelId: 'gemini',
    });
    vi.mocked(createStep)
      .mockReturnValueOnce(
        makeMockStep({
          shouldContinue: true,
          modelFallbackOccurred: true,
          generationFailure: failure,
        }),
      )
      .mockReturnValueOnce(makeMockStep({ shouldContinue: true }))
      .mockReturnValueOnce(makeMockStep());
    expect(await createTurn(makeDeps()).run()).toMatchObject({
      completeFailure: false,
      stopReason: 'completed',
      generationFailure: null,
    });
  });

  it('reports the last attempted provider when mixed-provider failures exhaust the budget', async () => {
    const google = summarizeGenerationFailure(new Error('quota exhausted'), {
      providerId: 'google',
      providerType: 'google',
      modelId: 'gemini',
    });
    const openai = summarizeGenerationFailure(
      new Error('rate limit TPM: 10000'),
      { providerId: 'openai', providerType: 'openai', modelId: 'gpt' },
    );
    vi.mocked(createStep)
      .mockReturnValueOnce(
        makeMockStep({
          shouldContinue: true,
          modelFallbackOccurred: true,
          generationFailure: google,
        }),
      )
      .mockReturnValue(
        makeMockStep({
          shouldContinue: true,
          modelFallbackOccurred: true,
          generationFailure: openai,
        }),
      );
    expect(await createTurn(makeDeps()).run()).toMatchObject({
      completeFailure: true,
      generationFailure: openai,
    });
  });

  it('runs steps until a step returns { shouldContinue: false }', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: true });
    const step3 = makeMockStep({ shouldContinue: false });

    vi.mocked(createStep)
      .mockReturnValueOnce(step1)
      .mockReturnValueOnce(step2)
      .mockReturnValueOnce(step3);

    const turn = createTurn(makeDeps());
    await turn.run();

    expect(step1.run).toHaveBeenCalledOnce();
    expect(step2.run).toHaveBeenCalledOnce();
    expect(step3.run).toHaveBeenCalledOnce();
    expect(createStep).toHaveBeenCalledTimes(3);
  });

  it('runs exactly one step when it returns { shouldContinue: false } immediately', async () => {
    const step = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValue(step);

    const turn = createTurn(makeDeps());
    await turn.run();

    expect(step.run).toHaveBeenCalledOnce();
    expect(createStep).toHaveBeenCalledOnce();
  });
});

describe('Turn — abort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates abortGeneration to the current step', async () => {
    const step = makeMockStep({}, 50);
    vi.mocked(createStep).mockReturnValue(step);

    const turn = createTurn(makeDeps());
    const runPromise = turn.run();

    await new Promise((r) => setTimeout(r, 10));
    turn.abortGeneration();
    await runPromise;

    expect(step.abortGeneration).toHaveBeenCalledOnce();
  });

  it('does not call abortGeneration on a null current step (after loop ends)', async () => {
    const step = makeMockStep();
    vi.mocked(createStep).mockReturnValue(step);

    const turn = createTurn(makeDeps());
    await turn.run();

    // After run completes, currentStep is null — should be a no-op
    expect(() => turn.abortGeneration()).not.toThrow();
    expect(step.abortGeneration).not.toHaveBeenCalled();
  });

  it('delegates abortTools to the current step', async () => {
    const step = makeMockStep({}, 50);
    vi.mocked(createStep).mockReturnValue(step);

    const turn = createTurn(makeDeps());
    const runPromise = turn.run();

    await new Promise((r) => setTimeout(r, 10));
    turn.abortTools();
    await runPromise;

    expect(step.abortTools).toHaveBeenCalledOnce();
  });

  it('does not call abortTools on a null current step (after loop ends)', async () => {
    const step = makeMockStep();
    vi.mocked(createStep).mockReturnValue(step);

    const turn = createTurn(makeDeps());
    await turn.run();

    expect(() => turn.abortTools()).not.toThrow();
    expect(step.abortTools).not.toHaveBeenCalled();
  });
});

describe('Turn — force continue (unified)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('injects a "Continue." user message when forceNextStep is true and last message is assistant text-only', async () => {
    // Step 1: generation with forceNextStep=true (e.g. truncated output)
    // Step 2: no generation — loop ends
    const step1 = makeMockStep({ shouldContinue: true, forceNextStep: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'partial' }],
      },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages }));
    await turn.run();

    // A continue user message should have been injected before step 2
    const continueMsg = messages.find(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    );
    expect(continueMsg).toBeDefined();
  });

  it('does not inject "Continue." when last message is assistant with tool calls', async () => {
    const step1 = makeMockStep({ shouldContinue: true, forceNextStep: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'calling tool' },
          {
            type: 'tool-someTool' as never,
            toolCallId: 'call-1',
            state: 'input-available',
            input: {},
            providerExecuted: false,
          } as never,
        ],
      },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages }));
    await turn.run();

    // Tool results prompt continuation naturally — no Continue needed
    const continueMsg = messages.find(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    );
    expect(continueMsg).toBeUndefined();
  });

  it('does not inject "Continue." when forceNextStep is false', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages }));
    await turn.run();

    const continueMsg = messages.find(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    );
    expect(continueMsg).toBeUndefined();
  });

  it('does not inject "Continue." when last message is a user message', async () => {
    const step1 = makeMockStep({ shouldContinue: true, forceNextStep: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages }));
    await turn.run();

    // Last message is already user — no need to inject
    const continueCount = messages.filter(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    ).length;
    expect(continueCount).toBe(0);
  });

  it('passes fallbackManager to each created step', async () => {
    const fallbackManager = makeFallbackManager();
    const step1 = makeMockStep({ shouldContinue: true, forceNextStep: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'partial' }],
      },
    ] as ExtendedUIMessage[];

    const turn = createTurn(
      makeDeps({ messages, fallbackManager: fallbackManager as never }),
    );
    await turn.run();

    expect(createStep).toHaveBeenCalledTimes(2);
    const firstCallArgs = vi.mocked(createStep).mock.calls[0]?.[0];
    expect(firstCallArgs?.fallbackManager).toBe(fallbackManager);
  });
});

describe('Turn — fatal error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns fatalError when a step reports a fatal error', async () => {
    const fatalStep = makeMockStep({ shouldContinue: true, fatalError: true });
    vi.mocked(createStep).mockReturnValue(fatalStep);

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(result.fatalError).toBe(true);
    // Should only run one step — fatal stops immediately
    expect(fatalStep.run).toHaveBeenCalledOnce();
  });

  it('returns completeFailure when generationFailed is true', async () => {
    // Simulates all generation attempts exhausted within a single step.
    const step = makeMockStep({ generationFailed: true });
    vi.mocked(createStep).mockReturnValue(step);

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(result.fatalError).toBe(false);
    expect(result.completeFailure).toBe(true);
  });

  it('returns completeFailure=false when at least one step succeeds', async () => {
    const successStep = makeMockStep({ shouldContinue: true });
    const endStep = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep)
      .mockReturnValueOnce(successStep)
      .mockReturnValueOnce(endStep);

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(result.fatalError).toBe(false);
    expect(result.completeFailure).toBe(false);
  });

  it('returns completeFailure=false when no step attempted generation', async () => {
    // No generation attempted — e.g. inbox drained but nothing to process.
    // This is a normal idle turn, not a failure.
    const step = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValue(step);

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(result.fatalError).toBe(false);
    expect(result.completeFailure).toBe(false);
  });

  it('returns completeFailure=false when all steps salvage content but none succeed cleanly', async () => {
    // Steps return shouldContinue=true, forceNextStep=true (salvaged) then
    // shouldContinue=false (no more generation). Content was produced, so
    // this is NOT a complete failure — the turn goes idle instead of backoff.
    const step1 = makeMockStep({ shouldContinue: true, forceNextStep: true });
    const step2 = makeMockStep({
      shouldContinue: false,
      generationFailed: false,
    });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(result.fatalError).toBe(false);
    expect(result.completeFailure).toBe(false);
  });
});

describe('Turn — modelFallbackOccurred handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('continues to next step when modelFallbackOccurred is true', async () => {
    const step1 = makeMockStep({
      shouldContinue: true,
      modelFallbackOccurred: true,
      requestRejected: false,
    });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const turn = createTurn(makeDeps());
    await turn.run();

    expect(step1.run).toHaveBeenCalledOnce();
    expect(step2.run).toHaveBeenCalledOnce();
    expect(createStep).toHaveBeenCalledTimes(2);
  });

  it('counts modelFallbackOccurred as failure for completeFailure', async () => {
    // Only step: modelFallbackOccurred with shouldContinue=true.
    // Loop continues, then next step returns shouldContinue=false (no generation).
    // Since no step succeeded cleanly, completeFailure should be true.
    const step1 = makeMockStep({
      shouldContinue: true,
      modelFallbackOccurred: true,
      requestRejected: false,
    });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(result.completeFailure).toBe(true);
  });

  it('does not inject Continue. when modelFallbackOccurred is true', async () => {
    const step1 = makeMockStep({
      shouldContinue: true,
      modelFallbackOccurred: true,
      requestRejected: false,
    });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'hi' }],
      },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages }));
    await turn.run();

    const continueMsg = messages.find(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    );
    expect(continueMsg).toBeUndefined();
  });

  it('passes turnInitialFallbackIndex (captured at turn start) to every createStep call', async () => {
    // Use a stateful fallback manager so getFallbackIndex reflects advances.
    let index = 1;
    const fallbackManager = {
      getChatModelEntry: vi.fn(() => 'test:model' as never),
      getFallbackIndex: vi.fn(() => index),
      getChatModelCount: vi.fn(() => 2),
      fallbackToNextModel: vi.fn(() => {
        index = (index + 1) % 2;
      }),
      recordSuccessfulGeneration: vi.fn(),
    } as never;

    const step1 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValue(step1);

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    await turn.run();

    for (const call of vi.mocked(createStep).mock.calls) {
      expect(call[0]?.turnInitialFallbackIndex).toBe(1);
    }
  });

  it('runs a second step with the fallback model after modelFallbackOccurred and reports success', async () => {
    // Step 1: model error → fallback to next model, modelFallbackOccurred.
    // Step 2: clean success (shouldContinue: true, no flags) with the new model.
    // Step 3: natural end (shouldContinue: false).
    const step1 = makeMockStep({
      shouldContinue: true,
      modelFallbackOccurred: true,
      requestRejected: false,
    });
    const step2 = makeMockStep({
      shouldContinue: true,
      generation: {
        modelId: 'model-b',
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5 } as never,
      },
    });
    const step3 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep)
      .mockReturnValueOnce(step1)
      .mockReturnValueOnce(step2)
      .mockReturnValueOnce(step3);

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(3);
    // Step 1 failed (fallback), step 2 succeeded → not a complete failure.
    expect(result.completeFailure).toBe(false);
    expect(result.fatalError).toBe(false);
  });

  it('stops when a step returns generationFailed (e.g. attempt cap reached)', async () => {
    // Step 1 fails with fallback (index 0→1).
    // Step 2: generation runner returns generationFailed because the
    // session-level attempt cap was reached (no wrap-around termination).
    // The turn stops because shouldContinue is false.
    const fallbackManager = makeFallbackManager();

    const step1 = makeMockStep({
      shouldContinue: true,
      modelFallbackOccurred: true,
      requestRejected: false,
    });
    const step2 = makeMockStep({
      shouldContinue: false,
      generationFailed: true,
    });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(2);
    // No step succeeded → complete failure.
    expect(result.completeFailure).toBe(true);
  });
});

describe('Turn — forceContinue (backoff retry)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('injects a "Continue." message when forceContinue is true and last message is assistant text-only', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages, forceContinue: true }));
    await turn.run();

    const continueMsg = messages.find(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    );
    expect(continueMsg).toBeDefined();
  });

  it('does not inject "Continue." when forceContinue is true but last message is already user', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages, forceContinue: true }));
    await turn.run();

    const continueCount = messages.filter(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    ).length;
    expect(continueCount).toBe(0);
  });

  it('does not inject "Continue." when forceContinue is not set', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages }));
    await turn.run();

    const continueMsg = messages.find(
      (m) =>
        m.role === 'user' && m.parts.some((p) => p.type === 'data-continue'),
    );
    expect(continueMsg).toBeUndefined();
  });
});

describe('Turn — forceCheck (check-retry)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('injects a data-check message when forceCheck is true and last message is assistant text-only', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages, forceCheck: true }));
    await turn.run();

    const checkMsg = messages.find(
      (m) => m.role === 'user' && m.parts.some((p) => p.type === 'data-check'),
    );
    expect(checkMsg).toBeDefined();
  });

  it('does not inject data-check when last message is assistant with tool calls', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'calling tool' },
          {
            type: 'tool-someTool' as never,
            toolCallId: 'call-1',
            state: 'input-available',
            input: {},
            providerExecuted: false,
          } as never,
        ],
      },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages, forceCheck: true }));
    await turn.run();

    const checkMsg = messages.find(
      (m) => m.role === 'user' && m.parts.some((p) => p.type === 'data-check'),
    );
    expect(checkMsg).toBeUndefined();
  });

  it('does not inject data-check when last message is a user message', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages, forceCheck: true }));
    await turn.run();

    const checkCount = messages.filter(
      (m) => m.role === 'user' && m.parts.some((p) => p.type === 'data-check'),
    ).length;
    expect(checkCount).toBe(0);
  });

  it('does not inject data-check when forceCheck is not set', async () => {
    const step1 = makeMockStep({ shouldContinue: true });
    const step2 = makeMockStep({ shouldContinue: false });
    vi.mocked(createStep).mockReturnValueOnce(step1).mockReturnValueOnce(step2);

    const messages: ExtendedUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] },
    ] as ExtendedUIMessage[];

    const turn = createTurn(makeDeps({ messages }));
    await turn.run();

    const checkMsg = messages.find(
      (m) => m.role === 'user' && m.parts.some((p) => p.type === 'data-check'),
    );
    expect(checkMsg).toBeUndefined();
  });
});

describe('Turn — failure budget and todo progress stall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const REJECTED: Partial<StepCompleteEvent> = {
    shouldContinue: true,
    generationFailed: true,
    requestRejected: true,
  };
  const MODEL_ERROR: Partial<StepCompleteEvent> = {
    shouldContinue: true,
    modelFallbackOccurred: true,
  };

  it('ends an always-rejected turn after the budget with 1 model (2 steps)', async () => {
    const fallbackManager = makeFallbackManager(1);
    vi.mocked(createStep).mockImplementation(
      () => makeMockStep(REJECTED) as never,
    );

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(2);
    expect(result.stepCount).toBe(2);
    expect(result.completeFailure).toBe(true);
    expect(result.requestRejected).toBe(true);
    expect(result.fatalError).toBe(false);
    expect(result.stopReason).toBe('failure_budget_exhausted');
    // First rejection retries on the same model; the budget ends the turn
    // on the second rejection before any fallback is needed.
    expect(fallbackManager.fallbackToNextModel).not.toHaveBeenCalled();
  });

  it('falls back on repeated rejections with 3 models and ends after 4 steps', async () => {
    const fallbackManager = makeFallbackManager(3);
    vi.mocked(createStep).mockImplementation(
      () => makeMockStep(REJECTED) as never,
    );

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(4);
    expect(result.requestRejected).toBe(true);
    expect(result.stopReason).toBe('failure_budget_exhausted');
    // Rejections 2 and 3 trigger fallback; rejection 4 hits the budget.
    expect(fallbackManager.fallbackToNextModel).toHaveBeenCalledTimes(2);
  });

  it('ends an always-model-error turn after a full rotation without requestRejected', async () => {
    const fallbackManager = makeFallbackManager(2);
    vi.mocked(createStep).mockImplementation(
      () => makeMockStep(MODEL_ERROR) as never,
    );

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(3);
    expect(result.completeFailure).toBe(true);
    expect(result.requestRejected).toBe(false);
    expect(result.stopReason).toBe('failure_budget_exhausted');
  });

  const EMPTY_STOP: Partial<StepCompleteEvent> = {
    ...MODEL_ERROR,
    unexpectedEmptyStop: true,
  };

  it('retries an empty stop once on the next model, then ends quietly', async () => {
    const markConsumed = vi.fn();
    vi.mocked(createStep).mockImplementation(
      () => makeMockStep(EMPTY_STOP) as never,
    );

    const result = await createTurn(
      makeDeps({
        fallbackManager: makeFallbackManager(3) as never,
        beginStepInputWindow: () => markConsumed,
      }),
    ).run();

    expect(createStep).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('empty_response');
    expect(result.completeFailure).toBe(false);
    expect(result.fatalError).toBe(false);
    expect(markConsumed).toHaveBeenCalledOnce();
  });

  it('ends quietly on a repeated empty stop with a single model', async () => {
    vi.mocked(createStep).mockImplementation(
      () => makeMockStep(EMPTY_STOP) as never,
    );

    const result = await createTurn(
      makeDeps({ fallbackManager: makeFallbackManager(1) as never }),
    ).run();

    expect(createStep).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('empty_response');
    expect(result.completeFailure).toBe(false);
  });

  it('counts only consecutive empty stops', async () => {
    const steps = [
      makeMockStep(EMPTY_STOP),
      makeMockStep(MODEL_ERROR),
      makeMockStep(EMPTY_STOP),
      makeMockStep(MODEL_ERROR),
    ];
    for (const step of steps) vi.mocked(createStep).mockReturnValueOnce(step);

    const result = await createTurn(
      makeDeps({ fallbackManager: makeFallbackManager(3) as never }),
    ).run();

    expect(createStep).toHaveBeenCalledTimes(4);
    expect(result.stopReason).toBe('failure_budget_exhausted');
    expect(result.completeFailure).toBe(true);
  });

  it('resets the failure budget after a successful step', async () => {
    const steps = [
      makeMockStep(REJECTED),
      makeMockStep({ shouldContinue: true }),
      makeMockStep(REJECTED),
      makeMockStep({ shouldContinue: false }),
    ];
    for (const step of steps) {
      vi.mocked(createStep).mockReturnValueOnce(step as never);
    }

    const turn = createTurn(makeDeps());
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(4);
    expect(result.completeFailure).toBe(false);
    expect(result.stopReason).toBe('completed');
  });

  it('retries a rejection after a clean step on the same model (rejection count resets)', async () => {
    const fallbackManager = makeFallbackManager(3);
    const steps = [
      makeMockStep(REJECTED),
      makeMockStep({ shouldContinue: true }),
      makeMockStep(REJECTED),
      makeMockStep({ shouldContinue: false }),
    ];
    for (const step of steps) {
      vi.mocked(createStep).mockReturnValueOnce(step as never);
    }

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    await turn.run();

    expect(createStep).toHaveBeenCalledTimes(4);
    expect(fallbackManager.fallbackToNextModel).not.toHaveBeenCalled();
  });

  it('reports completeFailure when the budget runs out after an earlier success', async () => {
    const fallbackManager = makeFallbackManager(1);
    const steps = [
      makeMockStep({ shouldContinue: true }),
      makeMockStep(REJECTED),
      makeMockStep(REJECTED),
    ];
    for (const step of steps) {
      vi.mocked(createStep).mockReturnValueOnce(step as never);
    }

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(3);
    expect(result.stopReason).toBe('failure_budget_exhausted');
    expect(result.completeFailure).toBe(true);
    expect(result.requestRejected).toBe(true);
  });

  it('does not report requestRejected when the turn ends on a salvaged rejection', async () => {
    const fallbackManager = makeFallbackManager(1);
    vi.mocked(createStep).mockImplementation(
      () =>
        makeMockStep({
          shouldContinue: true,
          forceNextStep: true,
          requestRejected: true,
        }) as never,
    );

    const turn = createTurn(
      makeDeps({ fallbackManager: fallbackManager as never }),
    );
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('failure_budget_exhausted');
    expect(result.completeFailure).toBe(true);
    // Partial work is in history: the session must backoff-retry it.
    expect(result.requestRejected).toBe(false);
  });

  it('stops after MAX_STEPS_WITHOUT_TODO_PROGRESS steps without a todo revision', async () => {
    vi.mocked(createStep).mockImplementation(
      () => makeMockStep({ shouldContinue: true }) as never,
    );

    const turn = createTurn(makeDeps({ getTodoRevision: () => 7 }));
    const result = await turn.run();

    expect(createStep).toHaveBeenCalledTimes(MAX_STEPS_WITHOUT_TODO_PROGRESS);
    expect(result.stepCount).toBe(MAX_STEPS_WITHOUT_TODO_PROGRESS);
    expect(result.stopReason).toBe('todo_progress_stalled');
    expect(result.completeFailure).toBe(false);
  });

  it('stalls after MAX_STEPS_WITHOUT_TODO_PROGRESS steps without a revision source', async () => {
    vi.mocked(createStep).mockImplementation(
      () => makeMockStep({ shouldContinue: true }) as never,
    );

    const result = await createTurn(makeDeps()).run();

    expect(result.stepCount).toBe(MAX_STEPS_WITHOUT_TODO_PROGRESS);
    expect(result.stopReason).toBe('todo_progress_stalled');
  });

  it('has no absolute step cap while the todo list keeps changing', async () => {
    const totalSteps = MAX_STEPS_WITHOUT_TODO_PROGRESS * 3;
    let revision = 0;
    let steps = 0;
    vi.mocked(createStep).mockImplementation(() => {
      const step = makeMockStep();
      step.run.mockImplementation(async () => {
        steps++;
        if (steps % (MAX_STEPS_WITHOUT_TODO_PROGRESS - 1) === 0) revision++;
        return { ...NOOP_RESULT, shouldContinue: steps < totalSteps };
      });
      return step as never;
    });

    const result = await createTurn(
      makeDeps({ getTodoRevision: () => revision }),
    ).run();

    expect(result.stepCount).toBe(totalSteps);
    expect(result.stopReason).toBe('completed');
  });

  it('counts stalled steps from the last todo revision', async () => {
    const revisionAtStep = 100;
    let steps = 0;
    vi.mocked(createStep).mockImplementation(() => {
      const step = makeMockStep();
      step.run.mockImplementation(async () => {
        steps++;
        return { ...NOOP_RESULT, shouldContinue: true };
      });
      return step as never;
    });

    const result = await createTurn(
      makeDeps({ getTodoRevision: () => (steps >= revisionAtStep ? 1 : 0) }),
    ).run();

    expect(result.stepCount).toBe(
      revisionAtStep + MAX_STEPS_WITHOUT_TODO_PROGRESS,
    );
    expect(result.stopReason).toBe('todo_progress_stalled');
  });
});
