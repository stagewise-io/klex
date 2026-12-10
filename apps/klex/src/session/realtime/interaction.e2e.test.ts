import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import z from 'zod';

import type { RootLogger } from '@stagewise/logger';

import type { Config } from '@/config';
import { createIntrospector } from '@/introspection';
import type { Mcp } from '@/mcp';
import { createChatSession } from '@/session/chat';
import type { ChatSessionDependencies } from '@/session/chat/chat-session';
import { createRealtimeBridgeExt } from '@/session/chat/extensions/realtime-bridge';
import { createInteraction } from '@/session/interaction';
import { createSessionHost } from '@/session/session-host';
import type { ChatSessionHandle } from '@/session/types';

const logging = {
  child: () => ({
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    warn: vi.fn(),
  }),
} as unknown as RootLogger;
const modelInfo = {
  providerId: 'default-provider',
  providerType: 'test',
  modelId: 'configured-chat',
  settings: {},
  contextSize: 32000,
  capabilities: {},
  inputCapabilities: {},
};
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

describe('voice work through the configured default model', () => {
  it('keeps chat active, executes only model-selected tools, and continues after hangup', async () => {
    const interaction = createInteraction();
    let session: ChatSessionHandle | undefined;
    let step = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async () => {
      await blocked;
      return { ok: true };
    });
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              briefing: 'Test coworker. Test call; purpose unknown.',
              startupUserGreeting: 'Hallo',
            }),
          },
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage,
        warnings: [],
      }),
      doStream: async () => {
        step++;
        const parts =
          step === 1
            ? [
                {
                  type: 'tool-call' as const,
                  toolCallId: 'action',
                  toolName: 'act',
                  input: '{}',
                },
                {
                  type: 'finish' as const,
                  finishReason: {
                    unified: 'tool-calls' as const,
                    raw: 'tool-calls',
                  },
                  usage,
                },
              ]
            : [
                { type: 'text-start' as const, id: 'text' },
                {
                  type: 'text-delta' as const,
                  id: 'text',
                  delta: 'Work completed internally.',
                },
                { type: 'text-end' as const, id: 'text' },
                {
                  type: 'finish' as const,
                  finishReason: { unified: 'stop' as const, raw: 'stop' },
                  usage,
                },
              ];
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        };
      },
    });
    const modelResolver = {
      resolveInstinctCandidates: () => [],
      getLanguageModel: () => model,
      resolveModel: () => modelInfo,
      resolveModelInfo: () => modelInfo,
    } as unknown as ChatSessionDependencies['modelResolver'];
    const host = createSessionHost({
      logging,
      interaction,
      mcp: { hasUnacknowledgedEvents: () => false } as unknown as Mcp,
      introspection: createIntrospector({ logging }),
      basePrompt: 'Default execution agent',
      sessionFactory: (params) => {
        session = createChatSession({
          ...params,
          logging,
          config: {
            get: () => ({
              officialName: 'Knuth',
              modelSelection: {
                chat: ['default-provider:configured-chat'],
                compaction: [],
              },
            }),
          } as unknown as Config,
          modelResolver,
          dataDirectory: '/tmp/klex-voice-bridge-e2e',
          extensionFactories: [
            {
              identifier: 'test/identity',
              create: () => ({
                getSystemPromptPart: () => '<soul>Test coworker</soul>',
                getTools: () => ({
                  act: { inputSchema: z.object({}), execute },
                }),
              }),
            },
            createRealtimeBridgeExt(interaction),
          ],
        });
        return session;
      },
    });
    await host.start();
    const attachment = await host.attachRealtime({
      mode: 'realtime',
      externalSessionId: 'call',
      namespace: 'test',
      signal: new AbortController().signal,
      model: { modelId: 'voice', contextSize: 32000, inputCapabilities: {} },
    });
    try {
      const context = await attachment.bootstrap();
      expect(context.context.tools).toEqual([]);
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(model.doGenerateCalls[0]?.tools).toBeUndefined();
      expect(context.context.instructions).toContain(
        'Test call; purpose unknown.',
      );
      attachment.record({
        type: 'user-transcript',
        eventId: 'passive',
        timestamp: 'now',
        text: 'Hello',
      });
      expect(model.doStreamCalls).toHaveLength(0);
      attachment.submit({
        intent: 'task',
        text: 'Perform the work',
        eventId: 'work',
      });
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      expect(session?.getSessionInfo().runtimeState).not.toBe('leased');
      attachment.submit({
        intent: 'task',
        text: 'Use Thursday instead',
        eventId: 'correction',
      });
      expect(interaction.requests()[0]?.revision).toBe(2);
      attachment.detach();
      release();
      await expect(session!.waitForIdle(2000)).resolves.toBe(true);
      expect(execute).toHaveBeenCalledOnce();
      expect(model.doStreamCalls.length).toBeGreaterThan(1);
      expect(JSON.stringify(session?.getMessages())).toContain(
        'Work completed internally.',
      );
    } finally {
      release();
      attachment.detach();
      await host.close();
    }
  });
});
