import { randomUUID } from 'node:crypto';

import { context } from '@opentelemetry/api';
import { isToolUIPart, type LanguageModel } from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenRealtimeTranscript } from '@/session/interaction/realtime-transcript';
import type { SessionHistoryRecorder } from '@/session-history';

import {
  CHECKPOINT_DATA_PART_TRANSFORMERS,
  createCheckpointManager,
} from '../checkpoint';
import { createContextCompactionExt } from '../extensions/context-compaction/context-compaction';
import type {
  ExtensionDeps,
  InstinctSummary,
  StepCompleteEvent,
} from '../extensions/extension-api';
import { createTimeExt } from '../extensions/time/time';
import type { InstinctRunner } from '../instinct';
import type { ExtendedUIMessage } from '../message-types';
import {
  testLogger as logger,
  makeExtensionHandler,
  makeFallbackManager,
  makeModelResolver,
  makeTestSpan,
} from '../test-helpers';
import {
  checkAndFixHistory,
  type HistoryRepairInfo,
} from '../utils/check-and-fix-history';
import { convertToModelMessagesExtended } from '../utils/convert-to-model-messages';
import { createGenerationRunner } from './generation-runner';
import { createStep, type StepDependencies } from './step';

// --- helpers ---

function makeToolPart(
  toolCallId: string,
  state = 'input-available',
  toolName = 'testTool',
): ExtendedUIMessage['parts'][number] {
  return {
    type: `tool-${toolName}` as never,
    toolCallId,
    state,
    input: {},
    providerExecuted: false,
  } as ExtendedUIMessage['parts'][number];
}

function makeAssistantMessage(
  parts: ExtendedUIMessage['parts'] = [],
): ExtendedUIMessage {
  return {
    id: randomUUID(),
    role: 'assistant',
    parts,
  } as ExtendedUIMessage;
}

function makeUserMessage(text = 'hello'): ExtendedUIMessage {
  return {
    id: randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text }],
  } as ExtendedUIMessage;
}

const SUCCESS_RESULT: StepCompleteEvent = {
  shouldContinue: true,
  forceNextStep: false,
  fatalError: false,
  fatalErrorReason: null,
  generationFailed: false,
  generation: null,
  toolCalls: [],
  modelFallbackOccurred: false,
  requestRejected: false,
};

// --- mocks ---

vi.mock('./generation-runner', () => ({
  createGenerationRunner: vi.fn(() => ({
    run: vi.fn(async () => SUCCESS_RESULT),
    abort: vi.fn(),
    abortTools: vi.fn(),
  })),
}));
vi.mock('../utils/check-and-fix-history', () => ({
  checkAndFixHistory: vi.fn(() => ({ repaired: [] })),
}));
vi.mock('../utils/convert-to-model-messages', () => ({
  convertToModelMessagesExtended: vi.fn(),
}));

function makeDeps(overrides: Partial<StepDependencies> = {}): StepDependencies {
  const config =
    overrides.config ??
    ({
      resolveModel: vi.fn(() => ({ providerOptions: undefined })),
      resolveModelInfo: vi.fn(() => ({
        displayName: 'Test Model',
        contextSize: 128_000,
        inputCapabilities: {},
      })),
    } as never);
  const modelResolver =
    overrides.modelResolver ??
    ({
      ...makeModelResolver(),
      resolveModel: vi.fn((entry) => config.resolveModel(entry)),
      resolveModelInfo: vi.fn((entry) => config.resolveModelInfo(entry)),
    } as never);
  return {
    logger,
    turnContext: context.active(),
    messages: [],
    extensionHandler: makeExtensionHandler() as never,
    modelResolver,
    fallbackManager: makeFallbackManager() as never,
    config,
    turnInitialFallbackIndex: 0,
    sessionId: 'test-session-id',
    basePrompt: 'mock system prompt',
    ...overrides,
  };
}

function setupDefaultMocks() {
  vi.mocked(checkAndFixHistory).mockImplementation(() => ({ repaired: [] }));
  vi.mocked(convertToModelMessagesExtended).mockResolvedValue([]);
}

// --- tests ---

describe('Step — memory annotation preparation', () => {
  it('defers generation instead of failing fatally when preparation cannot commit', async () => {
    setupDefaultMocks();
    const deps = makeDeps({ messages: [makeUserMessage()] });
    vi.mocked(
      deps.extensionHandler.prepareHistoryAnnotations,
    ).mockRejectedValue(new Error('History changed repeatedly'));
    const result = await createStep(deps).run();
    expect(result).toMatchObject({
      shouldContinue: true,
      fatalError: false,
      generationFailed: true,
    });
    expect(convertToModelMessagesExtended).not.toHaveBeenCalled();
  });
});

describe('Step — effort snapshot', () => {
  it.each(['shadow', 'automatic'] as const)(
    '%s only changes wire controls when automatic',
    async (mode) => {
      vi.clearAllMocks();
      setupDefaultMocks();
      const summary = {
        durationMs: 1,
        classifierStatus: 'skipped' as const,
        reactions: [],
      };
      const instinctRunner: InstinctRunner = {
        lastSummary: summary,
        run: vi.fn(async () => ({
          status: 'ready' as const,
          summary,
          persistent: [],
          provisional: [],
          ephemeral: [],
          effort: { intent: 'low' as const, mode, reason: 'routine' },
          commit: vi.fn(),
        })),
      };
      const modelOptions = { openai: { unrelated: 'original' } };
      const effortOptions = {
        openai: { unrelated: 'original', reasoningEffort: 'low' },
      };
      const resolver = {
        ...makeModelResolver(),
        resolveModel: vi.fn(() => ({
          providerId: 'test',
          providerType: 'openai',
          modelId: 'o3',
          settings: {},
          providerOptions: modelOptions,
          contextSize: 128000,
          contextSizeSource: 'user' as const,
          capabilities: {},
          inputCapabilities: {},
        })),
        resolveModelInfo: vi.fn(() => ({
          displayName: undefined,
          contextSize: 128000,
          contextSizeSource: 'user' as const,
          capabilities: {},
          inputCapabilities: {},
        })),
        resolveInstinctCandidates: vi.fn(() => []),
        resolveEffort: vi.fn(() => ({
          identity: {
            providerId: 'test',
            providerType: 'openai',
            modelId: 'o3',
          },
          requested: 'low' as const,
          status: 'exact' as const,
          reasoning: 'low' as const,
          reason: 'portable-level',
          providerOptions: effortOptions,
        })),
      };
      await createStep(
        makeDeps({
          messages: [makeUserMessage()],
          modelResolver: resolver,
          instinctRunner,
        }),
      ).run();
      const args = vi.mocked(createGenerationRunner).mock.calls.at(-1)?.[0];
      expect(args).toBeDefined();
      expect(args?.reasoning).toBe(mode === 'automatic' ? 'low' : undefined);
      expect(args?.providerOptions).toEqual(
        mode === 'automatic' ? effortOptions : modelOptions,
      );
    },
  );
});

describe('Step — served context window', () => {
  it('asks for the served window before it reads the model window', async () => {
    vi.clearAllMocks();
    setupDefaultMocks();
    const resolver = makeModelResolver();
    const refreshServedContextSize = vi.fn(
      async (_entry: unknown, _signal?: AbortSignal) => undefined,
    );
    await createStep(
      makeDeps({
        messages: [makeUserMessage()],
        modelResolver: { ...resolver, refreshServedContextSize } as never,
      }),
    ).run();

    const [entry, signal] = refreshServedContextSize.mock.calls[0] ?? [];
    const resolvedEntry: unknown = (
      resolver.resolveModelInfo.mock.calls as unknown[][]
    )[0]?.[0];
    expect(entry).toBe(resolvedEntry);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(refreshServedContextSize.mock.invocationCallOrder[0]).toBeLessThan(
      resolver.resolveModelInfo.mock.invocationCallOrder[0] ?? 0,
    );
  });
});

describe('Step — extension skip', () => {
  it('keeps new canonical history when an extension skips without removing it', async () => {
    vi.clearAllMocks();
    setupDefaultMocks();
    const messages = [makeUserMessage('Keep this for later')];
    const original = structuredClone(messages);
    const handler = makeExtensionHandler();
    handler.shouldRunStep.mockReturnValue(false);
    const result = await createStep(
      makeDeps({ messages, extensionHandler: handler as never }),
    ).run();
    expect(result).toMatchObject({ shouldContinue: false, generation: null });
    expect(messages).toEqual(original);
    expect(createGenerationRunner).not.toHaveBeenCalled();
    expect(handler.runStepCompleteHooks).toHaveBeenCalledOnce();
  });

  it('allows history removal and skips hooks, repair, instinct, model resolution and generation', async () => {
    vi.clearAllMocks();
    setupDefaultMocks();
    const messages = [makeUserMessage()];
    const handler = makeExtensionHandler();
    handler.shouldRunStep.mockImplementation(() => {
      messages.splice(0);
      return false;
    });
    const deps = makeDeps({ messages, extensionHandler: handler as never });
    const result = await createStep(deps).run();
    expect(messages).toEqual([]);
    expect(result).toMatchObject({
      shouldContinue: false,
      generation: null,
      fatalError: false,
    });
    expect(handler.runStepStartHooks).not.toHaveBeenCalled();
    expect(checkAndFixHistory).not.toHaveBeenCalled();
    expect(handler.hasInstinctParticipants).not.toHaveBeenCalled();
    expect(deps.modelResolver.getLanguageModel).not.toHaveBeenCalled();
    expect(createGenerationRunner).not.toHaveBeenCalled();
    expect(handler.runStepCompleteHooks).toHaveBeenCalledOnce();
  });
});

describe('Step — preparation cancellation and completion', () => {
  const summary: InstinctSummary = {
    durationMs: 1,
    classifierStatus: 'skipped',
    reactions: [],
  };
  function makeInstinct(): InstinctRunner {
    return {
      lastSummary: summary,
      run: vi.fn(async () => ({
        status: 'ready' as const,
        summary,
        persistent: [],
        provisional: [{ type: 'text' as const, text: 'staged context' }],
        ephemeral: [],
        commit: vi.fn(),
      })),
    };
  }
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it.each([
    'start',
    'model',
    'model-error',
    'provisional',
    'history',
    'conversion',
    'context',
    'tools',
  ] as const)(
    'preserves interruption during %s and rolls back provisional context',
    async (phase) => {
      const extensionHandler = makeExtensionHandler();
      const resolver = makeModelResolver();
      const fallbackManager = makeFallbackManager();
      const messages = [makeUserMessage()];
      const instinct = makeInstinct();
      const step = createStep(
        makeDeps({
          messages,
          extensionHandler: extensionHandler as never,
          modelResolver: resolver as never,
          fallbackManager: fallbackManager as never,
          instinctRunner: instinct,
        }),
      );
      const abort = () => step.abortGeneration('inbox_interrupt');
      switch (phase) {
        case 'start':
          extensionHandler.runStepStartHooks.mockImplementation(async () => {
            abort();
          });
          break;
        case 'model':
          resolver.getLanguageModel.mockImplementation(async () => {
            abort();
            return {} as LanguageModel;
          });
          break;
        case 'model-error':
          resolver.getLanguageModel.mockImplementation(async () => {
            abort();
            throw new Error('cancelled model fetch');
          });
          break;
        case 'provisional':
          extensionHandler.getProvisionalStepContext.mockImplementation(
            async () => {
              abort();
              return { parts: [] };
            },
          );
          break;
        case 'history':
          extensionHandler.runHistoryTransformers.mockImplementation(
            async (history) => {
              abort();
              return { history, flags: {} };
            },
          );
          break;
        case 'conversion':
          vi.mocked(convertToModelMessagesExtended).mockImplementation(
            async () => {
              abort();
              return [];
            },
          );
          break;
        case 'context':
          extensionHandler.runContextTransformers.mockImplementation(
            async (history) => {
              abort();
              return { history, flags: {} };
            },
          );
          break;
        case 'tools':
          extensionHandler.getSystemPromptParts.mockImplementation(() => {
            abort();
            return [];
          });
          break;
      }
      const result = await step.run();
      expect(result).toMatchObject({
        shouldContinue: true,
        instinctAborted: true,
        generation: null,
        generationFailed: false,
        modelFallbackOccurred: false,
        fatalError: false,
      });
      expect(createGenerationRunner).not.toHaveBeenCalled();
      expect(fallbackManager.fallbackToNextModel).not.toHaveBeenCalled();
      expect(messages).toHaveLength(1);
      const { generationCause: _cause, ...hookEvent } = result;
      expect(
        extensionHandler.runStepCompleteHooks,
      ).toHaveBeenCalledExactlyOnceWith(hookEvent);
      expect(result.instinct).toEqual(phase === 'start' ? undefined : summary);
    },
  );

  it.each(['session_shutdown', 'generation_lane_quiesce'])(
    'handles %s while resolving the model without starting generation',
    async (reason) => {
      const resolver = makeModelResolver();
      const step = createStep(
        makeDeps({
          messages: [makeUserMessage()],
          modelResolver: resolver as never,
          instinctRunner: makeInstinct(),
        }),
      );
      resolver.getLanguageModel.mockImplementation(async () => {
        step.abortGeneration(reason);
        return {} as LanguageModel;
      });
      const result = await step.run();
      expect(result.shouldContinue).toBe(reason !== 'session_shutdown');
      expect(result.instinctAborted).toBe(true);
      expect(createGenerationRunner).not.toHaveBeenCalled();
    },
  );

  it('honours cancellation even when instinct is disabled', async () => {
    const resolver = makeModelResolver();
    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        modelResolver: resolver as never,
      }),
    );
    resolver.getLanguageModel.mockImplementation(async () => {
      step.abortGeneration('inbox_interrupt');
      return {} as LanguageModel;
    });
    expect(await step.run()).toMatchObject({
      shouldContinue: true,
      instinctAborted: true,
    });
    expect(createGenerationRunner).not.toHaveBeenCalled();
  });

  it.each(['model', 'provisional', 'history', 'context'] as const)(
    'includes the committed instinct summary on %s failure',
    async (phase) => {
      const extensionHandler = makeExtensionHandler();
      const resolver = makeModelResolver();
      const failure = new Error('preparation failure');
      switch (phase) {
        case 'model':
          resolver.getLanguageModel.mockRejectedValue(failure);
          break;
        case 'provisional':
          extensionHandler.getProvisionalStepContext.mockRejectedValue(failure);
          break;
        case 'history':
          extensionHandler.runHistoryTransformers.mockRejectedValue(failure);
          break;
        case 'context':
          extensionHandler.runContextTransformers.mockRejectedValue(failure);
          break;
      }
      const messages = [makeUserMessage()];
      const step = createStep(
        makeDeps({
          messages,
          extensionHandler: extensionHandler as never,
          modelResolver: resolver as never,
          instinctRunner: makeInstinct(),
        }),
      );
      const result = await step.run();
      expect(result.instinct).toEqual(summary);
      expect(result.modelFallbackOccurred).toBe(phase === 'model');
      expect(result.fatalError).toBe(phase !== 'model');
      expect(messages).toHaveLength(1);
      const { generationCause: _cause, ...hookEvent } = result;
      expect(
        extensionHandler.runStepCompleteHooks,
      ).toHaveBeenCalledExactlyOnceWith(hookEvent);
      expect(createGenerationRunner).not.toHaveBeenCalled();
    },
  );
});

describe('Step — decision: skip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('returns { shouldContinue: false } when no messages exist', async () => {
    const step = createStep(makeDeps({ messages: [] }));
    const result = await step.run();
    expect(result).toEqual({
      shouldContinue: false,
      forceNextStep: false,
      fatalError: false,
      fatalErrorReason: null,
      generationFailed: false,
      generation: null,
      toolCalls: [],
      modelFallbackOccurred: false,
      requestRejected: false,
    });
    expect(createGenerationRunner).not.toHaveBeenCalled();
  });

  it('returns { shouldContinue: false } when last assistant message has no tool calls', async () => {
    const step = createStep(
      makeDeps({
        messages: [
          makeUserMessage(),
          makeAssistantMessage([{ type: 'text', text: 'hi' }]),
        ],
      }),
    );
    const result = await step.run();
    expect(result).toEqual({
      shouldContinue: false,
      forceNextStep: false,
      fatalError: false,
      fatalErrorReason: null,
      generationFailed: false,
      generation: null,
      toolCalls: [],
      modelFallbackOccurred: false,
      requestRejected: false,
    });
    expect(createGenerationRunner).not.toHaveBeenCalled();
  });

  it('proceeds when last assistant has unresolved tool calls — checkAndFixHistory repairs them first', async () => {
    // checkAndFixHistory runs before the step decision and converts
    // intermediate states (input-streaming, input-available) to
    // output-error. This prevents a stale tool call from permanently
    // sticking the session.
    vi.mocked(checkAndFixHistory).mockImplementation((history) => {
      const repaired: HistoryRepairInfo[] = [];
      for (const msg of history) {
        for (const p of msg.parts) {
          if (
            isToolUIPart(p) &&
            p.state !== 'output-available' &&
            p.state !== 'output-denied' &&
            p.state !== 'output-error'
          ) {
            const prev = p.state;
            (p as Record<string, unknown>).state = 'output-error';
            (p as Record<string, unknown>).errorText =
              'The tool call was not executed for unknown reasons. Try again.';
            repaired.push({
              kind: 'unfinished',
              messageId: msg.id,
              partType: p.type,
              toolCallId: p.toolCallId,
              previousState: prev,
              newState: 'output-error',
              errorText:
                'The tool call was not executed for unknown reasons. Try again.',
            });
          }
        }
      }
      return { repaired };
    });

    const step = createStep(
      makeDeps({
        messages: [
          makeUserMessage(),
          makeAssistantMessage([makeToolPart('call-1', 'input-streaming')]),
        ],
      }),
    );
    const result = await step.run();

    expect(result.shouldContinue).toBe(true);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
    expect(checkAndFixHistory).toHaveBeenCalled();
  });
});

describe('Step — decision: proceed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('proceeds when last message is a user message', async () => {
    const step = createStep(makeDeps({ messages: [makeUserMessage()] }));
    const result = await step.run();

    expect(result.shouldContinue).toBe(true);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
  });

  it('proceeds when last assistant message has all tool calls resolved', async () => {
    const step = createStep(
      makeDeps({
        messages: [
          makeUserMessage(),
          makeAssistantMessage([makeToolPart('call-1', 'output-available')]),
        ],
      }),
    );
    const result = await step.run();

    expect(result.shouldContinue).toBe(true);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
  });

  it('proceeds when voice filler is spoken while a tool call runs', async () => {
    const step = createStep(
      makeDeps({
        messages: [
          makeUserMessage('Take a screenshot of the desktop'),
          makeAssistantMessage([
            makeToolPart('screenshot', 'output-available'),
          ]),
          ...[
            "I'll alert you the instant the desktop view is ready.",
            'The machine is back up, just establishing the final connection.',
          ].map((text) => {
            const transcript = new OpenRealtimeTranscript('call');
            transcript.append({
              speaker: 'assistant',
              text,
              timestamp: '2026-12-10T13:56:53.405Z',
            });
            return transcript.render();
          }),
        ],
      }),
    );
    const result = await step.run();

    expect(result.shouldContinue).toBe(true);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
  });

  it('proceeds when last assistant message has tool calls in output-denied state', async () => {
    const step = createStep(
      makeDeps({
        messages: [
          makeUserMessage(),
          makeAssistantMessage([makeToolPart('call-1', 'output-denied')]),
        ],
      }),
    );
    const result = await step.run();

    expect(result.shouldContinue).toBe(true);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
  });

  it('proceeds when last assistant has mixed resolved states (output-available + output-denied)', async () => {
    const step = createStep(
      makeDeps({
        messages: [
          makeUserMessage(),
          makeAssistantMessage([
            makeToolPart('call-1', 'output-available'),
            makeToolPart('call-2', 'output-denied'),
          ]),
        ],
      }),
    );
    const result = await step.run();

    expect(result.shouldContinue).toBe(true);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
  });

  it('proceeds when last assistant has mixed resolved and unresolved tool calls — repair fixes the unresolved ones', async () => {
    // Same as above: checkAndFixHistory runs before the decision and
    // converts the input-streaming part to output-error, so all tool
    // calls end up resolved and the step proceeds.
    vi.mocked(checkAndFixHistory).mockImplementation((history) => {
      const repaired: HistoryRepairInfo[] = [];
      for (const msg of history) {
        for (const p of msg.parts) {
          if (
            isToolUIPart(p) &&
            p.state !== 'output-available' &&
            p.state !== 'output-denied' &&
            p.state !== 'output-error'
          ) {
            const prev = p.state;
            (p as Record<string, unknown>).state = 'output-error';
            (p as Record<string, unknown>).errorText =
              'The tool call was not executed for unknown reasons. Try again.';
            repaired.push({
              kind: 'unfinished',
              messageId: msg.id,
              partType: p.type,
              toolCallId: p.toolCallId,
              previousState: prev,
              newState: 'output-error',
              errorText:
                'The tool call was not executed for unknown reasons. Try again.',
            });
          }
        }
      }
      return { repaired };
    });

    const step = createStep(
      makeDeps({
        messages: [
          makeUserMessage(),
          makeAssistantMessage([
            makeToolPart('call-1', 'output-available'),
            makeToolPart('call-2', 'input-streaming'),
          ]),
        ],
      }),
    );
    const result = await step.run();

    expect(result.shouldContinue).toBe(true);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
  });
});

describe('Step — extension handler hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('calls runStepStartHooks at the very beginning of run()', async () => {
    const extensionHandler = makeExtensionHandler();
    const callOrder: string[] = [];
    extensionHandler.runStepStartHooks.mockImplementation(async () => {
      callOrder.push('runStepStartHooks');
    });
    extensionHandler.runHistoryTransformers.mockImplementation(
      async (h: ExtendedUIMessage[]) => {
        callOrder.push('runHistoryTransformers');
        return { history: h, flags: {} };
      },
    );

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(extensionHandler.runStepStartHooks).toHaveBeenCalledOnce();
    expect(callOrder.indexOf('runStepStartHooks')).toBeLessThan(
      callOrder.indexOf('runHistoryTransformers'),
    );
  });

  it('settles extension lifecycle state when generation unexpectedly throws', async () => {
    const extensionHandler = makeExtensionHandler();
    const error = new Error('unexpected runner failure');
    const runner = {
      run: vi.fn().mockRejectedValueOnce(error),
      abort: vi.fn(),
      abortTools: vi.fn(),
    };
    vi.mocked(createGenerationRunner).mockReturnValueOnce(runner as never);
    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    await expect(step.run()).rejects.toBe(error);
    expect(extensionHandler.runStepStartHooks).toHaveBeenCalledOnce();
    expect(extensionHandler.runStepCompleteHooks).toHaveBeenCalledOnce();
    expect(extensionHandler.runStepCompleteHooks).toHaveBeenCalledWith(
      expect.objectContaining({
        fatalError: true,
        shouldContinue: false,
        generation: null,
      }),
    );
  });

  it('calls runStepStartHooks even when the step is skipped', async () => {
    const extensionHandler = makeExtensionHandler();

    const step = createStep(
      makeDeps({
        messages: [],
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(extensionHandler.runStepStartHooks).toHaveBeenCalledOnce();
    expect(extensionHandler.runStepCompleteHooks).toHaveBeenCalledOnce();
    expect(extensionHandler.runHistoryTransformers).not.toHaveBeenCalled();
  });

  it('calls runHistoryTransformers with a structuredClone of the messages', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.runHistoryTransformers.mockImplementation(
      async (h: ExtendedUIMessage[]) => {
        // Mutate the input — should NOT affect the original
        h.push(makeUserMessage('injected'));
        return { history: h, flags: {} };
      },
    );

    const originalMessages = [makeUserMessage('hello')];
    const step = createStep(
      makeDeps({
        messages: originalMessages,
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(extensionHandler.runHistoryTransformers).toHaveBeenCalledOnce();
    // Original must not be mutated
    expect(originalMessages).toHaveLength(1);
    expect(originalMessages[0]?.parts[0]).toEqual({
      type: 'text',
      text: 'hello',
    });
  });

  it('calls runContextTransformers with the converted model messages', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.runContextTransformers.mockResolvedValue({
      history: [],
      flags: {},
    });

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(extensionHandler.runContextTransformers).toHaveBeenCalledOnce();
  });

  it('uses the history from runHistoryTransformers for conversion', async () => {
    const extensionHandler = makeExtensionHandler();
    const preProcessedHistory = [makeUserMessage('pre-processed')];
    extensionHandler.runHistoryTransformers.mockResolvedValue({
      history: preProcessedHistory,
      flags: {},
    });

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(convertToModelMessagesExtended).toHaveBeenCalledWith(
      preProcessedHistory,
      expect.anything(),
      expect.any(Function),
    );
  });

  it('uses the model messages from runContextTransformers for generation', async () => {
    const extensionHandler = makeExtensionHandler();
    const postProcessedMessages = [
      { role: 'user', content: [{ type: 'text', text: 'post' }] },
    ] as never;
    extensionHandler.runContextTransformers.mockResolvedValue({
      history: postProcessedMessages,
      flags: {},
    });

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    const createCall = vi.mocked(createGenerationRunner).mock.calls[0]?.[0];
    expect(createCall?.modelMessages).toBe(postProcessedMessages);
  });
});

describe('Step — provisional step context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it.each([
    'user',
    'output-available',
    'output-denied',
    'output-error',
    'approval-responded',
  ])(
    'captures %s history before provisional context and rolls back on completion',
    async (state) => {
      const original =
        state === 'user'
          ? makeUserMessage()
          : makeAssistantMessage([makeToolPart('call-1', state)]);
      const messages = [original];
      const extensionHandler = makeExtensionHandler();
      const parts = [{ type: 'text' as const, text: 'additional context' }];
      extensionHandler.getProvisionalStepContext.mockResolvedValue({
        parts: parts as never[],
      });
      const result: StepCompleteEvent = {
        ...SUCCESS_RESULT,
        shouldContinue: false,
        generation: {
          modelId: 'model-a',
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 0 } as never,
        },
      };
      vi.mocked(createGenerationRunner).mockImplementationOnce((deps) => {
        expect(deps.allowEmptyStop).toBe(state !== 'user');
        expect(messages.at(-1)).toMatchObject({ role: 'user', parts });
        expect(messages).toHaveLength(2);
        return {
          run: vi.fn(async () => result),
          abort: vi.fn(),
          abortTools: vi.fn(),
        } as never;
      });
      expect(
        await createStep(
          makeDeps({
            messages,
            extensionHandler: extensionHandler as never,
          }),
        ).run(),
      ).toEqual(result);
      expect(createGenerationRunner).toHaveBeenCalledOnce();
      expect(messages).toEqual([original]);
    },
  );

  const replyOptional = (): ExtendedUIMessage => ({
    ...makeUserMessage('todos'),
    metadata: { replyOptional: true },
  });

  it.each([
    { name: 'reply-optional input', tail: [replyOptional()], allowed: true },
    {
      name: 'stacked reply-optional input',
      tail: [replyOptional(), replyOptional()],
      allowed: true,
    },
    {
      name: 'reply-optional input after an answer',
      tail: [makeUserMessage(), makeAssistantMessage(), replyOptional()],
      allowed: true,
    },
    {
      name: 'reply-optional input mixed with user input',
      tail: [replyOptional(), makeUserMessage()],
      allowed: false,
    },
    {
      name: 'user input before reply-optional input',
      tail: [makeUserMessage(), replyOptional()],
      allowed: false,
    },
  ])('allows an empty stop for $name: $allowed', async ({ tail, allowed }) => {
    await createStep(makeDeps({ messages: [...tail] })).run();
    expect(
      vi.mocked(createGenerationRunner).mock.calls[0]?.[0].allowEmptyStop,
    ).toBe(allowed);
  });

  it('allows an empty stop when marked instinct context follows reply-optional input', async () => {
    const context: ExtendedUIMessage = {
      ...makeUserMessage('context'),
      metadata: { replyOptional: true },
    };
    await createStep(makeDeps({ messages: [replyOptional(), context] })).run();
    expect(
      vi.mocked(createGenerationRunner).mock.calls[0]?.[0].allowEmptyStop,
    ).toBe(true);
  });

  it('decides on an empty stop before this step commits instinct messages', async () => {
    const committed = makeUserMessage('committed by instinct');
    const instinctRunner = {
      lastSummary: null,
      run: vi.fn(async () => ({
        status: 'ready',
        summary: {},
        persistent: [],
        provisional: [],
        ephemeral: [],
        commit: (messages: ExtendedUIMessage[]) => {
          messages.push(committed);
        },
      })),
    } as unknown as InstinctRunner;
    await createStep(
      makeDeps({ messages: [replyOptional()], instinctRunner }),
    ).run();
    const deps = vi.mocked(createGenerationRunner).mock.calls[0]?.[0];
    expect(deps?.messages).toContain(committed);
    expect(deps?.allowEmptyStop).toBe(true);
  });

  it('continues a compacted tool-heavy turn with its audio prompt and clock in the header', async () => {
    const now = Math.floor(Date.now() / 1000);
    const old = makeUserMessage('previous turn');
    old.parts.push(
      { type: 'data-time', data: { timestamp: now, tz: 'UTC' } } as never,
      { type: 'data-timezone', data: { timestamp: now, tz: 'UTC' } } as never,
    );
    const active = makeUserMessage('Act on this voice message');
    active.parts.push({
      type: 'file',
      mediaType: 'audio/ogg',
      url: 'data:audio/ogg;base64,YXVkaW8=',
    });
    const tail = [
      active,
      ...Array.from({ length: 15 }, (_, i) =>
        makeAssistantMessage([
          {
            type: 'dynamic-tool',
            toolName: 'read',
            toolCallId: `call-${i}`,
            state: 'output-available',
            input: { i },
            output: `result ${i}`,
          },
        ]),
      ),
    ];
    const messages = [
      old,
      makeAssistantMessage([{ type: 'text', text: 'previous answer' }]),
      ...tail,
    ];
    const time = createTimeExt({
      timezone: 'UTC',
      timeUpdatePeriod: 300,
    }).create({} as ExtensionDeps);
    const extensionHandler = makeExtensionHandler();
    const manager = createCheckpointManager({
      logger,
      span: makeTestSpan(),
      messages,
      extensionHandler: () => ({
        collectCheckpointCarry: async (dropped) => {
          if (!time.getCheckpointCarry)
            throw new Error('Time extension must provide checkpoint carry');
          const carry = await time.getCheckpointCarry(dropped);
          if (!carry) throw new Error('Expected time checkpoint carry');
          return carry;
        },
        runCheckpointApplyingHooks: async () => ({ defer: false }),
      }),
      recorder: {
        commitCheckpoint: vi.fn(async () => {}),
        markTrimmed: vi.fn(),
      } as unknown as SessionHistoryRecorder,
      onApplied: vi.fn(),
    });
    const compaction = createContextCompactionExt.create({
      logger,
      config: { getModelSelection: () => ['test:model'] },
      modelResolver: { resolveModelInfo: () => ({ contextSize: 20_000 }) },
      getSessionModels: () => ['test:model'],
      sessionContext: { kind: 'default', name: 'main', sessionId: 'step' },
      getHistory: () => messages,
      checkpoints: manager,
      generateText: vi.fn(async () => ({
        success: true,
        text: 'Previous work summarized',
      })),
    } as unknown as ExtensionDeps);
    if (!compaction.onStepComplete)
      throw new Error('Compaction extension must provide onStepComplete');
    await compaction.onStepComplete({
      ...SUCCESS_RESULT,
      generation: {
        modelId: 'test:model',
        finishReason: 'tool-calls',
        usage: { inputTokens: 100_000 } as never,
      },
    });
    await vi.waitFor(() => expect(manager.hasPending).toBe(true));
    await manager.applyPending();
    expect(messages.slice(1)).toEqual(tail);

    Object.assign(extensionHandler, {
      getProvisionalStepContext: vi.fn(
        async (history: readonly ExtendedUIMessage[]) => {
          if (!time.getProvisionalStepContext)
            throw new Error('Time extension must provide step context');
          const context = await time.getProvisionalStepContext(
            history,
            {} as never,
          );
          if (!context) throw new Error('Expected time step context');
          return context;
        },
      ),
    });
    extensionHandler.getDataPartTransformers.mockReturnValue({
      ...CHECKPOINT_DATA_PART_TRANSFORMERS,
      ...time.dataPartTransformers,
    });
    const actual = await vi.importActual<
      typeof import('../utils/convert-to-model-messages')
    >('../utils/convert-to-model-messages');
    vi.mocked(convertToModelMessagesExtended).mockImplementationOnce(
      actual.convertToModelMessagesExtended,
    );
    await createStep(
      makeDeps({ messages, extensionHandler: extensionHandler as never }),
    ).run();

    const generationCall = vi.mocked(createGenerationRunner).mock.calls.at(-1);
    if (!generationCall) throw new Error('Expected a generation runner call');
    const modelMessages = generationCall[0].modelMessages;
    expect(modelMessages[0]).toMatchObject({
      role: 'user',
      content: [
        {
          type: 'text',
          text: '# summary\ncontent: |\n~ Previous work summarized\n\n',
        },
        { type: 'text', text: expect.stringContaining('# time ') },
        { type: 'text', text: expect.stringContaining('# timezone UTC') },
      ],
    });
    expect(modelMessages[1]).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: 'Act on this voice message' },
        { type: 'file', mediaType: 'audio/ogg' },
      ],
    });
    expect(modelMessages.at(-1)?.role).toBe('tool');
    expect(
      modelMessages.filter((message) => message.role === 'tool'),
    ).toHaveLength(15);
    expect(
      modelMessages.filter((message) => message.role === 'user'),
    ).toHaveLength(2);
    expect(messages.slice(1)).toEqual(tail);
  });

  it('calls getProvisionalStepContext after model resolution with messages and resolved model', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.getProvisionalStepContext.mockResolvedValue({ parts: [] });
    const fallbackManager = makeFallbackManager();
    fallbackManager.getChatModelEntry.mockReturnValue({
      providerId: 'remote',
      modelId: 'gpt-4o',
    } as never);
    const messages = [makeUserMessage()];

    const step = createStep(
      makeDeps({
        messages,
        extensionHandler: extensionHandler as never,
        fallbackManager: fallbackManager as never,
      }),
    );
    await step.run();

    expect(extensionHandler.getProvisionalStepContext).toHaveBeenCalledOnce();
    const callArgs = extensionHandler.getProvisionalStepContext.mock
      .calls[0] as unknown as [ExtendedUIMessage[], { modelId: string }];
    expect(callArgs[0]).toBe(messages);
    expect(callArgs[1]).toMatchObject({ modelId: 'gpt-4o' });
  });

  it('retains successfully consumed provisional context in canonical history', async () => {
    const extensionHandler = makeExtensionHandler();
    const ctxPart = {
      type: 'data-time',
      data: { timestamp: 100, tz: 'UTC' },
    } as never;
    extensionHandler.getProvisionalStepContext.mockResolvedValue({
      parts: [ctxPart],
    });

    const messages = [makeUserMessage('hello')];
    const step = createStep(
      makeDeps({
        messages,
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    // The original messages array should now have 2 entries
    expect(messages).toHaveLength(2);
    expect(messages[1]?.role).toBe('user');
    expect(messages[1]?.parts).toEqual([ctxPart]);
  });

  it('appends provisional context before generation starts', async () => {
    const extensionHandler = makeExtensionHandler();
    const ctxPart = {
      type: 'data-time',
      data: { timestamp: 100, tz: 'UTC' },
    } as never;
    extensionHandler.getProvisionalStepContext.mockResolvedValue({
      parts: [ctxPart],
    });

    const messages = [makeUserMessage('hello')];
    vi.mocked(createGenerationRunner).mockImplementationOnce(
      () =>
        ({
          run: vi.fn(async () => {
            expect(messages).toHaveLength(2);
            expect(messages[1]?.role).toBe('user');
            expect(messages[1]?.parts).toEqual([ctxPart]);
            return SUCCESS_RESULT;
          }),
          abort: vi.fn(),
          abortTools: vi.fn(),
        }) as never,
    );

    await createStep(
      makeDeps({ messages, extensionHandler: extensionHandler as never }),
    ).run();
  });

  it('does not append when getProvisionalStepContext returns empty parts', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.getProvisionalStepContext.mockResolvedValue({
      parts: [],
    });

    const messages = [makeUserMessage('hello')];
    const step = createStep(
      makeDeps({
        messages,
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(messages).toHaveLength(1);
  });

  it('removes provisional context when generation fails', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.getProvisionalStepContext.mockResolvedValue({
      parts: [
        { type: 'data-time', data: { timestamp: 200, tz: 'UTC' } } as never,
      ],
    });
    vi.mocked(createGenerationRunner).mockImplementationOnce(
      () =>
        ({
          run: vi.fn(async () => ({
            ...SUCCESS_RESULT,
            shouldContinue: false,
            generationFailed: true,
          })),
          abort: vi.fn(),
          abortTools: vi.fn(),
        }) as never,
    );
    const original = makeUserMessage('hello');
    const messages = [original];

    await createStep(
      makeDeps({ messages, extensionHandler: extensionHandler as never }),
    ).run();

    expect(messages).toEqual([original]);
  });

  it('removes provisional context when generation falls back to a new step', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.getProvisionalStepContext.mockResolvedValue({
      parts: [
        { type: 'data-time', data: { timestamp: 200, tz: 'UTC' } } as never,
      ],
    });
    vi.mocked(createGenerationRunner).mockImplementationOnce(
      () =>
        ({
          run: vi.fn(async () => ({
            ...SUCCESS_RESULT,
            modelFallbackOccurred: true,
            requestRejected: false,
          })),
          abort: vi.fn(),
          abortTools: vi.fn(),
        }) as never,
    );
    const original = makeUserMessage('hello');
    const messages = [original];

    await createStep(
      makeDeps({ messages, extensionHandler: extensionHandler as never }),
    ).run();

    expect(messages).toEqual([original]);
  });

  it('cancels with fatalError when getProvisionalStepContext throws', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.getProvisionalStepContext.mockRejectedValue(
      new Error('provisional context failed'),
    );

    const messages = [makeUserMessage('hello')];
    const step = createStep(
      makeDeps({
        messages,
        extensionHandler: extensionHandler as never,
      }),
    );
    const result = await step.run();

    expect(result.fatalError).toBe(true);
    expect(result.shouldContinue).toBe(false);
    expect(createGenerationRunner).not.toHaveBeenCalled();
    expect(extensionHandler.runStepCompleteHooks).toHaveBeenCalledOnce();
  });

  it('does not mutate history when getProvisionalStepContext returns empty parts and no replacement', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.getProvisionalStepContext.mockResolvedValue({
      parts: [],
    });

    const messages = [makeUserMessage('hello')];
    const step = createStep(
      makeDeps({
        messages,
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts[0]).toEqual({
      type: 'text',
      text: 'hello',
    });
  });
});

describe('Step — transformer error cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('cancels the step with fatalError when runHistoryTransformers throws', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.runHistoryTransformers.mockRejectedValue(
      new Error('history transformer failed'),
    );

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    const result = await step.run();

    expect(result.fatalError).toBe(true);
    expect(result.shouldContinue).toBe(false);
    expect(result.generation).toBeNull();
    expect(createGenerationRunner).not.toHaveBeenCalled();
    // Hooks still fire on the cancel path.
    expect(extensionHandler.runStepCompleteHooks).toHaveBeenCalledOnce();
    expect(extensionHandler.runContextTransformers).not.toHaveBeenCalled();
  });

  it('cancels the step with fatalError when runContextTransformers throws', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.runHistoryTransformers.mockResolvedValue({
      history: [],
      flags: {},
    });
    extensionHandler.runContextTransformers.mockRejectedValue(
      new Error('context transformer failed'),
    );

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    const result = await step.run();

    expect(result.fatalError).toBe(true);
    expect(result.shouldContinue).toBe(false);
    expect(result.generation).toBeNull();
    expect(createGenerationRunner).not.toHaveBeenCalled();
    // Hooks still fire on the cancel path.
    expect(extensionHandler.runStepCompleteHooks).toHaveBeenCalledOnce();
  });

  it('does not cancel when transformers succeed', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.runHistoryTransformers.mockResolvedValue({
      history: [],
      flags: {},
    });
    extensionHandler.runContextTransformers.mockResolvedValue({
      history: [],
      flags: {},
    });

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    const result = await step.run();

    expect(result.fatalError).toBe(false);
    expect(createGenerationRunner).toHaveBeenCalledOnce();
  });
});

describe('Step — compacted flag propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('passes compacted=false to GenerationRunner when no extension flag is set', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.runHistoryTransformers.mockResolvedValue({
      history: [],
      flags: {},
    });

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    const createCall = vi.mocked(createGenerationRunner).mock.calls[0]?.[0];
    expect(createCall?.compacted).toBe(false);
  });

  it('passes compacted=true when runHistoryTransformers sets hasCompacted flag', async () => {
    const extensionHandler = makeExtensionHandler();
    extensionHandler.runHistoryTransformers.mockResolvedValue({
      history: [],
      flags: { hasCompacted: true },
    });

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    const createCall = vi.mocked(createGenerationRunner).mock.calls[0]?.[0];
    expect(createCall?.compacted).toBe(true);
  });
});

describe('Step — model selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('fetches the model from modelResolver using fallbackManager.getChatModelEntry', async () => {
    const modelResolver = makeModelResolver();
    const fallbackManager = makeFallbackManager();
    const reference = {
      providerId: 'anthropic-main',
      modelId: 'claude-3',
    };
    fallbackManager.getChatModelEntry.mockReturnValue(reference as never);

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        modelResolver: modelResolver as never,
        fallbackManager: fallbackManager as never,
      }),
    );
    await step.run();

    expect(fallbackManager.getChatModelEntry).toHaveBeenCalled();
    expect(modelResolver.getLanguageModel).toHaveBeenCalledWith(reference);
  });

  it('reports unusable models and advances to the next fallback', async () => {
    const modelResolver = makeModelResolver();
    modelResolver.getLanguageModel.mockRejectedValue(
      new Error('unsupported model format'),
    );
    const fallbackManager = makeFallbackManager();
    fallbackManager.getChatModelEntry.mockReturnValue({
      providerId: 'speech',
      modelId: 'text-to-speech',
    } as never);
    const extensionHandler = makeExtensionHandler();

    const result = await createStep(
      makeDeps({
        messages: [makeUserMessage()],
        modelResolver: modelResolver as never,
        fallbackManager: fallbackManager as never,
        extensionHandler: extensionHandler as never,
      }),
    ).run();

    expect(fallbackManager.fallbackToNextModel).toHaveBeenCalledOnce();
    expect(result).toEqual({
      generationFailure: expect.objectContaining({
        category: 'configuration',
        providerId: 'speech',
        modelId: 'text-to-speech',
        providerType: null,
      }),
      generationCause: expect.any(Error),
      shouldContinue: true,
      forceNextStep: false,
      fatalError: false,
      fatalErrorReason: null,
      generationFailed: false,
      generation: null,
      toolCalls: [],
      modelFallbackOccurred: true,
      requestRejected: false,
    });
    const { generationCause: _cause, ...hookEvent } = result;
    expect(extensionHandler.runStepCompleteHooks).toHaveBeenCalledWith(
      hookEvent,
    );
    expect(
      (
        vi.mocked(extensionHandler.runStepCompleteHooks).mock
          .calls as unknown[][]
      )[0]?.[0],
    ).not.toHaveProperty('generationCause');
    expect(createGenerationRunner).not.toHaveBeenCalled();
  });

  it('fetches the model BEFORE calling runHistoryTransformers', async () => {
    const extensionHandler = makeExtensionHandler();
    const modelResolver = makeModelResolver();
    const fallbackManager = makeFallbackManager();
    fallbackManager.getChatModelEntry.mockReturnValue(
      'model:claude-3' as never,
    );

    const callOrder: string[] = [];
    modelResolver.getLanguageModel.mockImplementation(async () => {
      callOrder.push('modelResolver.getLanguageModel');
      return {} as LanguageModel;
    });
    extensionHandler.runHistoryTransformers.mockImplementation(
      async (h: ExtendedUIMessage[]) => {
        callOrder.push('runHistoryTransformers');
        return { history: h, flags: {} };
      },
    );

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        modelResolver: modelResolver as never,
        fallbackManager: fallbackManager as never,
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(callOrder.indexOf('modelResolver.getLanguageModel')).toBeLessThan(
      callOrder.indexOf('runHistoryTransformers'),
    );
  });
});

describe('Step — ResolvedModel passing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('passes the correct ResolvedModel to runHistoryTransformers', async () => {
    const extensionHandler = makeExtensionHandler();
    const fallbackManager = makeFallbackManager();
    fallbackManager.getChatModelEntry.mockReturnValue({
      providerId: 'remote',
      modelId: 'gpt-4o',
    } as never);
    const config = {
      resolveModel: vi.fn(() => ({ providerOptions: undefined })),
      resolveModelInfo: vi.fn(() => ({
        displayName: 'GPT-4o',
        contextSize: 128_000,
        inputCapabilities: {
          image: { mediaTypes: ['image/png'], maxBytes: 1_000_000 },
        },
      })),
    } as never;

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
        fallbackManager: fallbackManager as never,
        config,
      }),
    );
    await step.run();

    expect(extensionHandler.runHistoryTransformers).toHaveBeenCalledOnce();
    const historyCall = extensionHandler.runHistoryTransformers.mock.calls[0];
    expect(historyCall).toBeDefined();
    expect(historyCall?.[1]).toEqual({
      reference: { providerId: 'remote', modelId: 'gpt-4o' },
      modelId: 'gpt-4o',
      displayName: 'GPT-4o',
      contextSize: 128_000,
      inputCapabilities: {
        image: { mediaTypes: ['image/png'], maxBytes: 1_000_000 },
      },
    });
  });

  it('recompiles canonical media history after an ordinary model fallback', async () => {
    const fallbackManager = makeFallbackManager();
    let modelId = 'primary:text-only';
    fallbackManager.getChatModelEntry.mockImplementation(
      () => modelId as never,
    );
    fallbackManager.fallbackToNextModel.mockImplementation(() => {
      modelId = 'fallback:vision';
      return true;
    });

    const image = { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' };
    const audio = { type: 'audio', mimeType: 'audio/ogg', data: 'YXVkaW8=' };
    const messages = [
      {
        ...makeUserMessage(),
        parts: [
          {
            type: 'data-context',
            data: {
              sourceEnv: 'telegram',
              metadata: {},
              content: [image, audio],
            },
          },
        ],
      } as ExtendedUIMessage,
    ];
    const config = {
      resolveModel: vi.fn(() => ({ providerOptions: undefined })),
      resolveModelInfo: vi.fn((selectedModelId: string) => ({
        displayName: selectedModelId,
        contextSize: 128_000,
        inputCapabilities:
          selectedModelId === 'fallback:vision'
            ? {
                image: { mediaTypes: ['image/png'], maxBytes: 1_000_000 },
                audio: { mediaTypes: ['audio/ogg'], maxBytes: 1_000_000 },
              }
            : {},
      })),
    } as never;

    vi.mocked(createGenerationRunner).mockImplementationOnce(
      () =>
        ({
          run: vi.fn(async () => {
            fallbackManager.fallbackToNextModel();
            return { ...SUCCESS_RESULT, modelFallbackOccurred: true };
          }),
          abort: vi.fn(),
          abortTools: vi.fn(),
        }) as never,
    );

    await createStep(
      makeDeps({ messages, fallbackManager: fallbackManager as never, config }),
    ).run();
    await createStep(
      makeDeps({ messages, fallbackManager: fallbackManager as never, config }),
    ).run();

    expect(fallbackManager.fallbackToNextModel).toHaveBeenCalledOnce();
    expect(convertToModelMessagesExtended).toHaveBeenCalledTimes(2);
  });

  it('passes the same ResolvedModel to runContextTransformers', async () => {
    const extensionHandler = makeExtensionHandler();
    const fallbackManager = makeFallbackManager();
    fallbackManager.getChatModelEntry.mockReturnValue({
      providerId: 'remote',
      modelId: 'gpt-4o',
    } as never);
    const config = {
      resolveModel: vi.fn(() => ({ providerOptions: undefined })),
      resolveModelInfo: vi.fn(() => ({
        displayName: 'GPT-4o',
        contextSize: 128_000,
        inputCapabilities: {
          image: { mediaTypes: ['image/png'], maxBytes: 1_000_000 },
        },
      })),
    } as never;

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        extensionHandler: extensionHandler as never,
        fallbackManager: fallbackManager as never,
        config,
      }),
    );
    await step.run();

    expect(extensionHandler.runContextTransformers).toHaveBeenCalledOnce();
    const contextCall = extensionHandler.runContextTransformers.mock.calls[0];
    expect(contextCall).toBeDefined();
    expect(contextCall?.[1]).toEqual({
      reference: { providerId: 'remote', modelId: 'gpt-4o' },
      modelId: 'gpt-4o',
      displayName: 'GPT-4o',
      contextSize: 128_000,
      inputCapabilities: {
        image: { mediaTypes: ['image/png'], maxBytes: 1_000_000 },
      },
    });
  });
});

describe('Step — generation runner deps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('passes turnInitialFallbackIndex and model to createGenerationRunner, not modelResolver', async () => {
    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        turnInitialFallbackIndex: 2,
      }),
    );
    await step.run();

    const createCall = vi.mocked(createGenerationRunner).mock.calls[0]?.[0];
    expect(createCall?.turnInitialFallbackIndex).toBe(2);
    expect(createCall?.model).toBeDefined();
    expect(createCall).not.toHaveProperty('modelResolver');
  });
});

describe('Step — providerOptions flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('passes the model maximum and window advice to createGenerationRunner', async () => {
    const config = {
      resolveModel: vi.fn(() => ({
        providerOptions: undefined,
        maxContextSize: 131_072,
        contextSizeRemediation: 'Raise the window.',
        silentlyTruncatesInput: true,
      })),
      resolveModelInfo: vi.fn(() => ({
        displayName: 'Test',
        contextSize: 4_096,
        inputCapabilities: {},
      })),
    } as never;

    await createStep(makeDeps({ messages: [makeUserMessage()], config })).run();

    expect(vi.mocked(createGenerationRunner).mock.calls[0]?.[0]).toMatchObject({
      contextSize: 4_096,
      maxContextSize: 131_072,
      contextSizeRemediation: 'Raise the window.',
      silentlyTruncatesInput: true,
    });
  });

  it('passes resolved providerOptions to createGenerationRunner', async () => {
    const providerOptions = { openai: { reasoningEffort: 'high' } };
    const config = {
      resolveModel: vi.fn(() => ({ providerOptions })),
      resolveModelInfo: vi.fn(() => ({
        displayName: 'Test',
        contextSize: 128_000,
        inputCapabilities: {},
      })),
    } as never;

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        config,
      }),
    );
    await step.run();

    const createCall = vi.mocked(createGenerationRunner).mock.calls[0]?.[0];
    expect(createCall?.providerOptions).toEqual(providerOptions);
  });

  it('omits providerOptions from createGenerationRunner when resolveModel returns undefined', async () => {
    const config = {
      resolveModel: vi.fn(() => ({ providerOptions: undefined })),
      resolveModelInfo: vi.fn(() => ({
        displayName: 'Test',
        contextSize: 128_000,
        inputCapabilities: {},
      })),
    } as never;

    const step = createStep(
      makeDeps({
        messages: [makeUserMessage()],
        config,
      }),
    );
    await step.run();

    const createCall = vi.mocked(createGenerationRunner).mock.calls[0]?.[0];
    expect(createCall?.providerOptions).toBeUndefined();
  });
});

describe('Step — structuredClone isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('does not mutate original messages when extension mutates the pre-processing history', async () => {
    const originalMessages = [makeUserMessage('hello')];
    const extensionHandler = makeExtensionHandler();

    extensionHandler.runHistoryTransformers.mockImplementation(
      async (h: ExtendedUIMessage[]) => {
        h.push(makeUserMessage('injected by extension'));
        return { history: h, flags: {} };
      },
    );

    const step = createStep(
      makeDeps({
        messages: originalMessages,
        extensionHandler: extensionHandler as never,
      }),
    );
    await step.run();

    expect(originalMessages[0]?.parts[0]).toEqual({
      type: 'text',
      text: 'hello',
    });
    const injectedPresent = originalMessages.some(
      (m) =>
        m.role === 'user' &&
        m.parts.some(
          (p) => p.type === 'text' && p.text === 'injected by extension',
        ),
    );
    expect(injectedPresent).toBe(false);
  });
});

describe('Step — GenerationRunner result passthrough', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('returns the GenerationRunner result directly', async () => {
    const genResult: StepCompleteEvent = {
      shouldContinue: true,
      forceNextStep: true,
      fatalError: false,
      fatalErrorReason: null,
      generationFailed: false,
      generation: {
        modelId: 'test-model',
        finishReason: 'stop',
        usage: { inputTokens: 100, outputTokens: 50 } as never,
      },
      toolCalls: [],
      modelFallbackOccurred: false,
      requestRejected: false,
    };
    vi.mocked(createGenerationRunner).mockReturnValue({
      run: vi.fn(async () => genResult),
      abort: vi.fn(),
      abortTools: vi.fn(),
    } as never);

    const step = createStep(makeDeps({ messages: [makeUserMessage()] }));
    const result = await step.run();

    expect(result).toEqual(genResult);
  });

  it('returns generationFailed result from GenerationRunner', async () => {
    const genResult: StepCompleteEvent = {
      shouldContinue: false,
      forceNextStep: false,
      fatalError: false,
      fatalErrorReason: null,
      generationFailed: true,
      generation: null,
      toolCalls: [],
      modelFallbackOccurred: false,
      requestRejected: false,
    };
    vi.mocked(createGenerationRunner).mockReturnValue({
      run: vi.fn(async () => genResult),
      abort: vi.fn(),
      abortTools: vi.fn(),
    } as never);

    const step = createStep(makeDeps({ messages: [makeUserMessage()] }));
    const result = await step.run();

    expect(result.generationFailed).toBe(true);
    expect(result.shouldContinue).toBe(false);
  });
});

describe('Step — abort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('delegates abort to the GenerationRunner', async () => {
    const abortFn = vi.fn();
    let resolveRun: ((v: StepCompleteEvent) => void) | undefined;
    vi.mocked(createGenerationRunner).mockReturnValue({
      run: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRun = resolve;
          }),
      ),
      abort: abortFn,
      abortTools: vi.fn(),
    } as never);

    const step = createStep(makeDeps({ messages: [makeUserMessage()] }));
    const runPromise = step.run();

    await new Promise((r) => setTimeout(r, 10));
    step.abortGeneration('test-abort');

    expect(abortFn).toHaveBeenCalledWith('test-abort');

    resolveRun?.(SUCCESS_RESULT as StepCompleteEvent);
    await runPromise;
  });

  it('delegates abortTools to the GenerationRunner', async () => {
    const abortToolsFn = vi.fn();
    let resolveRun: ((v: StepCompleteEvent) => void) | undefined;
    vi.mocked(createGenerationRunner).mockReturnValue({
      run: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRun = resolve;
          }),
      ),
      abort: vi.fn(),
      abortTools: abortToolsFn,
    } as never);

    const step = createStep(makeDeps({ messages: [makeUserMessage()] }));
    const runPromise = step.run();

    await new Promise((r) => setTimeout(r, 10));
    step.abortTools();

    expect(abortToolsFn).toHaveBeenCalledOnce();

    resolveRun?.(SUCCESS_RESULT as StepCompleteEvent);
    await runPromise;
  });

  it('does not throw when abortGeneration is called before run starts', () => {
    const step = createStep(makeDeps({ messages: [] }));
    expect(() => step.abortGeneration()).not.toThrow();
  });

  it('does not throw when abortTools is called before run starts', () => {
    const step = createStep(makeDeps({ messages: [] }));
    expect(() => step.abortTools()).not.toThrow();
  });
});
