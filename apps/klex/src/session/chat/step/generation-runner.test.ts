import { randomUUID } from 'node:crypto';

import { trace } from '@opentelemetry/api';
import {
  APICallError,
  EmptyResponseBodyError,
  type LanguageModel,
  type ModelMessage,
  NoOutputGeneratedError,
} from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModuleLogger } from '@stagewise/logger';

import type { ExtendedUIMessage } from '../message-types';
import { testLogger as logger } from '../test-helpers';
import type { AgentTools } from '../tools';
import { EmptyStopError } from '../utils/empty-stop-error';
import { ModelFallbackManager } from '../utils/model-fallback-manager';
import { repairPartialMessage } from '../utils/repair-partial-message';
import {
  runStreamedGeneration,
  type StreamedGenerationOutput,
} from '../utils/run-streamed-generation';
import {
  GenerationRunner,
  type GenerationRunnerDependencies,
} from './generation-runner';

// --- mocks ---

vi.mock('../utils/run-streamed-generation', () => ({
  runStreamedGeneration: vi.fn(),
}));
vi.mock('../utils/repair-partial-message', () => ({
  repairPartialMessage: vi.fn(),
}));

// --- helpers ---

function makeApiError(opts: {
  message: string;
  statusCode?: number;
  isRetryable?: boolean;
}): APICallError {
  return new APICallError({
    url: 'https://api.example.com/v1/chat',
    requestBodyValues: {},
    ...opts,
  });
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

function makeGenResult(
  message: ExtendedUIMessage,
  finishReason: StreamedGenerationOutput['finishReason'],
  error?: unknown,
): StreamedGenerationOutput {
  return {
    message,
    finishReason,
    error,
    usage: { inputTokens: 10, outputTokens: 5 } as never,
  };
}

function makeFallbackManager(
  chatModels: readonly string[] = ['model-a', 'model-b'],
): ModelFallbackManager {
  const span = trace.getTracer('test').startSpan('test');
  return new ModelFallbackManager({
    logger: logger as ModuleLogger,
    span,
    sessionId: 'test-session',
    getChatModels: () => chatModels as never,
  });
}

function makeDeps(
  overrides: Partial<GenerationRunnerDependencies> = {},
): GenerationRunnerDependencies {
  const stepSpan = trace.getTracer('test').startSpan('step');
  return {
    logger,
    sessionId: 'test-session',
    stepSpan,
    modelMessages: [] as ModelMessage[],
    messages: [],
    tools: {} as AgentTools,
    fallbackManager: makeFallbackManager(),
    turnInitialFallbackIndex: 0,
    compacted: false,
    model: {} as LanguageModel,
    modelContext: {
      providerType: 'openai',
      providerId: 'work',
      modelId: 'model-a',
    },
    extensionSystemPromptParts: [] as string[],
    basePrompt: 'mock system prompt',
    ...overrides,
  };
}

function setupDefaultMocks() {
  vi.mocked(repairPartialMessage).mockReturnValue(false);
  vi.mocked(runStreamedGeneration).mockResolvedValue(
    makeGenResult(
      makeAssistantMessage([{ type: 'text', text: 'response' }]),
      'stop',
    ),
  );
}

// --- tests ---

describe('GenerationRunner — missing OpenAI items', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  const missingItemId = 'rs_089268cb31bd3682006910bd8be6ac8193b6b332d79c113d76';
  const missingError = () =>
    makeApiError({
      message: `Item with id '${missingItemId}' not found.`,
      statusCode: 404,
    });
  const history = () => [
    makeAssistantMessage([
      {
        type: 'reasoning',
        text: 'old',
        providerMetadata: { openai: { itemId: missingItemId } },
      },
      {
        type: 'text',
        text: 'old answer',
        providerMetadata: { openai: { itemId: 'msg_old' } },
      },
    ]),
  ];

  it.each(['throw', 'wrapped', 'finish'])(
    'repairs history and retries after %s',
    async (mode) => {
      const deps = makeDeps({
        messages: history(),
        modelMessages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'reasoning',
                text: 'old',
                providerOptions: { openai: { itemId: missingItemId } },
              },
              {
                type: 'text',
                text: 'old answer',
                providerOptions: { openai: { itemId: 'msg_old' } },
              },
            ],
          },
        ],
      });
      const fallback = vi.spyOn(deps.fallbackManager, 'fallbackToNextModel');
      const event = vi.spyOn(deps.stepSpan, 'addEvent');
      const error = missingError();
      if (mode === 'finish') {
        vi.mocked(runStreamedGeneration).mockResolvedValueOnce(
          makeGenResult(makeAssistantMessage(), 'error', error),
        );
      } else {
        vi.mocked(runStreamedGeneration).mockRejectedValueOnce(
          mode === 'wrapped'
            ? new NoOutputGeneratedError({ cause: error })
            : error,
        );
      }
      vi.mocked(runStreamedGeneration).mockImplementationOnce(
        async (params) => {
          expect(params.modelMessages).toEqual([
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'old answer' }],
            },
          ]);
          expect(deps.messages[0]!.parts).toEqual([
            { type: 'text', text: 'old answer' },
          ]);
          return makeGenResult(
            makeAssistantMessage([{ type: 'text', text: 'recovered' }]),
            'stop',
          );
        },
      );
      const result = await new GenerationRunner(deps).run();
      expect(runStreamedGeneration).toHaveBeenCalledTimes(2);
      expect(fallback).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        requestRejected: false,
        generationFailed: false,
        modelFallbackOccurred: false,
        generationFailure: null,
      });
      expect(result.generation?.finishReason).toBe('stop');
      expect(event).toHaveBeenCalledWith('step.missing_item_repaired', {
        'generation.attempt': 1,
        'generation.modelId': 'unknown',
        'error.missingItemId': missingItemId,
      });
    },
  );

  it.each(['throw', 'finish'])(
    'stops after a repeated missing item error via %s',
    async (mode) => {
      const deps = makeDeps({ messages: history() });
      const fallback = vi.spyOn(deps.fallbackManager, 'fallbackToNextModel');
      if (mode === 'throw')
        vi.mocked(runStreamedGeneration).mockRejectedValue(missingError());
      else
        vi.mocked(runStreamedGeneration).mockResolvedValue(
          makeGenResult(makeAssistantMessage(), 'error', missingError()),
        );
      const result = await new GenerationRunner(deps).run();
      expect(runStreamedGeneration).toHaveBeenCalledTimes(2);
      expect(result.requestRejected).toBe(true);
      expect(fallback).not.toHaveBeenCalled();
    },
  );

  it('does not retry when history contains no references', async () => {
    vi.mocked(runStreamedGeneration).mockRejectedValue(missingError());
    const result = await new GenerationRunner(makeDeps()).run();
    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(result.requestRejected).toBe(true);
  });
});

describe('GenerationRunner — unreplayable Responses history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  // What @ai-sdk/open-responses enqueues for an OpenRouter `response.failed`.
  const emptyResponseError = () => ({
    message: 'Provider returned an empty response',
    type: 'response.failed',
    code: 'server_error',
    data: {
      type: 'response.failed',
      response: {
        status: 'failed',
        error: {
          code: 'server_error',
          message: 'Provider returned an empty response',
        },
      },
    },
  });
  const history = () => [
    makeAssistantMessage([
      {
        type: 'reasoning',
        text: 'thinking',
        providerMetadata: {
          'klex-cloud': {
            itemId: 'rs_terra',
            reasoningEncryptedContent: 'cipher',
          },
        },
      },
      {
        type: 'text',
        text: 'old answer',
        providerMetadata: { 'klex-cloud': { itemId: 'msg_terra' } },
      },
    ]),
  ];
  const modelHistory = (): ModelMessage[] => [
    {
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'thinking',
          providerOptions: {
            'klex-cloud': {
              itemId: 'rs_terra',
              reasoningEncryptedContent: 'cipher',
            },
          },
        },
        {
          type: 'text',
          text: 'old answer',
          providerOptions: { 'klex-cloud': { itemId: 'msg_terra' } },
        },
      ],
    },
  ];

  it.each([
    ['stream error', () => emptyResponseError()],
    [
      'wrapped stream error',
      () =>
        new NoOutputGeneratedError({
          cause: Object.assign(new Error('failed'), {
            cause: emptyResponseError(),
          }),
        }),
    ],
    [
      'encrypted content rejection',
      () =>
        makeApiError({
          message: 'The encrypted content could not be verified.',
          statusCode: 400,
        }),
    ],
  ])(
    'strips replayed state and retries the same model after a %s',
    async (_name, error) => {
      const deps = makeDeps({
        messages: history(),
        modelMessages: modelHistory(),
      });
      const fallback = vi.spyOn(deps.fallbackManager, 'fallbackToNextModel');
      const event = vi.spyOn(deps.stepSpan, 'addEvent');
      const thrown = error();
      if (APICallError.isInstance(thrown))
        Object.assign(thrown, {
          responseBody: JSON.stringify({
            error: {
              type: 'invalid_request_error',
              code: 'invalid_encrypted_content',
            },
          }),
        });
      vi.mocked(runStreamedGeneration).mockRejectedValueOnce(thrown);
      vi.mocked(runStreamedGeneration).mockImplementationOnce(
        async (params) => {
          expect(params.model).toBe(deps.model);
          expect(params.modelMessages).toEqual([
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'old answer' }],
            },
          ]);
          return makeGenResult(
            makeAssistantMessage([{ type: 'text', text: 'recovered' }]),
            'stop',
          );
        },
      );
      const result = await new GenerationRunner(deps).run();
      expect(runStreamedGeneration).toHaveBeenCalledTimes(2);
      expect(fallback).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        generationFailed: false,
        modelFallbackOccurred: false,
        generationFailure: null,
      });
      expect(deps.messages[0]!.parts).toEqual([
        { type: 'text', text: 'old answer' },
      ]);
      expect(deps.messages[1]).toMatchObject({
        parts: [{ type: 'text', text: 'recovered' }],
        metadata: { producer: { providerId: 'work', modelId: 'model-a' } },
      });
      expect(event).toHaveBeenCalledWith(
        'step.replayed_items_repaired',
        expect.objectContaining({ 'generation.attempt': 1 }),
      );
    },
  );

  it('repairs a failed finish without content', async () => {
    const deps = makeDeps({ messages: history() });
    vi.mocked(runStreamedGeneration).mockResolvedValueOnce(
      makeGenResult(makeAssistantMessage(), 'error', 'server_error'),
    );
    const result = await new GenerationRunner(deps).run();
    expect(runStreamedGeneration).toHaveBeenCalledTimes(2);
    expect(result.generationFailed).toBe(false);
  });

  it('repairs when the failed attempt only opened empty parts', async () => {
    const deps = makeDeps({ messages: history() });
    vi.mocked(runStreamedGeneration).mockResolvedValueOnce(
      makeGenResult(
        makeAssistantMessage([
          { type: 'step-start' },
          { type: 'reasoning', text: '' },
        ]),
        'error',
        'server_error',
      ),
    );
    const result = await new GenerationRunner(deps).run();
    expect(runStreamedGeneration).toHaveBeenCalledTimes(2);
    expect(result.generationFailed).toBe(false);
    expect(deps.messages[0]!.parts).toEqual([
      { type: 'text', text: 'old answer' },
    ]);
  });

  it('retries only once, then falls back', async () => {
    const deps = makeDeps({ messages: history() });
    const fallback = vi.spyOn(deps.fallbackManager, 'fallbackToNextModel');
    vi.mocked(runStreamedGeneration).mockRejectedValue(emptyResponseError());
    const result = await new GenerationRunner(deps).run();
    expect(runStreamedGeneration).toHaveBeenCalledTimes(2);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(result.modelFallbackOccurred).toBe(true);
  });

  it('falls back without retrying when nothing is replayable', async () => {
    const deps = makeDeps({
      messages: [makeAssistantMessage([{ type: 'text', text: 'plain' }])],
    });
    const fallback = vi.spyOn(deps.fallbackManager, 'fallbackToNextModel');
    vi.mocked(runStreamedGeneration).mockRejectedValue(emptyResponseError());
    await new GenerationRunner(deps).run();
    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('keeps history when the failure happened after output', async () => {
    const deps = makeDeps({ messages: history() });
    vi.mocked(runStreamedGeneration).mockResolvedValueOnce(
      makeGenResult(
        makeAssistantMessage([{ type: 'text', text: 'partial' }]),
        'error',
        'server_error',
      ),
    );
    await new GenerationRunner(deps).run();
    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(deps.messages[0]!.parts).toHaveLength(2);
  });
});

describe('GenerationRunner — success', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('forwards the window, its maximum and the provider advice to generation', async () => {
    const deps = makeDeps({
      contextSize: 4_096,
      maxContextSize: 131_072,
      contextSizeRemediation: 'Raise the window.',
      silentlyTruncatesInput: true,
    });
    await new GenerationRunner(deps).run();
    expect(
      vi.mocked(runStreamedGeneration).mock.calls.at(-1)?.[0],
    ).toMatchObject({
      contextSize: 4_096,
      maxContextSize: 131_072,
      contextSizeRemediation: 'Raise the window.',
      silentlyTruncatesInput: true,
    });
  });

  it('forwards portable reasoning even without native provider options', async () => {
    const deps = makeDeps({ reasoning: 'low' });
    await new GenerationRunner(deps).run();
    expect(
      vi.mocked(runStreamedGeneration).mock.calls.at(-1)?.[0].reasoning,
    ).toBe('low');
    expect(
      vi.mocked(runStreamedGeneration).mock.calls.at(-1)?.[0].providerOptions,
    ).toBeUndefined();
  });

  it.each([
    'explicit',
    'output-available',
    'output-denied',
    'output-error',
    'approval-responded',
    'model-tool',
  ])('completes an empty stop after tools via %s', async (mode) => {
    const deps = makeDeps();
    if (mode === 'explicit') deps.allowEmptyStop = true;
    else if (mode === 'model-tool')
      deps.modelMessages.push({ role: 'tool', content: [] });
    else
      deps.messages.push(
        makeAssistantMessage([
          {
            type: 'dynamic-tool',
            toolName: 'testTool',
            toolCallId: 'call-1',
            state: mode,
            input: {},
          } as ExtendedUIMessage['parts'][number],
        ]),
      );
    const original = [...deps.messages];
    const success = vi.spyOn(
      deps.fallbackManager,
      'recordSuccessfulGeneration',
    );
    const response = makeGenResult(makeAssistantMessage(), 'stop');
    vi.mocked(runStreamedGeneration).mockResolvedValueOnce(response);

    const result = await new GenerationRunner(deps).run();

    expect(runStreamedGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ allowEmptyStop: true }),
    );
    expect(deps.messages).toEqual(original);
    expect(success).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      shouldContinue: false,
      generationFailed: false,
      modelFallbackOccurred: false,
      requestRejected: false,
      fatalError: false,
      generation: { finishReason: 'stop', usage: response.usage },
      toolCalls: [],
    });
    expect(result.generation?.modelId).toBeTruthy();
  });

  it.each(['initial', 'unresolved', 'no-tools', 'override'])(
    'does not allow empty stops for %s history',
    async (mode) => {
      const deps = makeDeps();
      if (mode === 'unresolved')
        deps.messages.push(
          makeAssistantMessage([
            {
              type: 'dynamic-tool',
              toolName: 'testTool',
              toolCallId: 'call-1',
              state: 'input-available',
              input: {},
            },
          ]),
        );
      if (mode === 'no-tools')
        deps.messages.push(
          makeAssistantMessage([{ type: 'text', text: 'done' }]),
        );
      if (mode === 'override') {
        deps.allowEmptyStop = false;
        deps.modelMessages.push({ role: 'tool', content: [] });
      }
      await new GenerationRunner(deps).run();
      expect(runStreamedGeneration).toHaveBeenCalledWith(
        expect.objectContaining({ allowEmptyStop: false }),
      );
    },
  );

  it.each(['other', 'length', 'error'] as const)(
    'falls back on an empty post-tool %s response',
    async (finishReason) => {
      const deps = makeDeps({ allowEmptyStop: true });
      const fallback = vi.spyOn(deps.fallbackManager, 'fallbackToNextModel');
      const success = vi.spyOn(
        deps.fallbackManager,
        'recordSuccessfulGeneration',
      );
      vi.mocked(runStreamedGeneration).mockResolvedValueOnce(
        makeGenResult(makeAssistantMessage(), finishReason),
      );
      const result = await new GenerationRunner(deps).run();
      expect(result.modelFallbackOccurred).toBe(true);
      expect(result.generation).toBeNull();
      expect(fallback).toHaveBeenCalledOnce();
      expect(success).not.toHaveBeenCalled();
      expect(deps.messages).toEqual([]);
    },
  );

  it('reports an unexpected empty stop with its model fallback', async () => {
    const deps = makeDeps({ allowEmptyStop: false });
    const fallback = vi.spyOn(deps.fallbackManager, 'fallbackToNextModel');
    vi.mocked(runStreamedGeneration).mockRejectedValueOnce(
      new EmptyStopError(),
    );
    const result = await new GenerationRunner(deps).run();
    expect(result).toMatchObject({
      modelFallbackOccurred: true,
      unexpectedEmptyStop: true,
      generation: null,
    });
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('does not report other empty responses as empty stops', async () => {
    vi.mocked(runStreamedGeneration).mockRejectedValueOnce(
      new EmptyResponseBodyError(),
    );
    const result = await new GenerationRunner(makeDeps()).run();
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.unexpectedEmptyStop).toBeUndefined();
  });

  it.each(['thrown', 'stream'])(
    'carries sanitized post-classification details for a %s provider failure',
    async (mode) => {
      const error = makeApiError({
        statusCode: 429,
        message:
          'TPM: 30000 RPM: 500 sk-private https://private.example prompt: private-content',
      });
      if (mode === 'thrown')
        vi.mocked(runStreamedGeneration).mockRejectedValueOnce(error);
      else
        vi.mocked(runStreamedGeneration).mockResolvedValueOnce(
          makeGenResult(makeAssistantMessage(), 'error', error),
        );
      const result = await new GenerationRunner(makeDeps()).run();
      expect(result.generationFailure).toMatchObject({
        providerType: 'openai',
        providerId: 'work',
        modelId: 'model-a',
        statusCode: 429,
        category: 'rate_limit',
      });
      expect(JSON.stringify(result.generationFailure)).not.toMatch(
        /sk-private|private.example|private-content/,
      );
      expect(result.modelFallbackOccurred).toBe(true);
    },
  );

  it('returns shouldContinue=true on stop finish reason', async () => {
    const runner = new GenerationRunner(makeDeps());
    const result = await runner.run();

    expect(result.shouldContinue).toBe(true);
    expect(result.forceNextStep).toBe(false);
    expect(result.fatalError).toBe(false);
    expect(result.generationFailed).toBe(false);
    expect(result.generation).not.toBeNull();
    expect(result.generation?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  it('returns shouldContinue=true on tool-calls finish reason', async () => {
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(makeAssistantMessage(), 'tool-calls'),
    );

    const runner = new GenerationRunner(makeDeps());
    const result = await runner.run();

    expect(result.shouldContinue).toBe(true);
    expect(result.forceNextStep).toBe(false);
    expect(result.generation?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  it('pushes the response message and records successful generation', async () => {
    const genMsg = makeAssistantMessage([{ type: 'text', text: 'hello' }]);
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(genMsg, 'stop'),
    );

    const messages: ExtendedUIMessage[] = [];
    const fallbackManager = makeFallbackManager();
    fallbackManager.recordSuccessfulGeneration = vi.fn();

    const runner = new GenerationRunner(
      makeDeps({ messages, fallbackManager }),
    );
    await runner.run();

    expect(messages).toContain(genMsg);
    expect(fallbackManager.recordSuccessfulGeneration).toHaveBeenCalledOnce();
  });
});

describe('GenerationRunner — non-good finish reasons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('returns forceNextStep=true when finishReason is "length" with salvage', async () => {
    const genMsg = makeAssistantMessage([{ type: 'text', text: 'partial' }]);
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(genMsg, 'length'),
    );
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(makeDeps({ messages }));
    const result = await runner.run();

    expect(result.shouldContinue).toBe(true);
    expect(result.forceNextStep).toBe(true);
    expect(messages).toContain(genMsg);
  });

  it('returns forceNextStep=true when finishReason is "content-filter" with salvage', async () => {
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage([{ type: 'text', text: 'filtered' }]),
        'content-filter',
      ),
    );
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const runner = new GenerationRunner(makeDeps());
    const result = await runner.run();

    expect(result.forceNextStep).toBe(true);
  });

  it('returns forceNextStep=true when finishReason is "other" with salvage', async () => {
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage([{ type: 'text', text: 'partial' }]),
        'other',
      ),
    );
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const runner = new GenerationRunner(makeDeps());
    const result = await runner.run();

    expect(result.forceNextStep).toBe(true);
  });

  it('does not push the message when salvage fails', async () => {
    const genMsg = makeAssistantMessage([{ type: 'text', text: 'partial' }]);
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(genMsg, 'length'),
    );
    vi.mocked(repairPartialMessage).mockReturnValue(false);

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(makeDeps({ messages }));
    await runner.run();

    expect(messages).not.toContain(genMsg);
    expect(messages).toHaveLength(0);
  });

  it('returns modelFallbackOccurred=true when non-error finish has no parts', async () => {
    // With the wrap-around check removed, a no-content non-fatal finish
    // triggers model_error → fallback_new_step. Even with a single model,
    // the fallback manager wraps around but the runner no longer
    // terminates — the session-level backoff loop handles retry limits.
    const fallbackManager = makeFallbackManager(['model-a']);

    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(makeAssistantMessage(), 'length'),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.generationFailed).toBe(false);
    expect(result.forceNextStep).toBe(false);
    expect(result.fatalError).toBe(false);
    expect(result.generation).toBeNull();
  });
});

describe('GenerationRunner — error finish reason with model fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('triggers fallback and salvages content on 5xx API error', async () => {
    const fallbackManager = makeFallbackManager();
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    const apiError = makeApiError({
      message: 'Internal Server Error',
      statusCode: 500,
    });
    const genMsg = makeAssistantMessage([{ type: 'text', text: 'partial' }]);
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(genMsg, 'error', apiError),
    );
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(
      makeDeps({ messages, fallbackManager }),
    );
    const result = await runner.run();

    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(result.forceNextStep).toBe(true);
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.fatalError).toBe(false);
    expect(messages).toContain(genMsg);
  });

  it('triggers fallback on 429 API error', async () => {
    // 1 model: fallback wraps around but no longer terminates —
    // the session loop handles retry limits via backoff.
    const fallbackManager = makeFallbackManager(['model-a']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage(),
        'error',
        makeApiError({ message: 'Too Many Requests', statusCode: 429 }),
      ),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.generationFailed).toBe(false);
  });

  it('salvages partial content on 400 API error and reports the rejection without fallback (not fatal)', async () => {
    const fallbackManager = makeFallbackManager();
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    const genMsg = makeAssistantMessage([{ type: 'text', text: 'partial' }]);
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        genMsg,
        'error',
        makeApiError({ message: 'Bad Request', statusCode: 400 }),
      ),
    );
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(
      makeDeps({ messages, fallbackManager }),
    );
    const result = await runner.run();

    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(result.fatalError).toBe(false);
    expect(result.requestRejected).toBe(true);
    expect(result.modelFallbackOccurred).toBe(false);
    expect(result.forceNextStep).toBe(true);
    expect(result.generation).toBeNull();
    expect(messages).toContain(genMsg);
  });

  it('returns requestRejected on 404 API error with no content, without fallback', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage(),
        'error',
        makeApiError({
          message: 'Requested entity was not found.',
          statusCode: 404,
        }),
      ),
    );

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(
      makeDeps({ messages, fallbackManager }),
    );
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      shouldContinue: true,
      forceNextStep: false,
      fatalError: false,
      generationFailed: true,
      modelFallbackOccurred: false,
      requestRejected: true,
      toolCalls: [],
      generation: null,
    });
    expect(messages).toHaveLength(0);
    expect(result.contextOverflow).toBeUndefined();
  });

  it('reports a context-window rejection as a context overflow', async () => {
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage(),
        'error',
        makeApiError({
          message: 'Your input exceeds the context window of this model.',
          statusCode: 400,
        }),
      ),
    );

    const result = await new GenerationRunner(makeDeps()).run();

    expect(result).toMatchObject({
      requestRejected: true,
      contextOverflow: true,
      modelFallbackOccurred: false,
    });
  });

  it('reports a context overflow that falls back as a model error', async () => {
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(makeAssistantMessage(), 'error', {
        type: 'error',
        error: { code: 'context_length_exceeded', message: 'Too long' },
      }),
    );

    const result = await new GenerationRunner(
      makeDeps({ fallbackManager: makeFallbackManager(['a', 'b']) }),
    ).run();

    expect(result.requestRejected).toBe(false);
    expect(result.contextOverflow).toBe(true);
  });

  it('triggers fallback when error is null (no details)', async () => {
    // 1 model: fallback wraps around but no longer terminates —
    // the session loop handles retry limits via backoff.
    const fallbackManager = makeFallbackManager(['model-a']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(makeAssistantMessage(), 'error', null),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(result.modelFallbackOccurred).toBe(true);
  });

  it('returns modelFallbackOccurred when all models exhausted (no content, model error)', async () => {
    // 1 model: fallback wraps around but no longer terminates —
    // the session loop handles retry limits via backoff.
    const fallbackManager = makeFallbackManager(['model-a']);

    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage(),
        'error',
        makeApiError({ message: 'Service Unavailable', statusCode: 503 }),
      ),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.generationFailed).toBe(false);
    expect(result.forceNextStep).toBe(false);
    expect(result.fatalError).toBe(false);
    expect(result.generation).toBeNull();
  });
});

describe('GenerationRunner — generation exception handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('catches thrown 5xx API error, triggers fallback_new_step (no in-loop retry)', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    const apiError = makeApiError({
      message: 'Service Unavailable',
      statusCode: 503,
    });
    vi.mocked(runStreamedGeneration).mockRejectedValue(apiError);

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(result.shouldContinue).toBe(true);
    expect(result.forceNextStep).toBe(false);
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.generation).toBeNull();
  });

  it('catches thrown network error, triggers fallback_new_step (no in-loop retry)', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    vi.mocked(runStreamedGeneration).mockRejectedValue(
      new Error('Request timeout after 30000ms'),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(result.shouldContinue).toBe(true);
    expect(result.modelFallbackOccurred).toBe(true);
  });

  it('catches thrown 400 API error as request rejection without triggering fallback', async () => {
    const fallbackManager = makeFallbackManager();
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');
    vi.mocked(runStreamedGeneration).mockRejectedValue(
      makeApiError({ message: 'Bad Request', statusCode: 400 }),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(result.fatalError).toBe(false);
    expect(result.requestRejected).toBe(true);
    expect(result.generationFailed).toBe(true);
    expect(result.modelFallbackOccurred).toBe(false);
  });

  it('does not push partial message when salvage fails on exception', async () => {
    const partialMsg = makeAssistantMessage([
      { type: 'text', text: 'partial' },
    ]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(partialMsg);
      throw makeApiError({ message: 'fail', statusCode: 500 });
    });
    vi.mocked(repairPartialMessage).mockReturnValue(false);

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(makeDeps({ messages }));
    await runner.run();

    expect(messages).toHaveLength(0);
  });
});

describe('GenerationRunner — models-exhausted and attempt cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('returns modelFallbackOccurred when all models exhausted via exception (no content)', async () => {
    // 1 model: fallback wraps around but no longer terminates —
    // the session loop handles retry limits via backoff.
    const fallbackManager = makeFallbackManager(['model-a']);

    vi.mocked(runStreamedGeneration).mockRejectedValue(
      makeApiError({ message: 'Service Unavailable', statusCode: 503 }),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.generationFailed).toBe(false);
  });
});

describe('GenerationRunner — fallback_new_step (no wrap-around termination)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('returns modelFallbackOccurred when model error occurs', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);

    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage(),
        'error',
        makeApiError({ message: 'Service Unavailable', statusCode: 503 }),
      ),
    );

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(result.shouldContinue).toBe(true);
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.generationFailed).toBe(false);
    expect(result.generation).toBeNull();
  });

  it('advances fallback index on model error', async () => {
    // 2 models: indices 0, 1. After fallbackToNextModel() from index 0,
    // we go to 1. No wrap-around termination — the session loop handles
    // retry limits.
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);

    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        makeAssistantMessage(),
        'error',
        makeApiError({ message: 'Service Unavailable', statusCode: 503 }),
      ),
    );

    const runner = new GenerationRunner(
      makeDeps({ fallbackManager, turnInitialFallbackIndex: 0 }),
    );
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(result.modelFallbackOccurred).toBe(true);
    expect(result.generationFailed).toBe(false);
    expect(fallbackManager.getFallbackIndex()).toBe(1);
  });
});

describe('GenerationRunner — exception with partial content salvages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('salvages partial content on timeout exception and forces next step (no retry)', async () => {
    const partialMsg = makeAssistantMessage([
      { type: 'text', text: 'partial' },
    ]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(partialMsg);
      throw new Error('Request timeout after 30000ms');
    });
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(makeDeps({ messages }));
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(result.shouldContinue).toBe(true);
    expect(result.forceNextStep).toBe(true);
    expect(messages).toContain(partialMsg);
  });

  it('returns modelFallbackOccurred on timeout exception when no partial content exists', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    vi.mocked(runStreamedGeneration).mockRejectedValue(
      new Error('Request timeout after 30000ms'),
    );

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(
      makeDeps({ messages, fallbackManager }),
    );
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).toHaveBeenCalledOnce();
    expect(result.shouldContinue).toBe(true);
    expect(result.forceNextStep).toBe(false);
    expect(result.modelFallbackOccurred).toBe(true);
    expect(messages).toHaveLength(0);
  });

  it('does not retry on timeout exception when partial content exists (salvages instead)', async () => {
    const partialMsg = makeAssistantMessage([
      { type: 'text', text: 'partial' },
    ]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(partialMsg);
      throw new Error('Request timeout after 30000ms');
    });
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const runner = new GenerationRunner(makeDeps());
    const result = await runner.run();

    expect(runStreamedGeneration).toHaveBeenCalledTimes(1);
    expect(result.forceNextStep).toBe(true);
  });
});

describe('GenerationRunner — stream progress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('emits first_chunk_received event on first onUpdate', async () => {
    const msg1 = makeAssistantMessage([{ type: 'text', text: 'hel' }]);
    const msg2 = makeAssistantMessage([{ type: 'text', text: 'hello' }]);

    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(msg1);
      params.onUpdate(msg2);
      return makeGenResult(msg2, 'stop');
    });

    const stepSpan = trace.getTracer('test').startSpan('step');
    const addEventSpy = vi.spyOn(stepSpan, 'addEvent');

    const runner = new GenerationRunner(makeDeps({ stepSpan }));
    await runner.run();

    expect(addEventSpy).toHaveBeenCalledWith(
      'step.first_chunk_received',
      expect.objectContaining({ 'generation.attempt': 1 }),
    );
  });

  it('sets chunkCount attribute on step span', async () => {
    const msg = makeAssistantMessage([{ type: 'text', text: 'hello' }]);

    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(msg);
      params.onUpdate(msg);
      params.onUpdate(msg);
      return makeGenResult(msg, 'stop');
    });

    const stepSpan = trace.getTracer('test').startSpan('step');
    const setAttrSpy = vi.spyOn(stepSpan, 'setAttribute');

    const runner = new GenerationRunner(makeDeps({ stepSpan }));
    await runner.run();

    expect(setAttrSpy).toHaveBeenCalledWith('step.chunkCount', 3);
  });
});

describe('GenerationRunner — abort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('abortGeneration aborts the signal passed to runStreamedGeneration', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      capturedSignal = params.abortSignal;
      await new Promise((r) => setTimeout(r, 50));
      return makeGenResult(makeAssistantMessage(), 'stop');
    });

    const runner = new GenerationRunner(makeDeps());
    const runPromise = runner.run();

    await new Promise((r) => setTimeout(r, 10));
    runner.abort();
    await runPromise;

    expect(capturedSignal?.aborted).toBe(true);
  });

  it('does not abort the tool abort signal when generation is aborted', async () => {
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      // Simulate a tool call being dispatched during streaming
      params.onUpdate(
        makeAssistantMessage([
          {
            type: 'tool-testTool' as never,
            toolCallId: 'call-1',
            state: 'input-available',
            input: {},
            providerExecuted: false,
          } as never,
        ]),
      );
      await new Promise((r) => setTimeout(r, 50));
      return makeGenResult(makeAssistantMessage(), 'tool-calls');
    });

    const runner = new GenerationRunner(makeDeps());
    const runPromise = runner.run();

    await new Promise((r) => setTimeout(r, 10));
    runner.abort();
    await runPromise;

    // Tool dispatcher's abort signal should NOT be aborted
    // (we can't directly check it, but the test verifies no crash
    // and tools settle properly)
  });
});

describe('GenerationRunner — abort does not trigger fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('does NOT trigger model fallback when generation is aborted with no content', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    // Simulate an abort: runStreamedGeneration resolves with error finish
    // reason and the abort signal is set.
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      // Abort the signal before returning
      params.abortSignal.addEventListener('abort', () => {});
      // Simulate the abort by returning an error finish with no content
      return makeGenResult(
        makeAssistantMessage(),
        'error',
        new Error('aborted'),
      );
    });

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    // Abort before running so the signal is already aborted
    runner.abort();
    const result = await runner.run();

    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(result.modelFallbackOccurred).toBe(false);
    expect(result.generationFailed).toBe(false);
    expect(result.fatalError).toBe(false);
  });

  it('salvages partial content when generation is aborted with content', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    const partialMsg = makeAssistantMessage([
      { type: 'text', text: 'partial' },
    ]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(partialMsg);
      return makeGenResult(partialMsg, 'error', new Error('aborted'));
    });
    vi.mocked(repairPartialMessage).mockReturnValue(true);

    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(
      makeDeps({ messages, fallbackManager }),
    );
    // Abort before running
    runner.abort();
    const result = await runner.run();

    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(result.modelFallbackOccurred).toBe(false);
    expect(result.forceNextStep).toBe(true);
    expect(result.fatalError).toBe(false);
    expect(messages).toContain(partialMsg);
  });

  it('does NOT trigger fallback on AbortError thrown by streamText', async () => {
    const fallbackManager = makeFallbackManager(['model-a', 'model-b']);
    const fallbackSpy = vi.spyOn(fallbackManager, 'fallbackToNextModel');

    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';

    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      // Simulate the abort signal firing and an AbortError being thrown
      params.onUpdate(makeAssistantMessage());
      throw abortError;
    });

    const runner = new GenerationRunner(makeDeps({ fallbackManager }));
    // Abort so the signal is set
    runner.abort();
    const result = await runner.run();

    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(result.modelFallbackOccurred).toBe(false);
    expect(result.generationFailed).toBe(false);
    expect(result.fatalError).toBe(false);
  });
});

describe('GenerationRunner — a reply written from a cut prompt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
    vi.mocked(repairPartialMessage).mockReturnValue(true);
  });

  const cutInput = () =>
    new APICallError({
      message:
        'Input was cut by the provider: it counted 2050 input tokens, but about 10358 were sent.',
      url: 'klex://context-preflight',
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
      data: { error: { code: 'context_length_exceeded' } },
    });

  it('drops the streamed reply and reports a context overflow for compaction', async () => {
    const streamed = makeAssistantMessage([
      { type: 'text', text: 'an answer to half a question' },
    ]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(streamed);
      throw cutInput();
    });
    const messages: ExtendedUIMessage[] = [];

    const result = await new GenerationRunner(makeDeps({ messages })).run();

    expect(messages).toHaveLength(0);
    expect(result).toMatchObject({
      requestRejected: true,
      contextOverflow: true,
      forceNextStep: false,
      generationFailed: true,
      modelFallbackOccurred: false,
    });
  });

  it('drops a reply that finished with a context overflow error (odd input)', async () => {
    const streamed = makeAssistantMessage([{ type: 'text', text: 'partial' }]);
    vi.mocked(runStreamedGeneration).mockResolvedValue(
      makeGenResult(
        streamed,
        'error',
        makeApiError({
          message: 'Your input exceeds the context window of this model.',
          statusCode: 400,
        }),
      ),
    );
    const messages: ExtendedUIMessage[] = [];

    const result = await new GenerationRunner(makeDeps({ messages })).run();

    expect(messages).toHaveLength(0);
    expect(result).toMatchObject({
      requestRejected: true,
      contextOverflow: true,
    });
  });

  it('keeps a reply whose tool calls already ran, overflow or not (odd input)', async () => {
    const streamed = makeAssistantMessage([
      { type: 'text', text: 'checking' },
      {
        type: 'tool-readFile',
        toolCallId: 'call-1',
        state: 'input-available',
        input: { path: 'a' },
      } as never,
    ]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(streamed);
      throw cutInput();
    });
    const messages: ExtendedUIMessage[] = [];

    await new GenerationRunner(makeDeps({ messages })).run();

    expect(messages).toContain(streamed);
  });

  // Tool parts of a reply that ran nothing: still streaming, complete but
  // never handed over, or refused by the SDK for its input.
  const unstarted = [
    ['still streaming', { state: 'input-streaming', input: undefined }],
    [
      'refused for its input',
      { state: 'output-error', input: undefined, errorText: 'bad input' },
    ],
    ['complete but not started', { state: 'input-available', input: {} }],
  ] as const;
  const overflows = [
    ['a rejected request', cutInput()],
    ['a model error', { error: { code: 'context_length_exceeded' } }],
  ] as const;
  it.each(
    unstarted.flatMap(([state, part]) =>
      overflows.map(([kind, error]) => ({ state, part, kind, error })),
    ),
  )(
    'drops a reply whose call is $state, after $kind, and never runs the call (odd input)',
    async ({ part, error }) => {
      const execute = vi.fn();
      vi.mocked(runStreamedGeneration).mockResolvedValue(
        makeGenResult(
          makeAssistantMessage([
            { type: 'text', text: 'partial' },
            { type: 'tool-send', toolCallId: 'call-1', ...part } as never,
          ]),
          'error',
          error,
        ),
      );
      const messages: ExtendedUIMessage[] = [];

      const result = await new GenerationRunner(
        makeDeps({ messages, tools: { send: { execute } } as never }),
      ).run();

      expect(messages).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        contextOverflow: true,
        forceNextStep: false,
        toolCalls: [],
      });
    },
  );

  it('drops a thrown overflow whose call is still streaming', async () => {
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(
        makeAssistantMessage([
          {
            type: 'tool-send',
            toolCallId: 'call-1',
            state: 'input-streaming',
            input: undefined,
          } as never,
        ]),
      );
      throw cutInput();
    });
    const messages: ExtendedUIMessage[] = [];

    const result = await new GenerationRunner(makeDeps({ messages })).run();

    expect(messages).toHaveLength(0);
    expect(result).toMatchObject({
      requestRejected: true,
      contextOverflow: true,
    });
  });

  it('keeps a reply with one started and one streaming call, and runs the first once (odd input)', async () => {
    const execute = vi.fn(async () => 'sent');
    const streamed = makeAssistantMessage([
      {
        type: 'tool-send',
        toolCallId: 'call-1',
        state: 'input-available',
        input: {},
      } as never,
      {
        type: 'tool-send',
        toolCallId: 'call-2',
        state: 'input-streaming',
        input: undefined,
      } as never,
    ]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(streamed);
      throw cutInput();
    });
    const messages: ExtendedUIMessage[] = [];

    await new GenerationRunner(
      makeDeps({ messages, tools: { send: { execute } } as never }),
    ).run();

    expect(messages).toContain(streamed);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('does not keep a cut reply when the step is aborted at the same moment (odd input)', async () => {
    const messages: ExtendedUIMessage[] = [];
    const runner = new GenerationRunner(makeDeps({ messages }));
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(
        makeAssistantMessage([{ type: 'text', text: 'partial' }]),
      );
      runner.abort();
      throw cutInput();
    });

    const result = await runner.run();

    expect(messages).toHaveLength(0);
    expect(result).toMatchObject({
      forceNextStep: false,
      modelFallbackOccurred: false,
      fatalError: false,
    });
  });

  it('still keeps partial text after any other rejection (odd input)', async () => {
    const streamed = makeAssistantMessage([{ type: 'text', text: 'partial' }]);
    vi.mocked(runStreamedGeneration).mockImplementation(async (params) => {
      params.onUpdate(streamed);
      throw makeApiError({ message: 'Bad Request', statusCode: 400 });
    });
    const messages: ExtendedUIMessage[] = [];

    const result = await new GenerationRunner(makeDeps({ messages })).run();

    expect(messages).toContain(streamed);
    expect(result.contextOverflow).toBeUndefined();
  });
});
