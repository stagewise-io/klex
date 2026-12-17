import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { Config } from '@/config';
import type { IntrospectionScope } from '@/introspection';
import { SessionInboxUrgency } from '@/session/inbox';

import { createChatSession, VOICE_TRANSCRIPT_FLUSH_MS } from './chat-session';
import type { ExtendedUIMessage } from './message-types';
import type { createTurn as createTurnType, Turn, TurnResult } from './turn';
import { messageRevision } from './utils/message-revision';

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

const timestamp = '2026-12-17T10:00:41.250Z';

function createSession() {
  return createChatSession({
    logging: { child: () => logger } as unknown as RootLogger,
    config: {
      get: () => ({
        officialName: 'Knuth',
        modelSelection: { chat: ['test:model'], compaction: [] },
      }),
    } as unknown as Config,
    modelResolver: { resolveModelInfo: () => undefined } as never,
    dataDirectory: '/tmp/klex-chat-session-voice-transcript-test',
    mcp: null,
    extensionFactories: [],
    introspectionScope: createScope(),
    sessionContext: { kind: 'default', name: 'main', sessionId: 'default' },
    basePrompt: 'You are Klex.',
  });
}

function transcripts(messages: readonly ExtendedUIMessage[]): string[] {
  return messages.flatMap((message) =>
    message.parts.flatMap((part) =>
      part.type === 'data-context' &&
      part.data.metadata.kind === 'realtime-transcript' &&
      part.data.content[0]?.type === 'text'
        ? [part.data.content[0].text]
        : [],
    ),
  );
}

function say(
  session: ReturnType<typeof createSession>,
  speaker: 'user' | 'assistant',
  text: string,
  callId = 'call-1',
) {
  session.recordRealtimeTranscript(callId, { speaker, text, timestamp });
}

describe('ChatSession voice transcripts', () => {
  afterEach(() => {
    vi.useRealTimers();
    createTurn.mockReset();
  });

  it('writes one open message in place while idle and marks each edit', async () => {
    const session = createSession();
    await session.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const fragment of ['I', 'want to', 'check my calendar'])
        say(session, 'user', fragment);
      expect(transcripts(session.getMessages())).toEqual([]);

      vi.advanceTimersByTime(VOICE_TRANSCRIPT_FLUSH_MS);
      const [placed] = session
        .getMessages()
        .filter((message) => message.id.startsWith('realtime-transcript:'));
      expect(transcripts(session.getMessages())).toEqual([
        '[Voice call transcript]\nCaller: I want to check my calendar',
      ]);
      expect(messageRevision(placed!)).toBe(0);

      say(session, 'assistant', 'Sure, one moment.');
      vi.advanceTimersByTime(VOICE_TRANSCRIPT_FLUSH_MS);
      const messages = session.getMessages();
      expect(messages.at(-1)).toBe(placed);
      expect(messageRevision(placed!)).toBe(1);
      expect(transcripts(messages)).toEqual([
        '[Voice call transcript]\nCaller: I want to check my calendar\nYou (voice): Sure, one moment.',
      ]);
      expect(createTurn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  it('closes the open message at a main step and queues speech during it', async () => {
    const session = createSession();
    await session.start();
    say(session, 'user', 'Move the dentist to Friday.');
    createTurn.mockImplementationOnce(
      (deps: Parameters<typeof createTurnType>[0]) =>
        ({
          run: async () => {
            const consumed = deps.beginStepInputWindow?.();
            expect(transcripts(deps.messages)).toEqual([
              '[Voice call transcript]\nCaller: Move the dentist to Friday.',
            ]);
            say(session, 'assistant', 'One moment');
            say(session, 'assistant', 'please.');
            say(session, 'user', 'Thanks');
            expect(transcripts(deps.messages)).toHaveLength(1);
            deps.flushPendingImmediate?.();
            consumed?.();
            say(session, 'user', 'Also cancel lunch.');
            return success;
          },
          abortGeneration: vi.fn(),
          abortTools: vi.fn(),
        }) as unknown as Turn,
    );
    try {
      session.inbox.sendMessage(
        {
          id: 'delegation',
          role: 'user',
          parts: [{ type: 'text', text: 'delegation' }],
        } as ExtendedUIMessage,
        SessionInboxUrgency.Default,
      );
      await expect(session.waitForIdle(1_000)).resolves.toBe(true);
      session.closeRealtimeTranscript('call-1');
      expect(transcripts(session.getMessages())).toEqual([
        '[Voice call transcript]\nCaller: Move the dentist to Friday.',
        '[Voice call transcript]\nYou (voice): One moment please.\nCaller: Thanks',
        '[Voice call transcript]\nCaller: Also cancel lunch.',
      ]);
    } finally {
      await session.close();
    }
  });

  it('keeps speech before an observation or inbox message that follows it', async () => {
    const session = createSession();
    await session.start();
    try {
      say(session, 'user', 'Before the tool.');
      session.recordRealtimeObservation({
        id: 'tool-call',
        role: 'user',
        parts: [{ type: 'text', text: 'tool' }],
      });
      say(session, 'user', 'After the tool.');
      session.closeRealtimeTranscript('call-1');
      const ids = session
        .getMessages()
        .map((message) =>
          message.id.startsWith('realtime-transcript:')
            ? 'transcript'
            : message.id,
        );
      expect(ids).toEqual(['transcript', 'tool-call', 'transcript']);
      expect(transcripts(session.getMessages())).toEqual([
        '[Voice call transcript]\nCaller: Before the tool.',
        '[Voice call transcript]\nCaller: After the tool.',
      ]);
    } finally {
      await session.close();
    }
  });

  it('keeps calls in separate messages', async () => {
    const session = createSession();
    await session.start();
    try {
      say(session, 'user', 'First call.', 'call-1');
      session.closeRealtimeTranscript('call-1');
      say(session, 'user', 'Second call.', 'call-2');
      session.closeRealtimeTranscript('call-2');
      expect(transcripts(session.getMessages())).toEqual([
        '[Voice call transcript]\nCaller: First call.',
        '[Voice call transcript]\nCaller: Second call.',
      ]);
    } finally {
      await session.close();
    }
  });

  it('keeps speech queued before the loop starts a turn when closing', async () => {
    const session = createSession();
    await session.start();
    session.inbox.sendMessage(
      {
        id: 'delegation',
        role: 'user',
        parts: [{ type: 'text', text: 'delegation' }],
      } as ExtendedUIMessage,
      SessionInboxUrgency.Default,
    );
    // The loop is active but has not reached its first turn yet.
    say(session, 'user', 'Never mind, bye.');
    await session.close();
    expect(createTurn).not.toHaveBeenCalled();
    expect(transcripts(session.getMessages())).toEqual([
      '[Voice call transcript]\nCaller: Never mind, bye.',
    ]);
  });

  it('writes open lines on graceful close', async () => {
    const session = createSession();
    await session.start();
    say(session, 'user', 'Bye.');
    await session.close();
    expect(transcripts(session.getMessages())).toEqual([
      '[Voice call transcript]\nCaller: Bye.',
    ]);
  });
});
