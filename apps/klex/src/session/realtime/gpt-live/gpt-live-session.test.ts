import { EventEmitter } from 'node:events';

import { getEncoding } from 'js-tiktoken';
import { describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { AudioFrame, AudioSource } from '@/media-transport';
import { BoundedAsyncQueue } from '@/media-transport/async-queue';
import { SessionInboxUrgency } from '@/session/inbox';
import {
  appendExternalInteractionContext,
  type PreparedInferenceContext,
} from '@/session/interaction';

import {
  createGPTLiveProcessorFactory,
  type GPTLiveWebSocket,
} from './gpt-live-session';
import { truncateToTokenBudget } from './session-config';

const tokenizer = getEncoding('o200k_base');

describe('truncateToTokenBudget', () => {
  it('keeps text within budget unchanged', () => {
    expect(truncateToTokenBudget('Ada joined the meeting.', 450)).toBe(
      'Ada joined the meeting.',
    );
    const prose = 'Ada asked whether the launch moved to Thursday. '.repeat(20);
    expect(tokenizer.encode(prose).length).toBeLessThan(450);
    expect(truncateToTokenBudget(prose, 450)).toBe(prose);
  });

  it('cuts dense text to the budget on a character boundary', () => {
    for (const text of [
      '😀'.repeat(1_000),
      '会'.repeat(3_000),
      '{"a":1}'.repeat(500),
    ]) {
      const truncated = truncateToTokenBudget(text, 50);
      expect(tokenizer.encode(truncated).length).toBeLessThanOrEqual(50);
      expect(truncated.length).toBeGreaterThan(0);
      expect(text.startsWith(truncated)).toBe(true);
      expect(truncated).not.toMatch(/\uFFFD|\p{Cs}/u);
    }
  });
});

class FakeSocket extends EventEmitter implements GPTLiveWebSocket {
  readyState = 0;
  sent: string[] = [];
  sendError: Error | undefined;
  close = vi.fn(() => {
    this.readyState = 3;
  });
  terminate = vi.fn(() => {
    this.readyState = 3;
  });
  send(data: string): void {
    if (this.sendError !== undefined) throw this.sendError;
    this.sent.push(data);
  }
  open(): void {
    this.readyState = 1;
    this.emit('open');
  }
  message(event: object): void {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }
}

const logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};
const logging = {
  child: () => logger,
} as unknown as RootLogger;

const context: PreparedInferenceContext = {
  instructions: 'backend policy',
  messages: [{ role: 'user', content: 'existing history' }],
  tools: [],
  model: {
    modelId: 'gpt-live-1',
    contextSize: 128_000,
    inputCapabilities: {},
  },
  historyRevision: 1,
  updateWatermark: 0,
};

function setup(
  voiceId?: string,
  voice?: string,
  modelId = 'gpt-live-1',
  preparedContext = context,
) {
  const socket = new FakeSocket();
  let replacementSocket: FakeSocket | undefined;
  let connectionCount = 0;
  let connectedUrl: string | undefined;
  let authorization: string | string[] | undefined;
  const factory = createGPTLiveProcessorFactory({
    logging,
    voice,
    config: {
      voiceId,
      modelId,
      apiKey: 'secret-test-key',
      baseUrl: 'https://example.test/v1',
      responsesModelId: 'gpt-5.2',
    },
    connect: (url, options) => {
      connectedUrl = url;
      authorization = options.headers?.Authorization;
      connectionCount += 1;
      if (connectionCount === 1) return socket;
      replacementSocket = new FakeSocket();
      return replacementSocket;
    },
    startupTimeoutMs: 1_000,
    frontendInstructions: 'frontend voice policy',
  });
  const controller = new AbortController();
  const creating = factory.create({
    namespace: 'test',
    sessionId: 'call-1',
    signal: controller.signal,
    context: preparedContext,
  });
  return {
    socket,
    creating,
    controller,
    connection: () => ({ connectedUrl, authorization }),
    replacementSocket: () => replacementSocket,
  };
}

function source(queue: BoundedAsyncQueue<AudioFrame>): AudioSource {
  return {
    id: 'participant-1',
    metadata: { participantId: 'participant-1', trackId: 'track-1' },
    readable: queue,
    closed: new Promise(() => {}),
  };
}

function inputFrame(): AudioFrame {
  return {
    encoding: 'pcm-s16le',
    sampleRateHz: 48_000,
    channels: 1,
    sequence: 0,
    timestampUs: 0,
    data: new Uint8Array(1_920),
  };
}

describe('GPT-Live model session', () => {
  it('preserves the call-local user envelope in startup and replacement input', async () => {
    const messages = appendExternalInteractionContext(context.messages, {
      namespace: 'voice',
      externalSessionId: 'call-1',
      externalContext: { text: 'external session facts' },
    });
    const harness = setup(undefined, undefined, undefined, {
      ...context,
      messages,
    });
    try {
      harness.socket.open();
      const envelope = {
        status: 'completed',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: messages.at(-1)?.content }],
      };
      expect(
        JSON.parse(harness.socket.sent[0] ?? '{}').session.input.at(-1),
      ).toEqual(envelope);
      harness.socket.message({
        type: 'session.started',
        session: { id: 'live-1' },
      });
      await harness.creating;
      harness.socket.readyState = 3;
      harness.socket.emit('close');
      const replacement = harness.replacementSocket();
      expect(replacement).toBeDefined();
      replacement?.open();
      expect(
        JSON.parse(replacement?.sent[0] ?? '{}').session.input.at(-1),
      ).toEqual(envelope);
      expect(JSON.stringify(harness.socket.sent)).not.toContain(
        'response.create',
      );
      replacement?.message({
        type: 'session.started',
        session: { id: 'live-2' },
      });
    } finally {
      harness.controller.abort();
      await harness.creating.catch(() => undefined);
    }
  });
  it('uses explicit override, persisted voice, then the existing default', async () => {
    for (const [voiceId, voice, expected] of [
      [undefined, undefined, 'marin'],
      ['quartz', undefined, 'quartz'],
      ['quartz', 'cedar', 'cedar'],
    ]) {
      const harness = setup(voiceId, voice);
      harness.socket.open();
      expect(
        JSON.parse(harness.socket.sent[0] ?? '{}').session.audio.output.voice,
      ).toBe(expected);
      harness.socket.message({
        type: 'session.started',
        session: { id: 'live' },
      });
      await harness.creating;
      harness.controller.abort();
    }
  });
  it.each(['gpt-live-1', 'gpt-live-1-2026-10-01'])(
    'preserves selected model %s on startup and replacement connections',
    async (modelId) => {
      const harness = setup('quartz', undefined, modelId);
      try {
        harness.socket.open();
        expect(JSON.parse(harness.socket.sent[0] ?? '{}')).toMatchObject({
          type: 'session.start',
          session: { model: modelId, audio: { output: { voice: 'quartz' } } },
        });
        harness.socket.message({
          type: 'session.started',
          session: { id: 'live-1' },
        });
        await harness.creating;
        harness.socket.readyState = 3;
        harness.socket.emit('close');
        const replacement = harness.replacementSocket();
        expect(replacement).toBeDefined();
        replacement?.open();
        expect(JSON.parse(replacement?.sent[0] ?? '{}')).toMatchObject({
          type: 'session.start',
          session: { model: modelId, audio: { output: { voice: 'quartz' } } },
        });
        replacement?.message({
          type: 'session.started',
          session: { id: 'live-2' },
        });
      } finally {
        harness.controller.abort();
        await harness.creating.catch(() => undefined);
      }
    },
  );

  it('authenticates, starts with Responses delegation, and waits for readiness', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    await Promise.resolve();

    expect(setupResult.connection()).toEqual({
      connectedUrl: 'wss://example.test/v1/live/sessions',
      authorization: 'Bearer secret-test-key',
    });
    expect(JSON.parse(setupResult.socket.sent[0] ?? '{}')).toMatchObject({
      type: 'session.start',
      session: {
        model: 'gpt-live-1',
        instructions: `frontend voice policy\n\n${'backend policy'}`,
        input: [{ role: 'user' }],
        delegation: {
          type: 'responses',
          responses: {
            model: 'gpt-5.2',
            instructions: 'backend policy',
          },
        },
      },
    });

    let resolved = false;
    void setupResult.creating.then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    setupResult.socket.message({
      type: 'session.started',
      event_id: 'started-1',
      session: { id: 'live-1' },
    });
    await expect(setupResult.creating).resolves.toBeDefined();
  });

  it('mixes and resamples attached 48 kHz PCM input to Live audio appends', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      event_id: 'started-1',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const queue = new BoundedAsyncQueue<AudioFrame>(1);
    await session.audioInputs.attach(source(queue));
    await queue.push(inputFrame());
    await vi.waitFor(() => {
      expect(
        setupResult.socket.sent.some((entry) =>
          entry.includes('session.input_audio.append'),
        ),
      ).toBe(true);
    });
    const append = setupResult.socket.sent
      .map((entry) => JSON.parse(entry))
      .find((entry) => entry.type === 'session.input_audio.append');
    expect(Buffer.from(append.audio, 'base64')).toHaveLength(960);
  });

  it('buffers Live output and publishes resampled frames at 20 ms cadence', async () => {
    vi.useFakeTimers();
    try {
      const setupResult = setup();
      setupResult.socket.open();
      setupResult.socket.message({
        type: 'session.started',
        event_id: 'started-1',
        session: { id: 'live-1' },
      });
      const session = await setupResult.creating;
      const iterator = session.audioOutput[Symbol.asyncIterator]();
      const first = iterator.next();
      setupResult.socket.message({
        type: 'session.output_audio.delta',
        event_id: 'audio-1',
        delta: Buffer.alloc(15 * 960).toString('base64'),
      });
      await expect(first).resolves.toMatchObject({
        done: false,
        value: {
          encoding: 'pcm-s16le',
          sampleRateHz: 48_000,
          channels: 1,
          sequence: 0,
          timestampUs: 0,
          data: expect.any(Uint8Array),
        },
      });
      expect((await first).value?.data).toHaveLength(1_920);

      // The LiveKit sink gets the 60 ms lead up front.
      for (let sequence = 1; sequence <= 3; sequence += 1) {
        await expect(iterator.next()).resolves.toMatchObject({
          value: { sequence },
        });
      }
      let pacedSettled = false;
      const paced = iterator.next().then((result) => {
        pacedSettled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(19);
      expect(pacedSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(paced).resolves.toMatchObject({
        value: { sequence: 4, timestampUs: 80_000 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('pads and flushes a partial final output frame', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const next = session.audioOutput[Symbol.asyncIterator]().next();
    setupResult.socket.message({
      type: 'session.output_audio.delta',
      event_id: 'partial-audio',
      delta: Buffer.alloc(480).toString('base64'),
    });
    setupResult.socket.message({
      type: 'session.closed',
      session: { id: 'live-1' },
      reason: 'content',
      usage: { seconds: 1 },
    });

    await expect(next).resolves.toMatchObject({
      done: false,
      value: { data: expect.any(Uint8Array) },
    });
    expect((await next).value?.data).toHaveLength(1_920);
    await expect(session.closed).resolves.toMatchObject({ type: 'closed' });
  });

  it('sends recall answer text without canonical selections', async () => {
    const harness = setup();
    harness.socket.open();
    harness.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await harness.creating;
    harness.socket.message({
      type: 'session.delegation.created',
      offset_ms: 1,
      delegation: {
        id: 'delegation-1',
        target: 'responses',
        response_id: 'response-1',
      },
    });
    harness.socket.message({
      type: 'response.event',
      delegation_id: 'delegation-1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'recall-1',
          name: 'recallFromMemory',
          arguments: '{}',
        },
      },
    });
    harness.socket.message({
      type: 'response.event',
      delegation_id: 'delegation-1',
      event: { type: 'response.completed', response: { id: 'response-1' } },
    });
    await session.events[Symbol.asyncIterator]().next();
    await session.sendToolResult({
      executionId: 'recall-1',
      status: 'success',
      toolName: 'recallFromMemory',
      output: { answer: 'Ada owns deployment.', entities: ['Ada'], skills: [] },
    });
    expect(
      harness.socket.sent.map((entry) => JSON.parse(entry)),
    ).toContainEqual(
      expect.objectContaining({
        item: expect.objectContaining({ output: 'Ada owns deployment.' }),
      }),
    );
    await session.close();
  });

  it('correlates tool results and continues only after every call settles', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const events = session.events[Symbol.asyncIterator]();
    setupResult.socket.message({
      type: 'session.delegation.created',
      offset_ms: 1,
      delegation: {
        id: 'delegation-1',
        target: 'responses',
        response_id: 'response-1',
      },
    });
    for (const [callId, name] of [
      ['call-1', 'first'],
      ['call-2', 'second'],
    ])
      setupResult.socket.message({
        type: 'response.event',
        delegation_id: 'delegation-1',
        event: {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: callId,
            name,
            arguments: '{}',
          },
        },
      });
    setupResult.socket.message({
      type: 'response.event',
      delegation_id: 'delegation-1',
      event: {
        type: 'response.completed',
        response: { id: 'response-1' },
      },
    });
    expect((await events.next()).value).toMatchObject({
      type: 'tool-call',
      request: { executionId: 'call-1' },
    });
    expect((await events.next()).value).toMatchObject({
      type: 'tool-call',
      request: { executionId: 'call-2' },
    });
    await session.sendToolResult({
      executionId: 'call-2',
      status: 'success',
      output: { ok: 2 },
    });
    expect(
      JSON.parse(
        setupResult.socket.sent.find((entry) =>
          entry.includes('call-2:result'),
        ) ?? '{}',
      ),
    ).toMatchObject({ item: { output: '{"ok":2}' } });
    expect(
      setupResult.socket.sent.some((entry) =>
        entry.includes('response-1:continue'),
      ),
    ).toBe(false);
    await session.sendToolResult({
      executionId: 'call-1',
      status: 'error',
      code: 'timeout',
      error: 'timed out',
      retryable: true,
    });
    expect(
      JSON.parse(
        setupResult.socket.sent.find((entry) =>
          entry.includes('call-1:result'),
        ) ?? '{}',
      ),
    ).toMatchObject({
      item: {
        output: '{"error":"timed out","code":"timeout","retryable":true}',
      },
    });
    expect(
      setupResult.socket.sent.filter((entry) =>
        entry.includes('response-1:continue'),
      ),
    ).toHaveLength(1);
    await session.sendToolResult({
      executionId: 'call-1',
      status: 'error',
      code: 'timeout',
      error: 'timed out',
      retryable: true,
    });
    expect(
      setupResult.socket.sent.filter((entry) =>
        entry.includes('response-1:continue'),
      ),
    ).toHaveLength(1);
  });

  it('bounds serialized tool results before sending them', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const nextEvent = session.events[Symbol.asyncIterator]().next();
    setupResult.socket.message({
      type: 'session.delegation.created',
      offset_ms: 0,
      delegation: { id: 'd1', target: 'responses', response_id: 'r1' },
    });
    setupResult.socket.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'large-result',
          name: 'large',
          arguments: '{}',
        },
      },
    });
    await nextEvent;

    await session.sendToolResult({
      executionId: 'large-result',
      status: 'success',
      output: { value: 'x'.repeat(1_000_000) },
    });
    const sent = setupResult.socket.sent.find((entry) =>
      entry.includes('large-result:result'),
    );
    const output = JSON.parse(sent ?? '{}').item?.output as string;
    expect(output.length).toBeLessThanOrEqual(65_536);
    expect(JSON.parse(output)).toEqual({ value: `${'x'.repeat(4_096)}…` });
  });

  it('fails closed without settling a tool call when result sending fails', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const nextEvent = session.events[Symbol.asyncIterator]().next();
    setupResult.socket.message({
      type: 'session.delegation.created',
      offset_ms: 0,
      delegation: { id: 'd1', target: 'responses', response_id: 'r1' },
    });
    setupResult.socket.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'call-1',
          name: 'lookup',
          arguments: '{}',
        },
      },
    });
    await nextEvent;
    setupResult.socket.sendError = new Error('socket send failed');

    await expect(
      session.sendToolResult({
        executionId: 'call-1',
        status: 'success',
        output: { ok: true },
      }),
    ).rejects.toThrow('socket send failed');
    await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
    expect(setupResult.replacementSocket()).toBeUndefined();
  });

  it('returns invalid JSON as invalid-input without emitting an executable call', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const next = session.events[Symbol.asyncIterator]().next();
    setupResult.socket.message({
      type: 'session.delegation.created',
      offset_ms: 0,
      delegation: { id: 'd1', target: 'responses', response_id: 'r1' },
    });
    setupResult.socket.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'bad',
          name: 'unsafe',
          arguments: '{',
        },
      },
    });
    await expect(next).resolves.toMatchObject({
      value: {
        type: 'invalid-tool-call',
        result: { executionId: 'bad', status: 'error', code: 'invalid-input' },
      },
    });
  });

  it('preserves own prototype keys in tool-call input', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const nextEvent = session.events[Symbol.asyncIterator]().next();
    setupResult.socket.message({
      type: 'session.delegation.created',
      offset_ms: 0,
      delegation: { id: 'd1', target: 'responses', response_id: 'r1' },
    });
    setupResult.socket.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'prototype-input',
          name: 'prototype',
          arguments: '{"__proto__":{"preserved":true}}',
        },
      },
    });

    const event = (await nextEvent).value;
    expect(event).toMatchObject({ type: 'tool-call' });
    if (event?.type !== 'tool-call') throw new Error('Expected tool call');
    expect(event.request.input).toEqual(
      JSON.parse('{"__proto__":{"preserved":true}}'),
    );
    expect(Object.hasOwn(event.request.input, '__proto__')).toBe(true);
  });

  it('appends canonical updates and only requests explicitly responsive speech', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const event = {
      eventId: 'notice-1',
      sourceEnv: 'telegram',
      urgency: SessionInboxUrgency.Default,
      context: {
        sourceEnv: 'telegram',
        metadata: { channel: 'alerts' },
        content: [{ type: 'text' as const, text: 'Deployment complete' }],
      },
    };
    await session.sendUpdate({
      sequence: 7,
      eventId: 'notice-1',
      event,
      requestResponse: false,
    });
    const silent = setupResult.socket.sent
      .slice(-2)
      .map((entry) => JSON.parse(entry));
    expect(silent[0]).toMatchObject({
      type: 'response.item.create',
      event_id: 'notice-1',
      item: { role: 'user' },
    });
    expect(JSON.stringify(silent[0])).toContain('source: |');
    expect(JSON.stringify(silent[0])).toContain('Deployment complete');
    expect(silent[1]).toEqual({
      type: 'session.thinking.append',
      event_id: 'notice-1:thinking',
      delegation_id: null,
      content: silent[0].item.content[0].text,
    });
    await session.sendUpdate({
      sequence: 8,
      eventId: 'notice-2',
      event: { ...event, eventId: 'notice-2' },
      requestResponse: true,
    });
    const responsive = setupResult.socket.sent
      .slice(-2)
      .map((entry) => JSON.parse(entry));
    expect(responsive[0]).toMatchObject({
      type: 'response.item.create',
      event_id: 'notice-2',
    });
    expect(responsive[1]).toEqual({
      type: 'response.create',
      event_id: 'notice-2:respond',
    });
    expect(
      setupResult.socket.sent.filter((entry) =>
        entry.includes('session.thinking.append'),
      ),
    ).toHaveLength(1);

    const dense = '会議😀'.repeat(2_000);
    await session.sendUpdate({
      sequence: 9,
      eventId: 'notice-dense',
      event: {
        ...event,
        eventId: 'notice-dense',
        context: {
          ...event.context,
          content: [{ type: 'text', text: dense }],
        },
      },
      requestResponse: false,
    });
    const thinking = JSON.parse(setupResult.socket.sent.at(-1) ?? '{}');
    expect(thinking.type).toBe('session.thinking.append');
    expect(tokenizer.encode(thinking.content).length).toBeLessThanOrEqual(450);
    expect(thinking.content).not.toMatch(/\uFFFD|\p{Cs}/u);
    expect(thinking.content.length).toBeGreaterThan(0);

    const closing = session.close();
    await expect(
      session.sendUpdate({
        sequence: 10,
        eventId: 'notice-3',
        event: { ...event, eventId: 'notice-3' },
        requestResponse: false,
      }),
    ).rejects.toThrow('no longer accepting updates');
    setupResult.socket.message({
      type: 'session.closed',
      session: { id: 'live-1' },
      reason: 'close_requested',
      usage: { seconds: 1 },
    });
    await closing;
  });

  it('opens one safe replacement and refuses recovery during delegated work', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    setupResult.socket.readyState = 3;
    setupResult.socket.emit('close');
    const replacement = setupResult.replacementSocket();
    expect(replacement).toBeDefined();
    replacement?.open();
    expect(JSON.parse(replacement?.sent[0] ?? '{}').type).toBe('session.start');
    replacement?.message({
      type: 'session.started',
      session: { id: 'live-2' },
    });
    replacement?.message({
      type: 'session.delegation.created',
      offset_ms: 0,
      delegation: { id: 'd1', target: 'responses', response_id: 'r1' },
    });
    replacement?.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'pending-call',
          name: 'side_effect',
          arguments: '{}',
        },
      },
    });
    replacement?.emit('close');
    await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
  });

  it('disables replacement after conversation state advances', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const queue = new BoundedAsyncQueue<AudioFrame>(1);
    await session.audioInputs.attach(source(queue));
    await queue.push(inputFrame());
    await vi.waitFor(() =>
      expect(
        setupResult.socket.sent.some((entry) =>
          entry.includes('session.input_audio.append'),
        ),
      ).toBe(true),
    );

    setupResult.socket.readyState = 3;
    setupResult.socket.emit('close');

    await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
    expect(setupResult.replacementSocket()).toBeUndefined();
  });

  it.each([
    [4400, 'invalid_request'],
    [4402, 'insufficient_credits'],
    [4403, 'model_not_allowed'],
    [4503, 'no_upstream_target'],
  ])(
    'fails without a replacement when the gateway closes with %i',
    async (code, reason) => {
      const setupResult = setup();
      setupResult.socket.open();
      setupResult.socket.message({
        type: 'session.started',
        session: { id: 'live-1' },
      });
      const session = await setupResult.creating;
      setupResult.socket.readyState = 3;
      setupResult.socket.emit('close', code, Buffer.from(reason));
      const closure = await session.closed;
      expect(closure).toMatchObject({ type: 'failed' });
      if (closure.type !== 'failed') throw new Error('unexpected closure');
      expect(String(closure.error)).toContain(
        `GPT-Live session closed by the server: ${reason} (${code})`,
      );
      expect(setupResult.replacementSocket()).toBeUndefined();
    },
  );

  it.each([
    [1001, 'server_shutdown'],
    [4502, 'upstream_closed'],
  ])(
    'opens one replacement when the gateway closes with %i',
    async (code, reason) => {
      const setupResult = setup();
      try {
        setupResult.socket.open();
        setupResult.socket.message({
          type: 'session.started',
          session: { id: 'live-1' },
        });
        await setupResult.creating;
        setupResult.socket.readyState = 3;
        setupResult.socket.emit('close', code, Buffer.from(reason));
        expect(setupResult.replacementSocket()).toBeDefined();
      } finally {
        setupResult.controller.abort();
      }
    },
  );

  it.each([
    [402, false],
    [401, false],
    [503, true],
  ])(
    'handles an HTTP %i upgrade rejection (replacement: %s)',
    async (statusCode, replaced) => {
      const setupResult = setup();
      const response = Object.assign(new EventEmitter(), {
        statusCode,
        statusMessage: 'Rejected',
        headers: {},
      });
      setupResult.socket.emit('unexpected-response', {}, response);
      response.emit('data', Buffer.from('{"error":"insufficient_credits"}'));
      response.emit('end');
      if (replaced) {
        expect(setupResult.replacementSocket()).toBeDefined();
        setupResult.controller.abort();
        await setupResult.creating.catch(() => undefined);
        return;
      }
      await expect(setupResult.creating).rejects.toThrow(
        `GPT-Live handshake rejected: ${statusCode} Rejected`,
      );
      expect(setupResult.replacementSocket()).toBeUndefined();
    },
  );

  it('settles on the gateway session.closed before an out-of-credits close', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    setupResult.socket.message({
      type: 'session.closed',
      session: { id: 'live-1' },
      reason: 'close_requested',
      usage: { seconds: 42 },
    });
    setupResult.socket.readyState = 3;
    setupResult.socket.emit('close', 4402, Buffer.from('insufficient_credits'));
    await expect(session.closed).resolves.toMatchObject({
      type: 'closed',
      reason: 'close_requested',
    });
    expect(setupResult.replacementSocket()).toBeUndefined();
  });

  it('ends cleanly and logs the redacted event when a provider error has an unexpected code', async () => {
    logger.warn.mockClear();
    logger.error.mockClear();
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    setupResult.socket.message({
      type: 'error',
      error: {
        type: 'server_error',
        code: { code: 503 },
        message: 'upstream unavailable',
        authorization: 'Bearer secret-test-key',
      },
    });

    const closure = await session.closed;
    expect(closure).toMatchObject({ type: 'failed' });
    if (closure.type !== 'failed') throw new Error('unexpected closure');
    expect(String(closure.error)).toContain(
      'GPT-Live provider error 503: upstream unavailable',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      {
        providerSessionId: 'live-1',
        providerError: {
          type: 'error',
          error: {
            type: 'server_error',
            code: { code: 503 },
            message: 'upstream unavailable',
            authorization: '[REDACTED]',
          },
        },
      },
      'GPT-Live provider error event received',
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(
      'secret-test-key',
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        errorName: 'Error',
        errorMessage: 'GPT-Live provider error 503: upstream unavailable',
        errorStack: expect.stringContaining('GPT-Live provider error'),
        providerSessionId: 'live-1',
      }),
      'GPT-Live session failed',
    );
  });

  it('ignores late events from a replaced socket', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    setupResult.socket.readyState = 3;
    setupResult.socket.emit('close');
    const replacement = setupResult.replacementSocket();
    replacement?.open();
    replacement?.message({
      type: 'session.started',
      session: { id: 'live-2' },
    });

    setupResult.socket.emit('error', new Error('late stale error'));
    setupResult.socket.emit('close');
    setupResult.socket.message({
      type: 'error',
      error: { type: 'server_error', code: 'stale', message: 'late' },
    });
    await Promise.resolve();

    expect(replacement?.readyState).toBe(1);
    let closed = false;
    void session.closed.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
  });

  it('replays accepted updates and defers new updates until recovery is ready', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const event = {
      eventId: 'notice-1',
      sourceEnv: 'telegram',
      urgency: SessionInboxUrgency.Default,
      context: {
        sourceEnv: 'telegram',
        metadata: {},
        content: [{ type: 'text' as const, text: 'first update' }],
      },
    };
    await session.sendUpdate({
      sequence: 1,
      eventId: event.eventId,
      event,
      requestResponse: false,
    });

    setupResult.socket.readyState = 3;
    setupResult.socket.emit('close');
    const replacement = setupResult.replacementSocket();
    const deferredUpdate = session.sendUpdate({
      sequence: 2,
      eventId: 'notice-2',
      event: {
        ...event,
        eventId: 'notice-2',
        context: {
          ...event.context,
          content: [{ type: 'text', text: 'second update' }],
        },
      },
      requestResponse: false,
    });
    await Promise.resolve();
    expect(replacement?.sent).toEqual([]);

    replacement?.open();
    replacement?.message({
      type: 'session.started',
      session: { id: 'live-2' },
    });
    await deferredUpdate;
    const replacementEvents = replacement?.sent.map((entry) =>
      JSON.parse(entry),
    );
    expect(replacementEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'session.start' }),
        expect.objectContaining({
          type: 'response.item.create',
          event_id: 'notice-1',
        }),
        expect.objectContaining({
          type: 'response.item.create',
          event_id: 'notice-2',
        }),
        expect.objectContaining({
          type: 'session.thinking.append',
          event_id: 'notice-1:thinking',
        }),
        expect.objectContaining({
          type: 'session.thinking.append',
          event_id: 'notice-2:thinking',
        }),
      ]),
    );
    expect(
      replacementEvents?.some((entry) => entry.type === 'response.create'),
    ).toBe(false);
  });

  it('fails boundedly when a replacement never becomes ready', async () => {
    vi.useFakeTimers();
    try {
      const setupResult = setup();
      setupResult.socket.open();
      setupResult.socket.message({
        type: 'session.started',
        session: { id: 'live-1' },
      });
      const session = await setupResult.creating;
      setupResult.socket.readyState = 3;
      setupResult.socket.emit('close');
      expect(setupResult.replacementSocket()).toBeDefined();

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not continue a failed delegated response after tool completion', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const nextEvent = session.events[Symbol.asyncIterator]().next();
    setupResult.socket.message({
      type: 'session.delegation.created',
      offset_ms: 0,
      delegation: { id: 'd1', target: 'responses', response_id: 'r1' },
    });
    setupResult.socket.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'call-1',
          name: 'side_effect',
          arguments: '{}',
        },
      },
    });
    setupResult.socket.message({
      type: 'response.event',
      delegation_id: 'd1',
      event: { type: 'response.failed', response: { id: 'r1' } },
    });
    await expect(nextEvent).resolves.toMatchObject({
      value: { type: 'tool-call', request: { executionId: 'call-1' } },
    });
    await session.sendToolResult({
      executionId: 'call-1',
      status: 'success',
      output: { ok: true },
    });
    expect(
      setupResult.socket.sent.some((entry) => entry.includes('r1:continue')),
    ).toBe(false);
  });

  it('rejects oversized provider audio deltas', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    setupResult.socket.message({
      type: 'session.output_audio.delta',
      event_id: 'oversized-audio',
      delta: Buffer.alloc(96_002).toString('base64'),
    });
    await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
  });

  it('retains final transcripts when ordinary event delivery is blocked', async () => {
    vi.useFakeTimers();
    try {
      const setupResult = setup();
      setupResult.socket.open();
      setupResult.socket.message({
        type: 'session.started',
        session: { id: 'live-1' },
      });
      const session = await setupResult.creating;
      setupResult.socket.message({
        type: 'session.delegation.created',
        offset_ms: 0,
        delegation: { id: 'd1', target: 'responses', response_id: 'r1' },
      });
      for (let index = 0; index < 33; index += 1)
        setupResult.socket.message({
          type: 'response.event',
          delegation_id: 'd1',
          event: {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              call_id: `blocked-${index}`,
              name: 'blocked',
              arguments: '{}',
            },
          },
        });
      setupResult.socket.message({
        type: 'session.input_transcript.delta',
        event_id: 'final-transcript',
        delta: 'final words',
        start_ms: 10,
        end_ms: 20,
      });
      setupResult.socket.message({
        type: 'session.closed',
        session: { id: 'live-1' },
        reason: 'content',
        usage: { seconds: 1 },
      });

      await vi.advanceTimersByTimeAsync(2_001);
      await expect(session.closed).resolves.toMatchObject({ type: 'closed' });
      const observed = [];
      for await (const event of session.events) observed.push(event);
      expect(observed.slice(0, 32)).toHaveLength(32);
      expect(observed.at(-1)).toMatchObject({
        type: 'approximate-transcript-group',
        text: 'final words',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the graceful provider close handshake when aborted', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    setupResult.controller.abort();
    await vi.waitFor(() => {
      expect(JSON.parse(setupResult.socket.sent.at(-1) ?? '{}')).toEqual({
        type: 'session.close',
      });
    });
    setupResult.socket.message({
      type: 'session.closed',
      session: { id: 'live-1' },
      reason: 'close_requested',
      usage: { seconds: 1 },
    });
    await expect(session.closed).resolves.toEqual({
      type: 'closed',
      reason: 'close_requested',
    });
  });

  it('requires session.closed confirmation during teardown', async () => {
    const setupResult = setup();
    setupResult.socket.open();
    setupResult.socket.message({
      type: 'session.started',
      event_id: 'started-1',
      session: { id: 'live-1' },
    });
    const session = await setupResult.creating;
    const closing = session.close();
    expect(JSON.parse(setupResult.socket.sent.at(-1) ?? '{}')).toEqual({
      type: 'session.close',
    });
    setupResult.socket.message({
      type: 'session.closed',
      event_id: 'closed-1',
      reason: 'close_requested',
      session: { id: 'live-1' },
      usage: { seconds: 3 },
    });
    await expect(closing).resolves.toBeUndefined();
    await expect(session.closed).resolves.toEqual({
      type: 'closed',
      reason: 'close_requested',
    });
  });
});
