import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, expect, it, vi } from 'vitest';

import { createLogger } from '@stagewise/logger';

import type { BotIssueReporter } from '@/bot-issues';
import {
  type Config,
  klexConfigSchema,
  type ModelSelectionEntry,
} from '@/config';
import type { IntrospectionScope } from '@/introspection';
import { createPlanLimits } from '@/plan-limits';
import { SessionInboxUrgency } from '@/session/inbox';

import {
  type ChatSessionDependencies,
  createChatSession,
} from './chat-session';

type ChatSessionHandle = ReturnType<typeof createChatSession>;

const RESET_AT = '2027-01-01T00:00:00Z';

function refusal(statusCode: number, code: string): APICallError {
  return new APICallError({
    url: 'https://gateway.test/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify({
      error: { message: code, type: code, code },
    }),
    responseHeaders: { 'x-klex-allowance-reset-at': RESET_AT },
    isRetryable: false,
    message: code,
  });
}

function replying(onCall: (options: LanguageModelV4CallOptions) => void) {
  return new MockLanguageModelV4({
    doStream: async (options) => {
      onCall(options);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 'text' });
            controller.enqueue({
              type: 'text-delta',
              id: 'text',
              delta: 'Answered.',
            });
            controller.enqueue({ type: 'text-end', id: 'text' });
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  });
}

function systemPrompt(options: LanguageModelV4CallOptions): string {
  return options.prompt
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n');
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function startSession(
  models: Record<string, MockLanguageModelV4>,
  issues: BotIssueReporter,
): Promise<{ session: ChatSessionHandle; attempted: string[] }> {
  const directory = await mkdtemp(join(tmpdir(), 'klex-plan-limits-'));
  const value = klexConfigSchema.parse({});
  value.modelSelection.chat = Object.keys(models).map((modelId) => ({
    providerId: 'klex-cloud',
    modelId,
  }));
  const attempted: string[] = [];
  const info = {
    displayName: 'Test',
    contextSize: 32_000,
    capabilities: { input: {}, output: {} },
    inputCapabilities: {},
  };
  const resolver: ChatSessionDependencies['modelResolver'] = {
    resolveInstinctCandidates: () => [],
    getLanguageModel: (entry: ModelSelectionEntry) => {
      attempted.push(entry.modelId);
      const model = models[entry.modelId];
      if (!model) throw new Error(`unknown model ${entry.modelId}`);
      return model;
    },
    resolveModel: (entry) => ({
      ...entry,
      ...info,
      providerType: 'chat-completions',
      settings: {},
    }),
    resolveModelInfo: () => info,
  };
  const scope = (): IntrospectionScope => ({
    path: [],
    introspect: vi.fn(),
    child: scope,
    removeChild: vi.fn(),
  });
  const session = createChatSession({
    logging: createLogger({ name: 'plan-limits-test' }),
    config: {
      get: () => value,
      getModelSelection: (purpose) => value.modelSelection[purpose],
    } as Config,
    modelResolver: resolver,
    dataDirectory: directory,
    mcp: null,
    extensionFactories: [],
    introspectionScope: scope(),
    sessionContext: { kind: 'default', name: 'default', sessionId: 'plan' },
    basePrompt: 'Help the user.',
    issues,
    planLimits: createPlanLimits({ issues }),
  });
  cleanups.push(async () => {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  await session.start();
  return { session, attempted };
}

function send(session: ChatSessionHandle, id: string): void {
  session.inbox.sendMessage(
    { id, role: 'user', parts: [{ type: 'text', text: `Message ${id}` }] },
    SessionInboxUrgency.Default,
  );
}

it('falls back from an exhausted allowance, tells the user once and skips the refused model', async () => {
  const issues = { report: vi.fn(), resolve: vi.fn() };
  const prompts: string[] = [];
  const { session, attempted } = await startSession(
    {
      premium: new MockLanguageModelV4({
        doStream: async () => {
          throw refusal(403, 'allowance_exhausted');
        },
      }),
      'klex-cloud/auto': replying((options) =>
        prompts.push(systemPrompt(options)),
      ),
    },
    issues,
  );

  send(session, 'first');
  await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 10_000 });
  await session.waitForIdle(3_000);
  expect(attempted).toEqual(['premium', 'klex-cloud/auto']);
  expect(prompts[0]).toContain('2027-01-01 00:00 UTC');
  expect(issues.report).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: 'inference_downgraded',
      category: 'allowance_exhausted',
    }),
  );

  send(session, 'second');
  await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
  expect(attempted).toEqual(['premium', 'klex-cloud/auto', 'klex-cloud/auto']);
  expect(prompts[1]).not.toContain('Plan notice');
});

it('stops without retrying while every chat model is refused', async () => {
  const issues = { report: vi.fn(), resolve: vi.fn() };
  const { session, attempted } = await startSession(
    {
      premium: new MockLanguageModelV4({
        doStream: async () => {
          throw refusal(403, 'allowance_exhausted');
        },
      }),
      'klex-cloud/auto': new MockLanguageModelV4({
        doStream: async () => {
          throw refusal(402, 'usage_limit_reached');
        },
      }),
    },
    issues,
  );

  send(session, 'first');
  await vi.waitFor(
    () =>
      expect(issues.report).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'inference_blocked',
          severity: 'blocking',
        }),
      ),
    { timeout: 10_000 },
  );
  await session.waitForIdle(3_000);
  expect(attempted).toEqual(['premium', 'klex-cloud/auto']);
  expect(issues.report).not.toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'turn_failed' }),
  );

  const blockedReports = () =>
    issues.report.mock.calls.filter(
      ([report]) => report.kind === 'inference_blocked',
    ).length;
  send(session, 'second');
  await vi.waitFor(() => expect(blockedReports()).toBe(2), {
    timeout: 10_000,
  });
  await session.waitForIdle(3_000);
  expect(attempted).toEqual(['premium', 'klex-cloud/auto']);
  expect(session.getSessionInfo().status).not.toBe('terminated');
  const blocked = issues.report.mock.calls.find(
    ([report]) => report.kind === 'inference_blocked',
  )?.[0];
  expect(blocked?.scope).toBe('session:default:default');
  expect(blocked?.context?.resetAt).toBe(new Date(RESET_AT).toISOString());
});
