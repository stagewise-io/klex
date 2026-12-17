import { EventEmitter } from 'node:events';

import { getEncoding } from 'js-tiktoken';
import { describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { SessionInboxUrgency } from '@/session/inbox';
import type {
  PreparedInferenceContext,
  RealtimeDelivery,
} from '@/session/interaction';

import type { RealtimeTurnGateOptions } from '../turn-gate';
import {
  createGPTLiveProcessorFactory,
  type GPTLiveWebSocket,
} from './gpt-live-session';
import { truncateToTokenBudget } from './session-config';

class FakeSocket extends EventEmitter implements GPTLiveWebSocket {
  readyState = 0;
  sent: string[] = [];
  close = vi.fn(() => {
    this.readyState = 3;
  });
  terminate = vi.fn(() => {
    this.readyState = 3;
  });
  send(data: string): void {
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
const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() };
const logging = { child: () => logger } as unknown as RootLogger;
const context: PreparedInferenceContext = {
  instructions: 'Voice identity',
  messages: [{ role: 'user', content: 'Prior conversation' }],
  tools: [{ name: 'forbidden', inputSchema: {} }],
  model: { modelId: 'gpt-live-1', contextSize: 128_000, inputCapabilities: {} },
  historyRevision: 1,
  updateWatermark: 0,
};
function prepare(
  startupUserGreeting?: string,
  turnGate: Partial<RealtimeTurnGateOptions> = { quietMs: 10 },
) {
  const socket = new FakeSocket();
  let replacement: FakeSocket | undefined;
  let connections = 0;
  const controller = new AbortController();
  const factory = createGPTLiveProcessorFactory({
    logging,
    config: {
      modelId: 'gpt-live-1',
      apiKey: 'test',
      baseUrl: 'https://example.test/v1',
    },
    connect: () => {
      if (connections++ === 0) return socket;
      replacement = new FakeSocket();
      return replacement;
    },
    startupTimeoutMs: 1000,
    turnGate,
  });
  const creating = factory.create({
    namespace: 'test',
    sessionId: 'call',
    signal: controller.signal,
    context: { ...context, startupUserGreeting },
  });
  return { socket, creating, controller, replacementSocket: () => replacement };
}
async function setup(
  startupUserGreeting?: string,
  turnGate?: Partial<RealtimeTurnGateOptions>,
) {
  const { socket, creating, controller } = prepare(
    startupUserGreeting,
    turnGate,
  );
  socket.open();
  socket.message({ type: 'session.started', session: { id: 'client' } });
  const session = await creating;
  const finish = async () => {
    const closing = session.close();
    socket.message({
      type: 'session.closed',
      session: { id: 'client' },
      reason: 'close_requested',
      usage: { seconds: 1 },
    });
    await closing;
  };
  return { socket, session, controller, finish };
}
const output: RealtimeDelivery = {
  callId: 'call',
  eventId: 'facts',
  sequence: 1,
  kind: 'result',
  text: 'The train leaves at noon.',
  delivery: 'when-idle',
};

describe('GPT-Live client delegation', () => {
  it('starts without a Responses backend or execution tools', async () => {
    const { socket, finish } = await setup();
    const start = JSON.parse(socket.sent[0]!);
    expect(start.session.delegation).toEqual({ type: 'client' });
    expect(JSON.stringify(start)).not.toContain('forbidden');
    await finish();
  });

  it.each(['Hi', 'Hallo'])(
    'seeds synthetic user greeting %s and does not append startup commentary',
    async (greeting) => {
      const { socket, session, finish } = await setup(greeting);
      expect(JSON.parse(socket.sent[0]!).session.input.at(-1)).toMatchObject({
        role: 'user',
        content: [{ type: 'input_text', text: greeting }],
      });
      const count = socket.sent.length;
      const sending = session.sendUpdate({
        sequence: 0,
        eventId: 'start',
        modelText: greeting,
        requestResponse: true,
        event: {
          eventId: 'start',
          sourceEnv: 'realtime',
          urgency: SessionInboxUrgency.Default,
          context: {
            sourceEnv: 'realtime',
            metadata: { kind: 'realtime-session-started' },
            content: [
              {
                type: 'text',
                text: 'Voice call connected. Participants can hear you now.',
              },
            ],
          },
        },
      });
      await sending;
      expect(socket.sent).toHaveLength(count);
      await finish();
    },
  );

  it('bounds a large passive MCP event to one quiet append, never commentary', async () => {
    const { socket, session, finish } = await setup();
    const sending = session.sendUpdate({
      sequence: 1,
      eventId: 'image-event',
      requestResponse: false,
      event: {
        eventId: 'image-event',
        sourceEnv: 'call-host',
        urgency: SessionInboxUrgency.Default,
        context: {
          sourceEnv: 'call-host',
          metadata: { kind: 'call-host-mcp-event' },
          content: [{ type: 'text', text: 'Image received. '.repeat(5000) }],
        },
      },
    });
    await vi.waitFor(() =>
      expect(
        socket.sent
          .map((raw) => JSON.parse(raw))
          .some((event) => event.event_id === 'image-event:0'),
      ).toBe(true),
    );
    const append = JSON.parse(socket.sent.at(-1)!);
    expect(append.type).toBe('session.thinking.append');
    expect(
      getEncoding('o200k_base').encode(append.content).length,
    ).toBeLessThanOrEqual(450);
    socket.message({
      type: 'session.thinking.appended',
      client_event_id: 'image-event:0',
    });
    await sending;
    expect(
      socket.sent
        .map((raw) => JSON.parse(raw))
        .filter((event) => event.event_id?.startsWith('image-event:')),
    ).toHaveLength(1);
    await finish();
  });

  it('correlates late transcripts and returns multiple acknowledged facts to the native delegation', async () => {
    const { socket, session, finish } = await setup();
    const events = session.events[Symbol.asyncIterator]();
    socket.message({
      type: 'session.delegation.created',
      event_id: 'delegate',
      offset_ms: 1000,
      delegation: { id: 'd1', type: 'delegation', target: 'client' },
    });
    socket.message({
      type: 'session.input_transcript.delta',
      event_id: 'speech',
      start_ms: 0,
      end_ms: 1000,
      delta: 'Find a train',
    });
    expect((await events.next()).value).toMatchObject({
      type: 'tool-call',
      request: {
        name: 'act',
        input: { text: 'Find a train' },
      },
    });
    await session.sendToolResult({
      executionId: 'd1',
      status: 'success',
      output: { requestId: 'r1' },
    });
    for (const [eventId, delivery, type] of [
      ['quiet', 'silent', 'thinking'],
      ['spoken', 'when-idle', 'commentary'],
    ] as const) {
      const sending = session.sendDelivery!({
        ...output,
        requestId: 'r1',
        revision: 1,
        eventId,
        delivery,
      });
      await vi.waitFor(() =>
        expect(
          socket.sent.some(
            (raw) => JSON.parse(raw).event_id === `${eventId}:0`,
          ),
        ).toBe(true),
      );
      expect(
        socket.sent
          .map((raw) => JSON.parse(raw))
          .find((event) => event.event_id === `${eventId}:0`),
      ).toMatchObject({ type: `session.${type}.append`, delegation_id: 'd1' });
      socket.message({
        type: `session.${type}.appended`,
        client_event_id: `${eventId}:0`,
      });
      await sending;
    }
    await finish();
  });

  it('deduplicates and chronologically orders transcript deltas for delegation', async () => {
    const { socket, session, finish } = await setup();
    for (const [event_id, start_ms, end_ms, delta] of [
      ['later', 500, 1000, 'a train'],
      ['earlier', 0, 500, 'Find '],
      ['later', 500, 1000, 'a train'],
    ] as const)
      socket.message({
        type: 'session.input_transcript.delta',
        event_id,
        start_ms,
        end_ms,
        delta,
      });
    socket.message({
      type: 'session.delegation.created',
      event_id: 'delegate',
      offset_ms: 1000,
      delegation: { id: 'd1', target: 'client' },
    });
    expect(
      (await session.events[Symbol.asyncIterator]().next()).value,
    ).toMatchObject({
      type: 'tool-call',
      request: { input: { text: 'Find a train' } },
    });
    await finish();
  });

  it.each(['delegation', 'append'] as const)(
    'does not replace a session after native %s state',
    async (kind) => {
      const h = prepare();
      h.socket.open();
      h.socket.message({ type: 'session.started', session: { id: 'client' } });
      const session = await h.creating;
      if (kind === 'delegation') {
        h.socket.message({
          type: 'session.delegation.created',
          event_id: 'delegate',
          offset_ms: 1000,
          delegation: { id: 'd1', target: 'client' },
        });
      } else {
        const delivery = session.sendDelivery!({
          ...output,
          delivery: 'silent',
        });
        await vi.waitFor(() =>
          expect(
            h.socket.sent.some((raw) => JSON.parse(raw).event_id === 'facts:0'),
          ).toBe(true),
        );
        h.socket.message({
          type: 'session.thinking.appended',
          client_event_id: 'facts:0',
        });
        await delivery;
      }
      h.socket.readyState = 3;
      h.socket.emit('close', 4502, Buffer.from('upstream_closed'));
      await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
      expect(h.replacementSocket()).toBeUndefined();
    },
  );

  it('configures a safe replacement and completes its close handshake', async () => {
    const h = prepare('Hallo');
    h.socket.open();
    h.socket.message({ type: 'session.started', session: { id: 'first' } });
    const session = await h.creating;
    h.socket.readyState = 3;
    h.socket.emit('close', 4502, Buffer.from('upstream_closed'));
    const replacement = h.replacementSocket()!;
    replacement.open();
    expect(JSON.parse(replacement.sent[0]!).session.input.at(-1)).toMatchObject(
      { role: 'user', content: [{ type: 'input_text', text: 'Hallo' }] },
    );
    replacement.message({ type: 'session.started', session: { id: 'second' } });
    const closing = session.close();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(JSON.parse(replacement.sent.at(-1)!)).toEqual({
      type: 'session.close',
    });
    replacement.message({
      type: 'session.closed',
      session: { id: 'second' },
      reason: 'close_requested',
      usage: { seconds: 1 },
    });
    await closing;
  });

  it('plays provider PCM as paced transport frames', async () => {
    const { socket, session, finish } = await setup();
    socket.message({
      type: 'session.output_audio.delta',
      delta: Buffer.from(new Int16Array(4800).fill(1000).buffer).toString(
        'base64',
      ),
    });
    const iterator = session.audioOutput[Symbol.asyncIterator]();
    const frames = [];
    for (let index = 0; index < 3; index++)
      frames.push((await iterator.next()).value);
    expect(frames).toEqual(
      [0, 1, 2].map((sequence) =>
        expect.objectContaining({
          encoding: 'pcm-s16le',
          sampleRateHz: 48_000,
          channels: 1,
          sequence,
          timestampUs: sequence * 20_000,
          data: expect.any(Uint8Array),
        }),
      ),
    );
    expect(frames.every((frame) => frame.data.byteLength === 1920)).toBe(true);
    await finish();
  });

  it.each(['!!!', Buffer.alloc(1_048_578).toString('base64')])(
    'rejects malformed or oversized provider audio',
    async (delta) => {
      const { socket, session } = await setup();
      socket.message({ type: 'session.output_audio.delta', delta });
      await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
    },
  );

  it('asks for repetition rather than inventing a missing task', async () => {
    const { socket, finish } = await setup();
    socket.message({
      type: 'session.delegation.created',
      event_id: 'missing',
      offset_ms: 1000,
      delegation: { id: 'd1', target: 'client' },
    });
    await vi.waitFor(() =>
      expect(
        socket.sent.some(
          (raw) => JSON.parse(raw).event_id === 'missing:missing',
        ),
      ).toBe(true),
    );
    expect(JSON.parse(socket.sent.at(-1)!).content).toContain('repeat');
    await finish();
  });

  it.each([
    [4400, 'invalid_request'],
    [4402, 'insufficient_credits'],
    [4403, 'model_not_allowed'],
    [4503, 'no_upstream_target'],
  ])(
    'fails without a replacement when the gateway closes with %i',
    async (code, reason) => {
      const setupResult = prepare();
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
      const setupResult = prepare();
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
      const setupResult = prepare();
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
    const setupResult = prepare();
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
    const setupResult = prepare();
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

  it('rejects direct execution and rejects pending delivery on provider failure', async () => {
    const { socket, session } = await setup();
    await expect(
      session.sendToolResult({
        executionId: 'unknown',
        status: 'success',
        output: {},
      }),
    ).rejects.toThrow('Unexpected execution tool');
    const sending = session.sendDelivery!(output);
    const rejected = expect(sending).rejects.toThrow('disconnected');
    await vi.waitFor(() =>
      expect(
        socket.sent.some((raw) => JSON.parse(raw).event_id === 'facts:0'),
      ).toBe(true),
    );
    socket.message({
      type: 'error',
      error: { code: 'rejected', message: 'Append rejected' },
    });
    await rejected;
    await expect(session.closed).resolves.toMatchObject({ type: 'failed' });
  });

  it('drains final transcript observations on close', async () => {
    const { socket, session, finish } = await setup();
    socket.message({
      type: 'session.input_transcript.delta',
      event_id: 'final',
      start_ms: 0,
      end_ms: 10,
      delta: 'Final words',
    });
    await finish();
    const observed = [];
    for await (const event of session.events) observed.push(event);
    expect(observed.at(-1)).toMatchObject({
      type: 'approximate-transcript-group',
      text: 'Final words',
    });
  });
});

describe('GPT-Live spoken deliveries', () => {
  const callerSays = (socket: FakeSocket, eventId: string) =>
    socket.message({
      type: 'session.input_transcript.delta',
      event_id: eventId,
      start_ms: 0,
      end_ms: 100,
      delta: 'and also',
    });
  const appends = (socket: FakeSocket) =>
    socket.sent
      .map((raw) => JSON.parse(raw))
      .filter((event) => event.event_id === 'facts:0');
  const factIds = (socket: FakeSocket) =>
    socket.sent
      .map((raw) => JSON.parse(raw))
      .filter((event) => event.type === 'session.commentary.append')
      .map((event) => event.event_id);

  it('appends commentary only after the caller pauses without stalling later updates', async () => {
    const { socket, session, finish } = await setup(undefined, {
      quietMs: 1_000,
      maxWaitMs: 10_000,
    });
    vi.useFakeTimers();
    try {
      callerSays(socket, 'first');
      await session.sendDelivery!(output);
      const quiet = session.sendDelivery!({
        ...output,
        eventId: 'context',
        delivery: 'silent',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.sent.map((raw) => JSON.parse(raw).event_id)).toContain(
        'context:0',
      );
      socket.message({
        type: 'session.thinking.appended',
        client_event_id: 'context:0',
      });
      await quiet;
      await vi.advanceTimersByTimeAsync(600);
      callerSays(socket, 'second');
      await vi.advanceTimersByTimeAsync(900);
      expect(appends(socket)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(appends(socket)).toMatchObject([
        { type: 'session.commentary.append' },
      ]);
      socket.message({
        type: 'session.commentary.appended',
        client_event_id: 'facts:0',
      });
    } finally {
      vi.useRealTimers();
    }
    await finish();
  });

  it('appends the fact quietly when the caller talks past the max wait', async () => {
    const { socket, session, finish } = await setup(undefined, {
      quietMs: 1_000,
      maxWaitMs: 10_000,
    });
    vi.useFakeTimers();
    try {
      callerSays(socket, 'start');
      await session.sendDelivery!(output);
      for (let elapsed = 0; elapsed < 10_000; elapsed += 500) {
        callerSays(socket, `more-${elapsed}`);
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(appends(socket)).toMatchObject([
        { type: 'session.thinking.append' },
      ]);
      socket.message({
        type: 'session.thinking.appended',
        client_event_id: 'facts:0',
      });
    } finally {
      vi.useRealTimers();
    }
    await finish();
  });

  it('retries a held append that the provider did not acknowledge', async () => {
    const { socket, session, finish } = await setup(undefined, {
      quietMs: 1_000,
      maxWaitMs: 10_000,
    });
    vi.useFakeTimers();
    try {
      callerSays(socket, 'talking');
      await session.sendDelivery!(output);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(appends(socket)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(appends(socket)).toHaveLength(2);
      socket.message({
        type: 'session.commentary.appended',
        client_event_id: 'facts:0',
      });
    } finally {
      vi.useRealTimers();
    }
    await finish();
  });

  it('resumes a retried held append after its acknowledged chunks', async () => {
    const { socket, session, finish } = await setup(undefined, {
      quietMs: 1_000,
      maxWaitMs: 10_000,
    });
    vi.useFakeTimers();
    try {
      callerSays(socket, 'talking');
      await session.sendDelivery!({ ...output, text: 'word '.repeat(800) });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(factIds(socket)).toEqual(['facts:0']);
      socket.message({
        type: 'session.commentary.appended',
        client_event_id: 'facts:0',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(factIds(socket)).toEqual(['facts:0', 'facts:1']);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(factIds(socket)).toEqual(['facts:0', 'facts:1', 'facts:1']);
      socket.message({
        type: 'session.commentary.appended',
        client_event_id: 'facts:1',
      });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    await finish();
  });

  it('sends a later silent update only after a released spoken append', async () => {
    const { socket, session, finish } = await setup();
    const spoken = session.sendDelivery!(output);
    const quiet = session.sendDelivery!({
      ...output,
      eventId: 'context',
      delivery: 'silent',
    });
    await vi.waitFor(() => expect(appends(socket)).toHaveLength(1));
    const ids = () => socket.sent.map((raw) => JSON.parse(raw).event_id);
    expect(ids()).not.toContain('context:0');
    socket.message({
      type: 'session.commentary.appended',
      client_event_id: 'facts:0',
    });
    await spoken;
    await vi.waitFor(() => expect(ids()).toContain('context:0'));
    socket.message({
      type: 'session.thinking.appended',
      client_event_id: 'context:0',
    });
    await quiet;
    await finish();
  });

  it('keeps a retried held append ahead of updates queued behind it', async () => {
    const { socket, session, finish } = await setup(undefined, {
      quietMs: 1_000,
      maxWaitMs: 10_000,
    });
    vi.useFakeTimers();
    try {
      callerSays(socket, 'talking');
      await session.sendDelivery!(output);
      await vi.advanceTimersByTimeAsync(1_000);
      const quiet = session.sendDelivery!({
        ...output,
        eventId: 'context',
        delivery: 'silent',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const ids = () =>
        socket.sent
          .map((raw) => JSON.parse(raw))
          .filter((event) => String(event.type).endsWith('.append'))
          .map((event) => `${event.type}:${event.event_id}`);
      expect(ids()).toEqual([
        'session.commentary.append:facts:0',
        'session.commentary.append:facts:0',
      ]);
      socket.message({
        type: 'session.commentary.appended',
        client_event_id: 'facts:0',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ids().at(-1)).toBe('session.thinking.append:context:0');
      socket.message({
        type: 'session.thinking.appended',
        client_event_id: 'context:0',
      });
      await quiet;
    } finally {
      vi.useRealTimers();
    }
    await finish();
  });

  it('rejects a spoken delivery once the session has ended', async () => {
    const { socket, session } = await setup(undefined, {
      quietMs: 1_000,
      maxWaitMs: 10_000,
    });
    callerSays(socket, 'talking');
    const sending = session.sendDelivery!(output);
    socket.message({
      type: 'error',
      error: { code: 'rejected', message: 'Append rejected' },
    });
    await expect(sending).rejects.toThrow('GPT-Live session is closed');
    expect(appends(socket)).toHaveLength(0);
  });
});

describe('truncateToTokenBudget', () => {
  it('preserves bounded text and cuts dense text on character boundaries', () => {
    const tokenizer = getEncoding('o200k_base');
    expect(truncateToTokenBudget('Train at noon.', 450)).toBe('Train at noon.');
    for (const text of ['😀'.repeat(1000), '会'.repeat(3000)]) {
      const truncated = truncateToTokenBudget(text, 50);
      expect(tokenizer.encode(truncated).length).toBeLessThanOrEqual(50);
      expect(truncated.length).toBeGreaterThan(0);
      expect(truncated).not.toMatch(/\uFFFD|\p{Cs}/u);
    }
  });
});
