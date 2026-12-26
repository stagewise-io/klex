import type {
  Experimental_EvaluationModelV4 as EvaluationModel,
  LanguageModelV4CallOptions,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';
import { context, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createLogger } from '@stagewise/logger';

import { type Config, interpolateEnvironment } from '@/config';
import { completeV2Config } from '@/config/config.test-fixtures';
import { createIntrospector } from '@/introspection';
import type { ModelCallRecord } from '@/model-call-logger';
import { SessionInboxUrgency } from '@/session/inbox';
import { createTelemetrySpanProcessor } from '@/telemetry-manager';
import { createTelemetryPolicy } from '@/telemetry-policy';
import { createTracing, type Tracing } from '@/tracing';

import {
  type ChatSessionDependencies,
  createChatSession,
} from './chat-session';
import {
  createDataPart,
  type ExtensionDeps,
  type ExtensionFactory,
  type InstinctContext,
  isDataPartOf,
  type StepCompleteEvent,
} from './extensions/extension-api';

const logging = createLogger({
  name: 'session-instinct-test',
  type: 'hidden',
});
const usage: LanguageModelV4Usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function harness(
  options: {
    interrupt?: boolean;
    evaluationFallback?: boolean;
    evaluationOnly?: boolean;
    classifierError?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  let extensionDeps: ExtensionDeps;
  const order: string[] = [];
  const contexts: InstinctContext[] = [];
  const completed: StepCompleteEvent[] = [];
  const mainPrompts: LanguageModelV4CallOptions[] = [];
  const classifier = new MockLanguageModelV4({
    doGenerate: async (args) => {
      order.push('classifier');
      if (options.classifierError)
        throw new Error('private-classifier-error api_key=private-credential');
      expect(args.temperature).toBe(0);
      expect(args.responseFormat?.type).toBe('json');
      return {
        content: [
          {
            type: 'text',
            text: options.evaluationFallback
              ? 'invalid JSON'
              : JSON.stringify({ q0: 1 }),
          },
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage,
        warnings: [],
      };
    },
  });
  const evaluator: EvaluationModel = {
    specificationVersion: 'v4',
    provider: 'typesafe.evaluation',
    modelId: 'native',
    supportedQuestionTypes: ['boolean'],
    doEvaluate: async (args) => {
      order.push('evaluation');
      if (options.classifierError)
        throw new Error('private-classifier-error api_key=private-credential');
      expect(args.state).toContain('Remember the project');
      return {
        answers: Object.fromEntries(
          Object.keys(args.questions).map((id) => [
            id,
            { type: 'boolean', probability: 0.9 },
          ]),
        ),
        usage: { inputTokens: 7, outputTokens: 3 },
        warnings: [],
      };
    },
  };
  const chat = new MockLanguageModelV4({
    doGenerate: (args) => classifier.doGenerate(args),
    doStream: async (args) => {
      order.push('generation');
      mainPrompts.push(args);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 'text' });
            controller.enqueue({
              type: 'text-delta',
              id: 'text',
              delta: 'Answer.',
            });
            controller.enqueue({ type: 'text-end', id: 'text' });
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage,
            });
            controller.close();
          },
        }),
      };
    },
  });
  const resolver: ChatSessionDependencies['modelResolver'] = {
    resolveInstinctCandidates: vi.fn<
      ChatSessionDependencies['modelResolver']['resolveInstinctCandidates']
    >((entries) =>
      entries.map((entry) =>
        entry.api === 'evaluation'
          ? {
              status: 'ready',
              entry,
              providerType: 'typesafe-ai',
              api: 'evaluation',
              model: evaluator,
            }
          : {
              status: 'ready',
              entry,
              providerType: 'openai',
              api: 'generation',
              model: entry.modelId === 'classifier' ? classifier : chat,
            },
      ),
    ),
    getLanguageModel: (entry) =>
      entry.modelId === 'classifier' ? classifier : chat,
    resolveModel: (entry) => ({
      ...entry,
      providerType: 'test',
      settings: {},
      contextSize: 32_000,
      contextSizeSource: 'user' as const,
      capabilities: { input: {}, output: {} },
      inputCapabilities: {},
    }),
    resolveModelInfo: () => ({
      displayName: 'Test Model',
      contextSize: 32_000,
      contextSizeSource: 'user' as const,
      capabilities: { input: {}, output: {} },
      inputCapabilities: {},
    }),
  };
  const configValue = {
    ...completeV2Config,
    providers: { test: { type: 'openai', settings: { apiKey: 'test-key' } } },
    modelSelection: {
      ...completeV2Config.modelSelection,
      chat: [{ providerId: 'test', modelId: 'chat' }],
      instincts: [
        {
          providerId: 'test',
          modelId: options.evaluationOnly ? 'native' : 'classifier',
          api: options.evaluationOnly ? 'evaluation' : 'generation',
        },
        ...(options.evaluationFallback
          ? [{ providerId: 'test', modelId: 'native', api: 'evaluation' }]
          : []),
      ],
    },
  };
  const config = {
    get: () => configValue,
    getRuntime: () => interpolateEnvironment(configValue, options.env ?? {}),
    getModelSelection: ((purpose) =>
      interpolateEnvironment(configValue, options.env ?? {}).modelSelection[
        purpose
      ]) as Config['getModelSelection'],
    subscribe: () => () => {},
  } as unknown as Config;
  const extension: ExtensionFactory = {
    identifier: 'memory',
    create: (deps) => {
      extensionDeps = deps;
      return {
        dataPartTransformers: {
          'instinct-test': () => [
            {
              type: 'memory',
              fields: [
                {
                  key: 'content',
                  kind: 'value',
                  value: 'persistent memory',
                  source: 'bot',
                },
              ],
            },
          ],
        },
        getInstinctClassificationRequest: () => ({
          prompt: 'Memory needed?',
          keys: {
            needed: { type: 'boolean', description: 'Memory helps.' },
          },
        }),
        onInstinct: async (ctx) => {
          order.push('reaction');
          contexts.push(ctx);
          ctx.prepare.appendPersistent([
            createDataPart('instinct-test', {}) as never,
          ]);
          ctx.prepare.appendProvisional([
            { type: 'text', text: 'provisional memory' },
          ]);
          ctx.prepare.appendEphemeral([
            { type: 'text', text: 'ephemeral memory' },
          ]);
          await Promise.resolve();
          if (options.interrupt && contexts.length === 1)
            deps.inbox.sendMessage(
              {
                id: 'interrupt',
                role: 'user',
                parts: [{ type: 'text', text: 'Critical replacement input' }],
              },
              SessionInboxUrgency.Critical,
            );
        },
        onStepStart: () => {
          order.push('step-start');
        },
        onStepComplete: (event) => {
          completed.push(event);
        },
      };
    },
  };
  const session = createChatSession({
    logging,
    config,
    modelResolver: resolver,
    dataDirectory: '/tmp/instinct-session-test',
    mcp: null,
    introspectionScope: createIntrospector({ logging }).child('sessions'),
    extensionFactories: [extension],
    basePrompt: 'You are Klex.',
    sessionContext: {
      kind: 'default',
      name: 'main',
      sessionId: 'instinct-test',
    },
  });
  const send = async (text: string) => {
    session.inbox.sendMessage(
      {
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text }],
      },
      SessionInboxUrgency.Default,
    );
    expect(await session.waitForIdle(2_000)).toBe(true);
  };
  return {
    session,
    decision: (args: Parameters<ExtensionDeps['makeDecision']>[0]) =>
      extensionDeps.makeDecision(args),
    send,
    order,
    contexts,
    completed,
    mainPrompts,
    classifier,
    evaluator,
    configValue,
    resolver,
  };
}

function exportedSpansJson(spans: readonly ReadableSpan[]): string {
  return JSON.stringify(
    spans.map((span) => ({
      name: span.name,
      attributes: span.attributes,
      events: span.events,
      links: span.links,
      status: span.status,
      resource: span.resource.attributes,
    })),
  );
}

function requiredSpan(
  span: ReadableSpan | undefined,
  name: string,
): ReadableSpan {
  if (span === undefined) throw new Error(`Missing trace span: ${name}`);
  return span;
}

describe('explicit extension decisions with automatic instincts disabled', () => {
  const request = {
    prompt: 'Memory needed?',
    context: 'Remember the project',
    keys: {
      needed: { type: 'boolean' as const, description: 'Memory helps.' },
    },
  };

  it('never invokes instinct hooks or resolves decision models during a normal step', async () => {
    const h = harness();
    try {
      h.configValue.instinct.enabled = true;
      await h.session.start();
      await h.send('Remember the project');
      expect(h.order.filter((event) => event !== 'step-start')).toEqual([
        'generation',
      ]);
      expect(h.contexts).toEqual([]);
      expect(h.resolver.resolveInstinctCandidates).not.toHaveBeenCalled();
    } finally {
      await h.session.close();
    }
  });

  it.each([
    { evaluationOnly: false, evaluationFallback: false },
    { evaluationOnly: true, evaluationFallback: false },
    { evaluationOnly: false, evaluationFallback: true },
  ])(
    'supports explicit decisions and per-extension accounting: %j',
    async (options) => {
      const h = harness(options);
      try {
        await h.session.start();
        const result = await h.decision(request);
        expect(result).toMatchObject({
          status: 'ok',
          answers: { needed: true },
        });
        expect(h.contexts).toEqual([]);
        expect(
          h.session.getSessionInfo().usage.extensions.memory?.total,
        ).toMatchObject({
          inputTokens: options.evaluationFallback
            ? 17
            : options.evaluationOnly
              ? 7
              : 10,
          outputTokens: options.evaluationFallback
            ? 8
            : options.evaluationOnly
              ? 3
              : 5,
        });
        expect(
          h.session.getSessionInfo().usage.extensions[
            'core:instinct-classifier'
          ],
        ).toBeUndefined();
      } finally {
        await h.session.close();
      }
    },
  );

  it('uses generation fallback without configured decision models', async () => {
    const h = harness();
    h.configValue.modelSelection.instincts = [];
    h.configValue.modelSelection.memory = [];
    h.configValue.modelSelection.compaction = [];
    try {
      await h.session.start();
      expect(await h.decision(request)).toMatchObject({ status: 'ok' });
      expect(h.resolver.resolveInstinctCandidates).toHaveBeenCalledWith([
        expect.objectContaining({ modelId: 'chat', api: 'generation' }),
      ]);
    } finally {
      await h.session.close();
    }
  });

  it('bounds a stalled decision by the caller deadline', async () => {
    const h = harness({ evaluationOnly: true });
    h.evaluator.doEvaluate = () => new Promise(() => {});
    try {
      await h.session.start();
      expect(await h.decision({ ...request, timeoutMs: 20 })).toMatchObject({
        status: 'timeout',
      });
    } finally {
      await h.session.close();
    }
  });

  it('returns unavailable when no candidate can be used', async () => {
    const h = harness();
    vi.mocked(h.resolver.resolveInstinctCandidates).mockReturnValue([]);
    try {
      await h.session.start();
      expect(await h.decision(request)).toMatchObject({
        status: 'unavailable',
      });
    } finally {
      await h.session.close();
    }
  });

  it('rejects invalid requests and cancellation without inference', async () => {
    const h = harness();
    try {
      await h.session.start();
      expect(await h.decision({ ...request, keys: {} })).toMatchObject({
        status: 'failed',
      });
      expect(await h.decision({ ...request, timeoutMs: 0 })).toMatchObject({
        status: 'failed',
      });
      expect(
        await h.decision({ ...request, abortSignal: AbortSignal.abort() }),
      ).toEqual({ status: 'aborted' });
      expect(h.resolver.resolveInstinctCandidates).not.toHaveBeenCalled();
    } finally {
      await h.session.close();
    }
    expect(await h.decision(request)).toEqual({ status: 'aborted' });
  });
});

// Historical automatic-phase coverage retained while the subsystem is disabled.
describe.skip('ChatSession instinct tracing', () => {
  const exporter = new InMemorySpanExporter();
  const processor = createTelemetrySpanProcessor('advanced');
  const policy = createTelemetryPolicy('advanced');
  let tracing: Tracing;
  let finishedBeforeMain: ReadableSpan[] = [];

  beforeAll(async () => {
    vi.stubGlobal('AI_SDK_TELEMETRY_INTEGRATIONS', []);
    // Exercise the production context manager, SDK registration, content gate,
    // and export-time privacy filtering rather than invoking telemetry hooks.
    tracing = createTracing({
      logging,
      serviceName: 'session-instinct-test',
      spanProcessor: processor,
      policy,
    });
    const delegate = new SimpleSpanProcessor(exporter);
    vi.spyOn(delegate, 'onStart').mockImplementation((span) => {
      if (span.attributes['klex.call.source'] === 'chat')
        finishedBeforeMain = exporter.getFinishedSpans();
    });
    processor.setDelegate(delegate);
    await tracing.start();
  });
  afterAll(async () => {
    await tracing.close();
    await exporter.shutdown();
    context.disable();
    trace.disable();
    vi.unstubAllGlobals();
  });

  it.each(
    (['no', 'basic', 'advanced', 'debug'] as const).flatMap((level) =>
      [
        {
          backend: 'generation',
          evaluationOnly: false,
          evaluationFallback: false,
        },
        {
          backend: 'evaluation',
          evaluationOnly: true,
          evaluationFallback: false,
        },
        {
          backend: 'mixed fallback',
          evaluationOnly: false,
          evaluationFallback: true,
        },
      ].map((options) => ({ level, ...options })),
    ),
  )(
    'applies $level policy to $backend instinct without losing accounting',
    async (options) => {
      exporter.reset();
      finishedBeforeMain = [];
      processor.setLevel(options.level);
      policy.setLevel(options.level);
      const records: ModelCallRecord[] = [];
      tracing.setModelCallSink((record) => records.push(record));
      const { session, send } = harness(options);
      try {
        await session.start();
        await send('Remember the project api_key=private-credential');
        expect(
          session.getSessionInfo().usage.extensions['core:instinct-classifier']
            ?.total,
        ).toMatchObject({
          inputTokens: options.evaluationFallback
            ? 17
            : options.evaluationOnly
              ? 7
              : 10,
          outputTokens: options.evaluationFallback
            ? 8
            : options.evaluationOnly
              ? 3
              : 5,
        });
      } finally {
        await session.close();
      }
      await tracing.forceFlush();

      const instinctRecords = records.filter(
        (record) => record.extensionId === 'core:instinct-classifier',
      );
      expect(instinctRecords.map((record) => record.api)).toEqual(
        options.evaluationFallback
          ? ['generation', 'evaluation']
          : [options.evaluationOnly ? 'evaluation' : 'generation'],
      );
      for (const record of instinctRecords) {
        expect(record.sessionId).toBe(session.sessionId);
        expect(record.source).toBe('extension');
        expect(record.tokenUsageReported).toBe(true);
      }
      expect(JSON.stringify(records)).not.toContain('Remember the project');
      const spans = exporter.getFinishedSpans();
      if (options.level === 'no' || options.level === 'basic') {
        expect(spans).toEqual([]);
        return;
      }
      expect(exportedSpansJson(spans)).not.toContain('private-credential');
      const named = (name: string) =>
        requiredSpan(
          spans.find((span) => span.name === name),
          name,
        );
      const root = named('session main');
      const turn = named('turn');
      const step = named('step');
      const phase = named('step.instinct');
      expect(phase.attributes).toMatchObject({
        'instinct.status': 'ready',
        'instinct.classifierStatus': 'ok',
      });
      const reaction = named('step.instinct.reaction');
      expect(reaction.attributes).toMatchObject({
        'klex.extension.id': 'memory',
        'klex.outcome': 'success',
      });
      expect(reaction.parentSpanContext?.spanId).toBe(
        phase.spanContext().spanId,
      );
      const classifier = named('step.instinct.classifier');
      const attempts = spans.filter((span) => span.name === 'instinct.attempt');
      const calls = spans.filter(
        (span) =>
          span.attributes['klex.call.source'] === 'extension' &&
          attempts.some(
            (attempt) =>
              attempt.spanContext().spanId === span.parentSpanContext?.spanId,
          ),
      );
      const main = requiredSpan(
        spans.find(
          (span) =>
            span.attributes['klex.call.source'] === 'chat' &&
            span.parentSpanContext?.spanId === step.spanContext().spanId,
        ),
        'main generation',
      );
      const mainChat = requiredSpan(
        spans.find(
          (span) =>
            span.attributes['klex.call.source'] === 'chat' &&
            span.attributes['gen_ai.operation.name'] === 'chat',
        ),
        'main chat span',
      );
      expect(turn?.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
      expect(step?.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
      expect(phase?.parentSpanContext?.spanId).toBe(step.spanContext().spanId);
      expect(classifier?.parentSpanContext?.spanId).toBe(
        phase.spanContext().spanId,
      );
      expect(main?.parentSpanContext?.spanId).toBe(step.spanContext().spanId);
      expect(attempts).toHaveLength(options.evaluationFallback ? 2 : 1);
      expect(calls).toHaveLength(attempts.length);
      expect(main.attributes).toMatchObject({
        'agento11y.record': false,
        'klex.model.api': 'generation',
        'gen_ai.request.stream': true,
      });
      expect(main.attributes['gen_ai.conversation.id']).toBeUndefined();
      expect(mainChat.attributes).toMatchObject({
        'agento11y.record': true,
        'klex.model.api': 'generation',
        'gen_ai.request.stream': true,
      });
      expect(mainChat.attributes['gen_ai.conversation.id']).toMatch(
        new RegExp(`^${session.sessionId}:`),
      );
      for (const span of [
        turn,
        step,
        phase,
        classifier,
        ...attempts,
        ...calls,
        main,
        mainChat,
      ]) {
        expect(span.spanContext().traceId).toBe(root.spanContext().traceId);
      }
      for (const attempt of attempts) {
        expect(attempt.parentSpanContext?.spanId).toBe(
          classifier.spanContext().spanId,
        );
        const call = requiredSpan(
          calls.find(
            (span) =>
              span.parentSpanContext?.spanId === attempt.spanContext().spanId,
          ),
          'instinct model call',
        );
        expect(call.attributes['agento11y.record']).toBe(false);
        expect(call.attributes['gen_ai.conversation.id']).toBeUndefined();
        expect(attempt.attributes).toMatchObject({
          'klex.model.api': call.attributes['klex.model.api'],
          'klex.model.provider_id': 'test',
          'klex.model.provider_type':
            call.attributes['klex.model.provider_type'],
          'klex.model.model_id': call.attributes['klex.model.model_id'],
          'klex.outcome':
            call.attributes['klex.model.api'] === 'generation' &&
            options.evaluationFallback
              ? 'error'
              : 'success',
        });
      }
      // Observe actual lifecycle order at the main span's onStart. Comparing
      // nanosecond timestamps is unreliable: SDK spans use per-span wall-clock
      // baselines with millisecond precision and high-resolution durations.
      expect(
        finishedBeforeMain.map((span) => span.spanContext().spanId),
      ).toEqual(
        expect.arrayContaining(
          [phase, classifier, ...attempts, ...calls].map(
            (span) => span.spanContext().spanId,
          ),
        ),
      );
      expect(calls.map((span) => span.attributes['klex.model.api'])).toEqual(
        options.evaluationFallback
          ? ['generation', 'evaluation']
          : [options.evaluationOnly ? 'evaluation' : 'generation'],
      );

      const successful = requiredSpan(
        calls.find(
          (span) =>
            span.attributes['klex.model.api'] ===
            (options.evaluationOnly || options.evaluationFallback
              ? 'evaluation'
              : 'generation'),
        ),
        'successful instinct call',
      );
      if (successful.name === 'evaluate') {
        expect(successful.attributes['klex.outcome']).toBe('success');
      } else {
        expect(
          successful.attributes['gen_ai.response.finish_reasons'],
        ).toContain('stop');
      }
      if (options.level === 'debug') {
        if (successful.name === 'evaluate') {
          expect(
            successful.attributes['klex.evaluation.input.content'],
          ).toContain('Remember the project');
          expect(
            successful.attributes['klex.evaluation.questions.content'],
          ).toContain('Memory helps.');
          expect(
            successful.attributes['klex.evaluation.answers.content'],
          ).toContain('0.9');
        } else {
          const instructions = JSON.parse(
            String(successful.attributes['gen_ai.system_instructions']),
          ) as { content: string }[];
          expect(
            instructions.map(({ content }) => content).join('\n'),
          ).toContain('# question\nid: "q0"');
          expect(successful.attributes['gen_ai.input.messages']).toContain(
            'Remember the project',
          );
          expect(successful.attributes['gen_ai.output.messages']).toContain(
            'q0',
          );
        }
        expect(main.attributes['gen_ai.input.messages']).toContain(
          'persistent memory',
        );
        expect(main.attributes['gen_ai.output.messages']).toContain('Answer.');
      } else {
        const exported = exportedSpansJson(spans);
        for (const content of [
          'Remember the project',
          'Memory needed?',
          'Memory helps.',
          'persistent memory',
          'provisional memory',
          'ephemeral memory',
          'Answer.',
          'invalid JSON',
        ])
          expect(exported).not.toContain(content);
        for (const call of [...calls, main]) {
          for (const key of [
            'gen_ai.system_instructions',
            'gen_ai.input.messages',
            'gen_ai.output.messages',
            'klex.evaluation.input.content',
            'klex.evaluation.questions.content',
            'klex.evaluation.answers.content',
          ]) {
            expect(call.attributes).not.toHaveProperty(key);
          }
        }
      }
    },
  );

  it.each(
    (['no', 'basic', 'advanced', 'debug'] as const).flatMap((level) =>
      (['generation', 'evaluation'] as const).map((api) => ({ level, api })),
    ),
  )(
    'keeps $api failures private at $level without losing accounting',
    async ({ level, api }) => {
      exporter.reset();
      processor.setLevel(level);
      policy.setLevel(level);
      const records: ModelCallRecord[] = [];
      tracing.setModelCallSink((record) => records.push(record));
      const { session, send, contexts } = harness({
        evaluationOnly: api === 'evaluation',
        classifierError: true,
      });
      try {
        await session.start();
        await send('Remember the project');
        expect(contexts[0]?.classification?.status).toBe('failed');
      } finally {
        await session.close();
      }
      await tracing.forceFlush();

      const instinctRecords = records.filter(
        (record) => record.extensionId === 'core:instinct-classifier',
      );
      expect(instinctRecords).toHaveLength(1);
      expect(instinctRecords[0]).toMatchObject({
        sessionId: session.sessionId,
        api,
        source: 'extension',
        isError: true,
        tokenUsageReported: false,
      });
      expect(JSON.stringify(records)).not.toContain('private-classifier-error');
      const spans = exporter.getFinishedSpans();
      if (level === 'no' || level === 'basic') {
        expect(spans).toEqual([]);
      } else {
        expect(
          spans.some((span) => span.attributes['klex.outcome'] === 'error'),
        ).toBe(true);
        expect(exportedSpansJson(spans)).not.toContain('private-credential');
        if (level === 'advanced') {
          expect(exportedSpansJson(spans)).not.toContain(
            'Remember the project',
          );
          expect(exportedSpansJson(spans)).not.toContain(
            'private-classifier-error',
          );
        }
      }
    },
  );
});

describe.skip('ChatSession instinct integration', () => {
  it.each(['generation', 'evaluation'] as const)(
    'interpolates explicit %s selections per run without changing persisted placeholders',
    async (api) => {
      const env = {
        INSTINCT_PROVIDER: 'test',
        INSTINCT_MODEL: api === 'evaluation' ? 'native' : 'classifier',
        INSTINCT_TENANT: 'first-tenant',
      };
      const { session, send, configValue, resolver, classifier, evaluator } =
        harness({
          evaluationOnly: api === 'evaluation',
          env,
        });
      const entry = {
        providerId: `\${env:INSTINCT_PROVIDER}`,
        modelId: `\${env:INSTINCT_MODEL}`,
        api,
        providerOptions: {
          custom: {
            tenant: `\${env:INSTINCT_TENANT}`,
            literal: '$${env:KEEP_LITERAL}',
          },
        },
      };
      configValue.modelSelection.instincts = [entry];
      const generate = vi.spyOn(classifier, 'doGenerate');
      const evaluate = vi.spyOn(evaluator, 'doEvaluate');
      try {
        await session.start();
        for (const tenant of ['first-tenant', 'second-tenant']) {
          env.INSTINCT_TENANT = tenant;
          await send('Remember the project');
          const providerOptions = {
            custom: { tenant, literal: `\${env:KEEP_LITERAL}` },
          };
          expect(resolver.resolveInstinctCandidates).toHaveBeenLastCalledWith([
            {
              ...entry,
              providerId: 'test',
              modelId: env.INSTINCT_MODEL,
              providerOptions,
            },
          ]);
          const calls =
            api === 'evaluation' ? evaluate.mock.calls : generate.mock.calls;
          expect(calls.at(-1)?.[0].providerOptions).toEqual(providerOptions);
          expect(configValue.modelSelection.instincts).toEqual([entry]);
        }
      } finally {
        await session.close();
      }
    },
  );

  it('classifies and awaits reactions, retaining persistent and successful provisional preparation', async () => {
    const {
      session,
      send,
      order,
      contexts,
      completed,
      mainPrompts,
      configValue,
      resolver,
    } = harness();
    try {
      await session.start();
      await send('Remember the project');
      expect(resolver.resolveInstinctCandidates).toHaveBeenCalledWith(
        configValue.modelSelection.instincts,
      );
      // Existing step-start notification precedes the executable-step check.
      expect(order.filter((entry) => entry !== 'step-start')).toEqual([
        'classifier',
        'reaction',
        'generation',
      ]);
      expect(contexts[0]?.classification).toMatchObject({
        status: 'ok',
        answers: { needed: true },
      });
      const prompt = JSON.stringify(mainPrompts[0]?.prompt);
      expect(prompt).toContain('persistent memory');
      expect(prompt).toContain('provisional memory');
      expect(prompt).toContain('ephemeral memory');
      const history = JSON.stringify(session.getMessages());
      expect(history).toContain('data-instinct-test');
      expect(history).toContain('provisional memory');
      expect(history).not.toContain('ephemeral memory');
      expect(completed[0]?.instinct?.classifierStatus).toBe('ok');
      expect(
        session.getSessionInfo().usage.extensions['core:instinct-classifier']
          ?.total.inputTokens,
      ).toBe(10);
      await send('Next input');
      expect(contexts[1]?.delta.initial).toBe(false);
      expect(
        contexts[1]?.delta.added.some((message) =>
          message.parts.some((part) => isDataPartOf('instinct-test', part)),
        ),
      ).toBe(true);
    } finally {
      await session.close();
    }
  });

  it.each([
    {
      purpose: 'memory',
      memory: [
        { providerId: 'test', modelId: 'memory' },
        { providerId: 'test', modelId: 'backup-memory' },
      ],
      compaction: [{ providerId: 'test', modelId: 'compaction' }],
    },
    {
      purpose: 'compaction',
      memory: [],
      compaction: [{ providerId: 'test', modelId: 'compaction' }],
    },
  ] as const)(
    'prefers ordered $purpose models over Chat when Instincts is empty',
    async ({ purpose, memory, compaction }) => {
      const { session, send, contexts, configValue, resolver } = harness();
      configValue.modelSelection.instincts = [];
      configValue.modelSelection.memory = [...memory];
      configValue.modelSelection.compaction = [...compaction];
      const expected = purpose === 'memory' ? memory : compaction;
      const before = structuredClone(configValue.modelSelection);
      try {
        await session.start();
        await send('Remember the project');
        expect(resolver.resolveInstinctCandidates).toHaveBeenCalledWith(
          expected.map((entry) => ({ ...entry, api: 'generation' })),
        );
        expect(contexts[0]?.classification).toMatchObject({
          status: 'ok',
          modelId: expected[0].modelId,
        });
        expect(configValue.modelSelection).toEqual(before);
      } finally {
        await session.close();
      }
    },
  );

  it('uses ordered Chat models through generation when Instincts, Memory and Compaction are empty without changing config', async () => {
    const { session, send, order, contexts, configValue, resolver } = harness();
    configValue.modelSelection.instincts = [];
    configValue.modelSelection.memory = [];
    configValue.modelSelection.compaction = [];
    const chatEntries = [
      {
        providerId: 'test',
        modelId: 'chat',
        providerOptions: { openai: { reasoningEffort: 'low' } },
      },
      { providerId: 'test', modelId: 'backup-chat' },
    ];
    configValue.modelSelection.chat = chatEntries;
    const before = structuredClone(configValue.modelSelection);
    try {
      await session.start();
      await send('Remember the project');
      expect(resolver.resolveInstinctCandidates).toHaveBeenCalledWith(
        chatEntries.map((entry) => ({ ...entry, api: 'generation' })),
      );
      expect(contexts[0]?.classification).toMatchObject({
        status: 'ok',
        modelId: 'chat',
        answers: { needed: true },
      });
      expect(order.filter((entry) => entry !== 'step-start')).toEqual([
        'classifier',
        'reaction',
        'generation',
      ]);
      expect(configValue.modelSelection).toEqual(before);
      expect(
        session.getSessionInfo().usage.extensions['core:instinct-classifier']
          ?.total.inputTokens,
      ).toBe(10);
    } finally {
      await session.close();
    }
  });

  it('accounts failed generation and evaluation fallback, then commits preparation before the main step', async () => {
    const { session, send, order, contexts, mainPrompts } = harness({
      evaluationFallback: true,
    });
    try {
      await session.start();
      await send('Remember the project');
      expect(order.filter((entry) => entry !== 'step-start')).toEqual([
        'classifier',
        'evaluation',
        'reaction',
        'generation',
      ]);
      expect(contexts[0]?.classification).toMatchObject({
        status: 'ok',
        modelId: 'native',
        answers: { needed: true },
        evaluation: { needed: { probability: 0.9 } },
      });
      expect(JSON.stringify(mainPrompts[0]?.prompt)).toContain(
        'provisional memory',
      );
      expect(
        session.getSessionInfo().usage.extensions['core:instinct-classifier']
          ?.total,
      ).toMatchObject({ inputTokens: 17, outputTokens: 8 });
    } finally {
      await session.close();
    }
  });

  it('rolls back an interrupted instinct, then classifies the new input before generating', async () => {
    const { session, send, contexts, completed, mainPrompts } = harness({
      interrupt: true,
    });
    try {
      await session.start();
      await send('Initial input');
      // The next clean step consumes the Critical input within this turn.
      expect(contexts).toHaveLength(2);
      expect(contexts[0]?.signal.aborted).toBe(true);
      expect(contexts[1]?.delta.initial).toBe(true);
      expect(
        contexts[1]?.delta.added.some((message) => message.id === 'interrupt'),
      ).toBe(true);
      expect(completed[0]?.instinctAborted).toBe(true);
      expect(mainPrompts).toHaveLength(1);
      expect(
        session
          .getMessages()
          .filter((message) =>
            message.parts.some((part) => isDataPartOf('instinct-test', part)),
          ),
      ).toHaveLength(mainPrompts.length);
    } finally {
      await session.close();
    }
  });
});
