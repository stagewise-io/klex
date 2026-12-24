import { APICallError, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { RootLogger } from '@stagewise/logger';

import type { Config } from '@/config';
import type { IntrospectionScope } from '@/introspection';

import {
  type ChatSessionDependencies,
  createChatSession,
} from './chat-session';
import type {
  ExtensionDeps,
  GenerateTextArgs,
} from './extensions/extension-api';

const logging = {
  child: () => ({
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    warn: vi.fn(),
  }),
} as unknown as RootLogger;
function scope(path: string[] = []): IntrospectionScope {
  return {
    path,
    introspect: vi.fn(),
    child: (id) => scope([...path, id]),
    removeChild: vi.fn(),
  };
}
function call(
  value: string,
  finish: 'tool-calls' | 'content-filter' | 'error' = 'tool-calls',
) {
  return {
    content: [
      {
        type: 'tool-call' as const,
        toolCallId: value,
        toolName: 'submit',
        input: JSON.stringify({ value }),
      },
    ],
    finishReason: { unified: finish, raw: finish },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  };
}
async function harness(
  models: MockLanguageModelV4[],
  overrides: Partial<ChatSessionDependencies> = {},
  resolveEffort?: ChatSessionDependencies['modelResolver']['resolveEffort'],
) {
  let deps: ExtensionDeps | undefined;
  const modelResolver: ChatSessionDependencies['modelResolver'] = {
    ...(resolveEffort && { resolveEffort }),
    resolveInstinctCandidates: () => [],
    getLanguageModel: ({ modelId }) => {
      const model = models[Number(modelId)];
      if (!model) throw new Error('Unknown model');
      return model;
    },
    resolveModel: (entry) => ({
      ...(entry.providerOptions && { providerOptions: entry.providerOptions }),
      providerId: 'test',
      providerType: 'test',
      modelId: '0',
      settings: {},
      contextSize: 32_000,
      contextSizeSource: 'user' as const,
      capabilities: { input: {}, output: {} },
      inputCapabilities: {},
    }),
    resolveModelInfo: () => ({
      contextSize: 32_000,
      contextSizeSource: 'user' as const,
      displayName: 'Test',
      capabilities: { input: {}, output: {} },
      inputCapabilities: {},
    }),
  };
  const session = createChatSession({
    logging,
    config: {
      get: () => ({ modelSelection: { chat: ['test:0'] } }),
    } as unknown as Config,
    modelResolver,
    dataDirectory: '/tmp/klex-extension-generation-test',
    mcp: null,
    extensionFactories: [
      {
        identifier: 'test/generation',
        create: (next) => {
          deps = next;
          return {};
        },
      },
    ],
    introspectionScope: scope(),
    sessionContext: { kind: 'default', name: 'main', sessionId: 'default' },
    basePrompt: 'Test.',
    ...overrides,
  });
  await session.start();
  if (!deps) throw new Error('Extension dependencies missing');
  const submit = vi.fn(({ value }: { value: string }) => ({ value }));
  const args: GenerateTextArgs = {
    modelIds: models.map((_, index) => ({
      providerId: 'test',
      modelId: String(index),
    })),
    prompt: 'Submit a value.',
    tools: {
      submit: tool({
        inputSchema: z.object({ value: z.string() }),
        execute: submit,
      }),
    },
  };
  return { generate: deps.generateText, session, args, submit };
}

function structuredResponse(
  text: string,
  finish: 'stop' | 'content-filter' | 'error' = 'stop',
) {
  return {
    ...call('unused'),
    content: [{ type: 'text' as const, text }],
    finishReason: { unified: finish, raw: finish },
  };
}

describe('extension generation', () => {
  it('executes one step and retains text, model and usage without a learning-result contract', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [call('accepted')] });
    const { generate, session, args, submit } = await harness([model]);
    try {
      expect(await generate(args)).toMatchObject({
        success: true,
        text: '',
        modelId: '0',
        usage: { totalTokens: 2 },
      });
      expect(submit).toHaveBeenCalledOnce();
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(model.doGenerateCalls[0]?.toolChoice).toEqual({ type: 'auto' });
    } finally {
      await session.close();
    }
  });
  it.each(['content-filter', 'error', 'throw'] as const)(
    'falls back after %s',
    async (finish) => {
      const losing = new MockLanguageModelV4({
        doGenerate: async () => {
          if (finish === 'throw') throw new Error('Provider unavailable');
          return { ...call('unused', finish), content: [] };
        },
      });
      const winning = new MockLanguageModelV4({
        doGenerate: [call('winning')],
      });
      const { generate, session, args, submit } = await harness([
        losing,
        winning,
      ]);
      try {
        expect(await generate(args)).toMatchObject({
          success: true,
          modelId: '1',
        });
        expect(submit).toHaveBeenCalledOnce();
        expect(winning.doGenerateCalls).toHaveLength(1);
      } finally {
        await session.close();
      }
    },
  );
  it('classifies exhausted content-filter results', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [{ ...call('filtered', 'content-filter'), content: [] }],
    });
    const { generate, session, args } = await harness([model]);
    try {
      expect(await generate(args)).toMatchObject({
        success: false,
        failureReason: 'content-filter',
      });
    } finally {
      await session.close();
    }
  });
  it('requests schema-constrained output and returns the validated title', async () => {
    const response = {
      ...call('unused'),
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ title: 'Fixed deployment' }),
        },
      ],
      finishReason: { unified: 'stop' as const, raw: 'stop' },
    };
    const model = new MockLanguageModelV4({ doGenerate: [response] });
    const { generate, session, args } = await harness([model]);
    try {
      expect(
        await generate({
          ...args,
          tools: undefined,
          outputSchema: z.strictObject({ title: z.string().min(1) }),
        }),
      ).toMatchObject({
        success: true,
        output: { title: 'Fixed deployment' },
        modelId: '0',
        usage: { totalTokens: 2 },
      });
      expect(model.doGenerateCalls[0]?.responseFormat).toMatchObject({
        type: 'json',
        schema: {
          type: 'object',
          required: ['title'],
          additionalProperties: false,
        },
      });
    } finally {
      await session.close();
    }
  });

  it.each([
    'not json',
    '{}',
    '{"title": 42}',
    '{"title": "Fixed deployment", "extra": true}',
  ])('falls back after invalid structured output: %s', async (text) => {
    const response = (value: string) => ({
      ...call('unused'),
      content: [{ type: 'text' as const, text: value }],
      finishReason: { unified: 'stop' as const, raw: 'stop' },
    });
    const losing = new MockLanguageModelV4({ doGenerate: [response(text)] });
    const winning = new MockLanguageModelV4({
      doGenerate: [response('{"title":"Fixed deployment"}')],
    });
    const { generate, session, args } = await harness([losing, winning]);
    try {
      expect(
        await generate({
          ...args,
          tools: undefined,
          outputSchema: z.strictObject({ title: z.string().min(1) }),
        }),
      ).toMatchObject({
        success: true,
        output: { title: 'Fixed deployment' },
        modelId: '1',
      });
      expect(losing.doGenerateCalls).toHaveLength(1);
      expect(winning.doGenerateCalls).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it('records every model tried when reasoning exhausts the output budget', async () => {
    const exhausted = () =>
      new MockLanguageModelV4({
        doGenerate: [
          {
            ...call('unused'),
            content: [{ type: 'reasoning' as const, text: 'Thinking…' }],
            finishReason: { unified: 'length' as const, raw: 'MAX_TOKENS' },
          },
        ],
      });
    const { generate, session, args } = await harness([
      exhausted(),
      exhausted(),
    ]);
    try {
      const result = await generate({
        ...args,
        tools: undefined,
        outputSchema: z.strictObject({ title: z.string().min(1) }),
      });
      expect(result).toMatchObject({
        success: false,
        failureReason: 'all-models-failed',
        attempts: [
          { modelId: '0', outcome: 'failed' },
          { modelId: '1', outcome: 'failed' },
        ],
      });
      expect(result.success ? undefined : result.lastError).toBeInstanceOf(
        Error,
      );
      for (const attempt of result.attempts ?? [])
        expect(attempt.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      await session.close();
    }
  });

  it('executes tools once before a tool-free structured output step', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        call('accepted'),
        structuredResponse('{"title":"Fixed deployment"}'),
      ],
    });
    const { generate, session, args, submit } = await harness([model]);
    try {
      expect(
        await generate({
          ...args,
          outputSchema: z.strictObject({ title: z.string().min(1) }),
        }),
      ).toMatchObject({
        success: true,
        output: { title: 'Fixed deployment' },
        usage: { totalTokens: 4 },
      });
      expect(submit).toHaveBeenCalledOnce();
      expect(model.doGenerateCalls).toHaveLength(2);
      expect(model.doGenerateCalls[1]?.toolChoice).toEqual({ type: 'none' });
      expect(model.doGenerateCalls[1]?.prompt).toEqual(
        expect.arrayContaining([expect.objectContaining({ role: 'tool' })]),
      );
    } finally {
      await session.close();
    }
  });

  it.each([
    'invalid output',
    'throw',
    'content-filter',
    'error',
    'tool throw',
  ] as const)(
    'does not fall back after tool execution followed by %s',
    async (failure) => {
      let steps = 0;
      const losing = new MockLanguageModelV4({
        doGenerate: async () => {
          if (steps++ === 0) return call('accepted');
          if (failure === 'throw')
            throw new Error('Provider unavailable after tool execution');
          return structuredResponse(
            failure === 'content-filter' || failure === 'error'
              ? '{"title":"Filtered or failed response"}'
              : '{}',
            failure === 'content-filter' || failure === 'error'
              ? failure
              : 'stop',
          );
        },
      });
      const winning = new MockLanguageModelV4({
        doGenerate: [
          call('duplicate'),
          structuredResponse('{"title":"Duplicated effects"}'),
        ],
      });
      const { generate, session, args, submit } = await harness([
        losing,
        winning,
      ]);
      if (failure === 'tool throw')
        submit.mockImplementationOnce(() => {
          throw new Error('Tool failed after committing effects');
        });
      try {
        expect(
          await generate({
            ...args,
            outputSchema: z.strictObject({ title: z.string().min(1) }),
          }),
        ).toMatchObject({
          success: false,
          failureReason:
            failure === 'content-filter'
              ? 'content-filter'
              : 'all-models-failed',
        });
        expect(submit).toHaveBeenCalledOnce();
        expect(losing.doGenerateCalls).toHaveLength(2);
        expect(winning.doGenerateCalls).toHaveLength(0);
      } finally {
        await session.close();
      }
    },
  );

  it('replaces unreadable images before sending, as compaction needs', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
    const truncated = png.slice(0, 30) + png.slice(31);
    const model = new MockLanguageModelV4({
      doGenerate: [structuredResponse('Summary')],
    });
    const { generate, session } = await harness([model]);
    try {
      expect(
        await generate({
          modelIds: [{ providerId: 'test', modelId: '0' }],
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Summarize.' },
                { type: 'image', image: truncated, mediaType: 'image/png' },
              ],
            },
          ],
        }),
      ).toMatchObject({ success: true, text: 'Summary' });
      const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
      expect(prompt).not.toContain(truncated);
      expect(prompt).toContain(
        'Image omitted: the image/png data is unreadable',
      );
    } finally {
      await session.close();
    }
  });
  it('reports when every model rejected the request itself', async () => {
    const rejection = (statusCode: number) =>
      new APICallError({
        message: 'Invalid image',
        url: 'https://provider.test',
        requestBodyValues: {},
        statusCode,
      });
    const rejected = new MockLanguageModelV4({
      doGenerate: async () => {
        throw rejection(400);
      },
    });
    const unavailable = new MockLanguageModelV4({
      doGenerate: async () => {
        throw rejection(503);
      },
    });
    const all = await harness([rejected, rejected]);
    const mixed = await harness([rejected, unavailable]);
    try {
      expect(await all.generate(all.args)).toMatchObject({
        success: false,
        failureReason: 'all-models-failed',
        requestRejected: true,
      });
      const result = await mixed.generate(mixed.args);
      expect(result).toMatchObject({
        success: false,
        failureReason: 'all-models-failed',
      });
      expect(result).not.toHaveProperty('requestRejected');
    } finally {
      await all.session.close();
      await mixed.session.close();
    }
  });
  it('runs at low effort instead of the selection reasoning options', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [call('accepted')] });
    const resolveEffort = vi.fn(() => ({
      identity: { providerId: 'test', providerType: 'test', modelId: '0' },
      requested: 'low' as const,
      status: 'exact' as const,
      reasoning: 'low' as const,
      providerOptions: { test: { store: false } },
      reason: 'portable-level',
    }));
    const { generate, session, args } = await harness(
      [model],
      {},
      resolveEffort,
    );
    try {
      await generate({
        ...args,
        modelIds: [
          {
            providerId: 'test',
            modelId: '0',
            providerOptions: {
              test: { reasoningEffort: 'high', store: false },
            },
          },
        ],
      });
      expect(resolveEffort).toHaveBeenCalledWith(
        {
          providerId: 'test',
          modelId: '0',
          providerOptions: { test: { store: false } },
        },
        'low',
        undefined,
      );
      expect(model.doGenerateCalls[0]).toMatchObject({
        reasoning: 'low',
        providerOptions: { test: { store: false } },
      });
    } finally {
      await session.close();
    }
  });
  it('cancels before starting a model', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [call('unused')] });
    const { generate, session, args } = await harness([model]);
    const controller = new AbortController();
    controller.abort();
    try {
      expect(
        await generate({ ...args, abortSignal: controller.signal }),
      ).toMatchObject({ success: false, failureReason: 'aborted' });
      expect(model.doGenerateCalls).toHaveLength(0);
    } finally {
      await session.close();
    }
  });
});
