import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { AudioFrame, AudioSource } from '@/media-transport';
import { BoundedAsyncQueue } from '@/media-transport/async-queue';
import type { SessionInboxEvent } from '@/session/inbox';
import type { PreparedInferenceContext } from '@/session/interaction';

import type { RealtimeModelSession } from '../model-session';
import {
  contextWindowCompression,
  createGeminiLiveProcessorFactory,
  type GeminiLiveDebugOptions,
  type GeminiLiveReconnectPolicy,
  type GeminiRealtimeWebSocket,
  geminiLiveDebugOptionsFromEnv,
} from './gemini-live-session';
import { parseGeminiLiveServerEvents } from './wire-events';

interface WireMessage {
  readonly setup?: {
    readonly model?: string;
    readonly sessionResumption?: unknown;
    readonly contextWindowCompression?: unknown;
    readonly tools?: readonly {
      readonly functionDeclarations: readonly { readonly name: string }[];
    }[];
  };
  readonly clientContent?: {
    readonly turns: readonly {
      readonly role: string;
      readonly parts: readonly { readonly text?: string }[];
    }[];
    readonly turnComplete: boolean;
  };
  readonly realtimeInput?: {
    readonly audio?: { readonly mimeType: string };
    readonly video?: { readonly data: string; readonly mimeType: string };
  };
  readonly toolResponse?: unknown;
}

/** One WebSocket of the fake Gemini Live server. */
class FakeGeminiSocket extends EventEmitter implements GeminiRealtimeWebSocket {
  readyState = 0;
  readonly sent: WireMessage[] = [];
  /** Keeps a close handshake pending until `finishClose()`. */
  holdClose = false;
  close = vi.fn(() => {
    this.readyState = 2;
    if (!this.holdClose) queueMicrotask(() => this.finishClose());
  });
  terminate = vi.fn(() => this.finishClose(1006));
  finishClose(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(''));
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  open(): void {
    this.readyState = 1;
    this.emit('open');
  }
  message(event: object): void {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }
  drop(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }
  get setup(): NonNullable<WireMessage['setup']> {
    return this.sent[0]?.setup ?? {};
  }
  after(index: number): WireMessage[] {
    return this.sent.slice(index);
  }
}

const info = vi.fn();
const warn = vi.fn();
const debug = vi.fn();
const logging = {
  child: () => ({ info, warn, debug }),
} as unknown as RootLogger;

const policy: Partial<GeminiLiveReconnectPolicy> = {
  maxAttempts: 3,
  initialDelayMs: 1,
  maxDelayMs: 2,
  graceMs: 5_000,
  goAwayMarginMs: 0,
};

function context(
  override: Partial<PreparedInferenceContext> = {},
): PreparedInferenceContext {
  return {
    model: {
      modelId: 'gemini-3.8-live',
      contextSize: 100_000,
      inputCapabilities: {},
    },
    instructions: 'You are Klex Gemini.',
    tools: [
      {
        name: 'get_weather',
        description: 'Get weather for a city',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    messages: [{ role: 'user', content: 'Earlier canonical message' }],
    historyRevision: 1,
    updateWatermark: 0,
    ...override,
  };
}

function frame(): AudioFrame {
  return {
    encoding: 'pcm-s16le',
    sampleRateHz: 48_000,
    channels: 1,
    sequence: 0,
    timestampUs: 0,
    data: new Uint8Array(960 * 2),
  };
}

function update(text: string, requestResponse = false) {
  return {
    sequence: 1,
    eventId: `evt-${text}`,
    requestResponse,
    event: {
      context: {
        sourceEnv: 'system',
        metadata: {},
        content: [{ type: 'text', text }],
      },
    } as unknown as SessionInboxEvent,
  };
}

const handleUpdate = (newHandle: string) => ({
  sessionResumptionUpdate: { newHandle, resumable: true },
});

async function start(
  options: {
    debug?: GeminiLiveDebugOptions;
    video?: boolean;
    modelId?: string;
  } = {},
) {
  const sockets: FakeGeminiSocket[] = [];
  const factory = createGeminiLiveProcessorFactory({
    logging,
    config: {
      modelId: options.modelId ?? 'gemini-3.8-live',
      apiKey: 'test-google-key',
      websocketUrl: 'wss://example.test/gemini-live',
    },
    connect: () => {
      const socket = new FakeGeminiSocket();
      sockets.push(socket);
      return socket;
    },
    reconnectPolicy: policy,
    debug: options.debug ?? {},
    video: options.video ?? false,
  });
  const promise = factory.create({
    namespace: 'test',
    sessionId: 'session',
    signal: new AbortController().signal,
    context: context(),
  });
  sockets[0]?.open();
  sockets[0]?.message({ setupComplete: {} });
  const processor = await promise;
  const input = new BoundedAsyncQueue<AudioFrame>(4);
  const source: AudioSource = {
    id: 'microphone',
    metadata: { participantId: 'caller', trackId: 'microphone' },
    readable: input,
    closed: new Promise(() => undefined),
  };
  await processor.audioInputs.attach(source);
  return { sockets, processor, input };
}

async function nextSocket(
  sockets: FakeGeminiSocket[],
  index: number,
): Promise<FakeGeminiSocket> {
  await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(index));
  const socket = sockets[index];
  if (!socket) throw new Error('missing socket');
  return socket;
}

function texts(messages: WireMessage[]): (string | undefined)[] {
  return messages.flatMap(
    (message) =>
      message.clientContent?.turns.flatMap((turn) =>
        turn.parts.map((part) => part.text),
      ) ?? [],
  );
}

let processorUnderTest: RealtimeModelSession | undefined;

afterEach(async () => {
  await processorUnderTest?.close();
  processorUnderTest = undefined;
  info.mockClear();
  warn.mockClear();
  debug.mockClear();
});

const still = {
  mimeType: 'image/jpeg' as const,
  width: 2,
  height: 2,
  timestampUs: 0,
  detail: 'high' as const,
  data: new Uint8Array([1]),
};

function videoFrames(messages: WireMessage[]): WireMessage[] {
  return messages.filter((message) => message.realtimeInput?.video);
}

describe('Gemini live video across reconnects', () => {
  it('resends the latest frame and gap notes once a resumed setup completes', async () => {
    const { sockets, processor } = await start({ video: true });
    processorUnderTest = processor;
    const video = processor.videoInput;
    if (!video) throw new Error('Expected a video lane');
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    await video.write(still);
    expect(videoFrames(first.sent)).toHaveLength(1);

    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    await video.describe('[Video] Dana started sharing their screen.');
    second.open();
    expect(videoFrames(second.sent)).toHaveLength(0);
    second.message({ setupComplete: {} });

    const resumed = second.after(1);
    expect(videoFrames(resumed)).toEqual([
      {
        realtimeInput: {
          video: { data: 'AQ==', mimeType: 'image/jpeg' },
          mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
        },
      },
    ]);
    expect(texts(resumed)).toEqual([
      '[Video] Dana started sharing their screen.',
    ]);
  });

  it('reseeds video notes into a fresh session when the handle is rejected', async () => {
    const { sockets, processor } = await start({ video: true });
    processorUnderTest = processor;
    const video = processor.videoInput;
    if (!video) throw new Error('Expected a video lane');
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('expired-handle'));
    await video.describe('[Video] Dana started sharing their screen.');
    await video.write(still);
    expect(texts(first.after(1))).toContain(
      '[Video] Dana started sharing their screen.',
    );
    first.drop();

    const second = await nextSocket(sockets, 1);
    second.open();
    second.drop(1008, 'Invalid session resumption handle');
    const third = await nextSocket(sockets, 2);
    third.open();
    third.message({ setupComplete: {} });
    const seeded = third.after(1);
    expect(texts(seeded)).toContain(
      '[Video] Dana started sharing their screen.',
    );
    expect(videoFrames(seeded)).toHaveLength(1);
  });

  it('holds notes while a response is owed and sends them after the turn', async () => {
    const { sockets, processor } = await start({ video: true });
    processorUnderTest = processor;
    const video = processor.videoInput;
    if (!video) throw new Error('Expected a video lane');
    const first = sockets[0] as FakeGeminiSocket;
    await processor.sendUpdate(update('Please answer this', true));
    const before = first.sent.length;
    await video.describe('[Video] Dana stopped sharing their screen.');
    expect(first.sent).toHaveLength(before);
    first.message({
      serverContent: {
        outputTranscription: { text: 'Done.' },
        turnComplete: true,
      },
    });
    expect(texts(first.after(before))).toEqual([
      '[Video] Dana stopped sharing their screen.',
    ]);
  });
  it('sends notes held for an owed response that a reconnect lost', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { sockets, processor } = await start({ video: true });
      processorUnderTest = processor;
      const video = processor.videoInput;
      if (!video) throw new Error('Expected a video lane');
      const first = sockets[0] as FakeGeminiSocket;
      await processor.sendUpdate(update('Please answer this', true));
      first.message(handleUpdate('handle-1'));
      await video.describe('[Video] Dana stopped sharing their screen.');

      first.drop(1011, 'Internal error');
      const second = await nextSocket(sockets, 1);
      second.open();
      second.message({ setupComplete: {} });
      expect(texts(second.after(1))).not.toContain(
        '[Video] Dana stopped sharing their screen.',
      );
      // The owed response never starts on the resumed connection.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(texts(second.after(1))).toContain(
        '[Video] Dana stopped sharing their screen.',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Gemini live session durability', () => {
  it('configures sliding-window compression and session resumption', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    expect(sockets[0]?.setup.contextWindowCompression).toEqual({
      triggerTokens: 75_000,
      slidingWindow: { targetTokens: 50_000 },
    });
    expect(sockets[0]?.setup.sessionResumption).toEqual({});
    expect(contextWindowCompression(undefined)).toEqual({
      triggerTokens: 98_304,
      slidingWindow: { targetTokens: 65_536 },
    });
  });

  it('resumes on goAway with the latest handle and keeps tools, history, and audio', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message(handleUpdate('handle-2'));
    first.message({ goAway: { timeLeft: '30s' } });

    const second = await nextSocket(sockets, 1);
    expect(first.close).toHaveBeenCalled();
    await input.push(frame());
    second.open();
    expect(second.setup.sessionResumption).toEqual({ handle: 'handle-2' });
    expect(second.setup.tools?.[0]?.functionDeclarations[0]?.name).toBe('act');
    expect(second.setup.contextWindowCompression).toBeDefined();
    // Let the mixer emit the frame while the setup is still pending.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(second.sent).toHaveLength(1);
    second.message({ setupComplete: {} });

    // Resumed state already holds canonical history: nothing is reseeded,
    // and audio captured during the switch is flushed.
    expect(texts(second.after(1))).toEqual([]);
    expect(second.sent.at(-1)?.realtimeInput?.audio?.mimeType).toBe(
      'audio/pcm;rate=24000',
    );
    const flushed = second.sent.filter((message) => message.realtimeInput);
    await input.push(frame());
    await vi.waitFor(() =>
      expect(
        second.sent.filter((message) => message.realtimeInput).length,
      ).toBeGreaterThan(flushed.length),
    );
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'go-away', outcome: 'resumed' }),
      'Gemini live session resumed',
    );
    await expect(
      Promise.race([
        processor.closed,
        new Promise((resolve) => setTimeout(() => resolve('open'), 50)),
      ]),
    ).resolves.toBe('open');
  });

  it('opens the resumed connection only after the previous socket has closed', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.holdClose = true;
    first.message(handleUpdate('handle-1'));
    first.message({ goAway: { timeLeft: '30s' } });
    await vi.waitFor(() => expect(first.close).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets).toHaveLength(1);

    first.finishClose();
    const second = await nextSocket(sockets, 1);
    second.open();
    expect(second.setup.sessionResumption).toEqual({ handle: 'handle-1' });
    expect(first.terminate).not.toHaveBeenCalled();
  });

  it('lets Google release the session before the first resume attempt', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.drop();
    const closedAt = Date.now();

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sockets).toHaveLength(1);
    const second = await nextSocket(sockets, 1);
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(390);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1, settleMs: 400, resume: true }),
      'Gemini live reconnect attempt scheduled',
    );

    // Later attempts already back off, so they skip the settle delay.
    second.open();
    second.drop(1011, 'Internal error');
    const retriedAt = Date.now();
    await nextSocket(sockets, 2);
    expect(Date.now() - retriedAt).toBeLessThan(300);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 2, settleMs: 0 }),
      'Gemini live reconnect attempt scheduled',
    );
  });

  it('skips the settle delay when the handle is dropped before the close', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.holdClose = true;
    first.message(handleUpdate('handle-1'));
    first.message({ goAway: { timeLeft: '30s' } });
    await vi.waitFor(() => expect(first.close).toHaveBeenCalled());
    // Enough queued input during the outage invalidates the handle.
    const pending = Array.from({ length: 257 }, (_, index) =>
      processor.sendUpdate(update(`queued ${index}`)),
    );
    first.finishClose();
    const closedAt = Date.now();
    const second = await nextSocket(sockets, 1);
    expect(Date.now() - closedAt).toBeLessThan(300);
    second.open();
    expect(second.setup.sessionResumption).toEqual({});
    second.message({ setupComplete: {} });
    await Promise.all(pending);
  });

  it('terminates a previous socket that does not close in time', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.holdClose = true;
    first.message(handleUpdate('handle-1'));
    first.message({ goAway: { timeLeft: '30s' } });
    // The forced close is reported later, as `ws` does on the next tick.
    first.terminate.mockImplementation(() => {
      first.readyState = 2;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sockets).toHaveLength(1);
    await vi.waitFor(() => expect(first.terminate).toHaveBeenCalled(), {
      timeout: 2_000,
    });
    // A forced close is also awaited before the replacement opens.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets).toHaveLength(1);
    first.finishClose(1006);
    // Opened by the close event plus the settle delay, well before the
    // second timeout would fire.
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 700 });
    const second = sockets[1] as FakeGeminiSocket;
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 1_000 }),
      'Gemini live previous connection did not close in time, terminating it',
    );
    second.open();
    expect(second.setup.sessionResumption).toEqual({ handle: 'handle-1' });
  });

  it('retries the same handle when the previous client still holds the session', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({ goAway: { timeLeft: '30s' } });

    for (const index of [1, 2]) {
      const conflicted = await nextSocket(sockets, index);
      conflicted.open();
      expect(conflicted.setup.sessionResumption).toEqual({
        handle: 'handle-1',
      });
      conflicted.drop(
        1008,
        'session is already connected to an existing client',
      );
    }

    const resumed = await nextSocket(sockets, 3);
    resumed.open();
    expect(resumed.setup.sessionResumption).toEqual({ handle: 'handle-1' });
    resumed.message({ setupComplete: {} });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'resumed' }),
      'Gemini live session resumed',
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ closeCode: 1008 }),
      'Gemini live resume conflicted with the previous connection, retrying',
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      'Gemini live resumption handle rejected, falling back to a fresh session',
    );
  });

  it('waits for an in-flight model turn and a fresh handle before acting on goAway', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({
      serverContent: { outputTranscription: { text: 'Speaking' } },
    });
    first.message({ goAway: { timeLeft: '30s' } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sockets).toHaveLength(1);

    first.message({ serverContent: { turnComplete: true } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sockets).toHaveLength(1);

    first.message(handleUpdate('handle-after-turn'));
    const second = await nextSocket(sockets, 1);
    second.open();
    expect(second.setup.sessionResumption).toEqual({
      handle: 'handle-after-turn',
    });
  });

  it('reconnects by the goAway deadline even when no resumable point arrives', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({
      serverContent: { outputTranscription: { text: 'Long answer' } },
    });
    first.message({ goAway: { timeLeft: '0.02s' } });
    const second = await nextSocket(sockets, 1);
    second.open();
    expect(second.setup.sessionResumption).toEqual({ handle: 'handle-1' });
  });

  it('keeps a non-blocking receipt silent when its call predates a reconnect', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const events = processor.events[Symbol.asyncIterator]();
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'get_weather', args: {} }],
      },
    });
    await events.next();
    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    await processor.sendToolResult({
      executionId: 'call-1',
      status: 'success',
      output: { temperature: 18 },
    });
    const receipt = second.sent.at(-1);
    expect(texts([receipt ?? {}])).toEqual([
      expect.stringContaining('# tool-result'),
    ]);
    expect(receipt?.clientContent?.turnComplete).toBe(false);
  });

  it('keeps the receipt silent when a cancellation arrives after a reconnect', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const events = processor.events[Symbol.asyncIterator]();
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'get_weather', args: {} }],
      },
    });
    await events.next();
    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    second.message({ toolCallCancellation: { ids: ['call-1'] } });
    await processor.sendToolResult({
      executionId: 'call-1',
      status: 'success',
      output: { temperature: 18 },
    });
    const receipt = second.sent.at(-1);
    expect(texts([receipt ?? {}])).toEqual([
      expect.stringContaining('# tool-result'),
    ]);
    expect(receipt?.clientContent?.turnComplete).toBe(false);
  });

  it('drops held facts that went stale while reconnecting', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({ serverContent: { outputTranscription: { text: 'So' } } });
    let current = true;
    await processor.sendDelivery!(
      {
        eventId: 'stale',
        callId: 'call',
        requestId: 'r1',
        revision: 1,
        sequence: 1,
        kind: 'result',
        text: 'Stale fact',
        delivery: 'when-idle',
      },
      () => current,
    );
    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    current = false;
    second.open();
    second.message({ setupComplete: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(texts(second.after(1)).join('\n')).not.toContain('Stale fact');
  });

  it('replays facts held for a model turn that a drop cut off', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({ serverContent: { outputTranscription: { text: 'So' } } });
    await processor.sendDelivery!({
      eventId: 'held',
      callId: 'call',
      requestId: 'r1',
      revision: 1,
      sequence: 1,
      kind: 'result',
      text: 'Held fact',
      delivery: 'when-idle',
    });
    expect(texts(first.sent).join('\n')).not.toContain('Held fact');
    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    await vi.waitFor(() =>
      expect(texts(second.after(1)).join('\n')).toContain('Held fact'),
    );
  });

  it('folds held facts into the replay so they cannot interrupt the resumed turn', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    const fact = {
      callId: 'call',
      requestId: 'r1',
      revision: 1,
      kind: 'result',
    } as const;
    await processor.sendDelivery!({
      ...fact,
      eventId: 'asked',
      sequence: 1,
      text: 'Answer this',
      delivery: 'when-idle',
    });
    first.message({ serverContent: { outputTranscription: { text: 'So' } } });
    await processor.sendDelivery!({
      ...fact,
      eventId: 'held',
      sequence: 2,
      text: 'Held silent fact',
      delivery: 'silent',
    });
    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const content = second.after(1).filter((message) => message.clientContent);
    expect(content).toHaveLength(1);
    expect(texts(content).join('\n')).toContain('Answer this');
    expect(texts(content).join('\n')).toContain('Held silent fact');
    expect(content[0]?.clientContent?.turnComplete).toBe(true);
  });

  it('survives a mid-call drop and replays input the resumed state may lack', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const events = processor.events[Symbol.asyncIterator]();
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    await input.push(frame());
    await vi.waitFor(() =>
      expect(first.sent.some((message) => message.realtimeInput)).toBe(true),
    );
    const sentAfterHandle = first.sent.filter(
      (message) => message.realtimeInput,
    ).length;
    await processor.sendUpdate(update('Sent after the handle'));
    first.message({
      toolCall: {
        functionCalls: [{ id: 'call-1', name: 'get_weather', args: {} }],
      },
    });
    await events.next();

    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    const pendingUpdate = processor.sendUpdate(update('Sent during the gap'));
    const pendingResult = processor.sendToolResult({
      executionId: 'call-1',
      status: 'success',
      output: { temperature: 18 },
    });
    second.open();
    expect(second.setup.sessionResumption).toEqual({ handle: 'handle-1' });
    second.message({ setupComplete: {} });
    await Promise.all([pendingUpdate, pendingResult]);

    const replayed = second.after(1);
    // Audio the lost connection received after the handle is resent.
    expect(
      replayed.filter((message) => message.realtimeInput).length,
    ).toBeGreaterThanOrEqual(sentAfterHandle);
    expect(texts(replayed)).toEqual([
      expect.stringContaining('Sent after the handle'),
      expect.stringContaining('Sent during the gap'),
      expect.stringContaining('# tool-result\ncallId: |\n¦ call-1'),
    ]);
    // The call belongs to the lost connection, so no raw toolResponse.
    expect(replayed.some((message) => message.toolResponse)).toBe(false);
    // One replay message, after all gap audio. The non-blocking receipt
    // stays silent, so it does not complete a turn.
    const contentIndexes = replayed.flatMap((message, index) =>
      message.clientContent ? [index] : [],
    );
    expect(contentIndexes).toHaveLength(1);
    const contentIndex = contentIndexes[0] ?? -1;
    expect(replayed[contentIndex]?.clientContent?.turnComplete).toBe(false);
    expect(
      replayed.slice(contentIndex).some((message) => message.realtimeInput),
    ).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'connection-lost', closeCode: 1011 }),
      'Gemini live connection lost, reconnecting',
    );
  });

  it('drops the transcript of audio a resume replays', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const events = processor.events[Symbol.asyncIterator]();
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    await input.push(frame());
    await vi.waitFor(() =>
      expect(first.sent.some((message) => message.realtimeInput)).toBe(true),
    );
    const caller = (socket: FakeGeminiSocket, text: string) =>
      socket.message({ serverContent: { inputTranscription: { text } } });
    for (const text of [' Ja', ',', ' gena', 'u', '.', ' Book the', ' hotel'])
      caller(first, text);
    const heard: string[] = [];
    for (let index = 0; index < 7; index++) {
      const event = (await events.next()).value;
      if (event?.type === 'user-transcript') heard.push(event.text);
    }

    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    // Google transcribes the replayed tail again, segmented differently.
    for (const text of [' genau.', ' Book', ' the hotel', ',', ' please.'])
      caller(second, text);
    const next = (await events.next()).value;
    if (next?.type === 'user-transcript') heard.push(next.text);

    expect(heard.join('')).toBe(' Ja, genau. Book the hotel please.');
  });

  it.each([
    ['a short word', [' Yes,', ' book the hotel', ' too.']],
    ['the inside of a word', [' otel', ' book the hotel', ' too.']],
  ])(
    'keeps new speech after a resume that starts with %s heard before',
    async (_, after) => {
      const { sockets, processor, input } = await start();
      processorUnderTest = processor;
      const events = processor.events[Symbol.asyncIterator]();
      const first = sockets[0] as FakeGeminiSocket;
      first.message(handleUpdate('handle-1'));
      await input.push(frame());
      await vi.waitFor(() =>
        expect(first.sent.some((message) => message.realtimeInput)).toBe(true),
      );
      const caller = (socket: FakeGeminiSocket, text: string) =>
        socket.message({ serverContent: { inputTranscription: { text } } });
      caller(first, ' Yes, book the hotel');
      await events.next();

      first.drop(1011, 'Internal error');
      const second = await nextSocket(sockets, 1);
      second.open();
      second.message({ setupComplete: {} });
      for (const text of after) caller(second, text);
      const heard: string[] = [];
      while (heard.length < after.length) {
        const event = (await events.next()).value;
        if (event?.type === 'user-transcript') heard.push(event.text);
      }

      expect(heard).toEqual(after);
    },
  );

  it('keeps repeated speech once the model answered after a resume', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const events = processor.events[Symbol.asyncIterator]();
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    await input.push(frame());
    await vi.waitFor(() =>
      expect(first.sent.some((message) => message.realtimeInput)).toBe(true),
    );
    first.message({
      serverContent: { inputTranscription: { text: ' Book the hotel' } },
    });
    await events.next();

    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    second.message({ serverContent: { turnComplete: true } });
    second.message({
      serverContent: { inputTranscription: { text: ' the hotel' } },
    });
    let next = (await events.next()).value;
    while (next && next.type !== 'user-transcript')
      next = (await events.next()).value;

    expect(next).toMatchObject({ type: 'user-transcript', text: ' the hotel' });
  });

  it('keeps new speech matching only what was heard before the replayed audio', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const events = processor.events[Symbol.asyncIterator]();
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.message({
      serverContent: { inputTranscription: { text: ' Turn on the lights' } },
    });
    await events.next();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Audio captured after the transcript, so the replay cannot repeat it.
    for (let index = 0; index < 251; index++) await input.push(frame());
    await vi.waitFor(() =>
      expect(first.sent.some((message) => message.realtimeInput)).toBe(true),
    );

    first.drop(1011, 'Internal error');
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    second.message({
      serverContent: { inputTranscription: { text: ' lights' } },
    });
    let next = (await events.next()).value;
    while (next && next.type !== 'user-transcript')
      next = (await events.next()).value;

    expect(next).toMatchObject({ type: 'user-transcript', text: ' lights' });
  });

  it('replays untranscribed speech from just before the latest handle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { sockets, processor, input } = await start();
      processorUnderTest = processor;
      const first = sockets[0] as FakeGeminiSocket;
      const audio = (socket: FakeGeminiSocket) =>
        socket.sent.filter((message) => message.realtimeInput?.audio).length;
      const speech = { ...frame(), data: new Uint8Array(960 * 2).fill(16) };
      const speak = async (frames: number) => {
        const before = audio(first);
        for (let index = 0; index < frames; index++) {
          await input.push(speech);
          await vi.advanceTimersByTimeAsync(20);
        }
        await vi.waitFor(() => expect(audio(first)).toBe(before + frames));
      };
      first.message(handleUpdate('handle-1'));
      await speak(30);
      // Heard and transcribed, so the next handle covers it.
      first.message({
        serverContent: { inputTranscription: { text: ' Hello.' } },
      });
      await speak(200);
      // Google issues a handle before it notices the next utterance began.
      first.message(handleUpdate('handle-2'));
      await speak(20);

      first.drop(1011, 'Internal error');
      const second = await nextSocket(sockets, 1);
      second.open();
      expect(second.setup.sessionResumption).toEqual({ handle: 'handle-2' });
      second.message({ setupComplete: {} });
      expect(audio(second)).toBe(150 + 20);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an unprocessed replay whole across a handle and a second drop', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { sockets, processor, input } = await start();
      processorUnderTest = processor;
      const first = sockets[0] as FakeGeminiSocket;
      const audio = (socket: FakeGeminiSocket) =>
        socket.sent.filter((message) => message.realtimeInput?.audio).length;
      const speech = { ...frame(), data: new Uint8Array(960 * 2).fill(16) };
      first.message(handleUpdate('handle-1'));
      for (let index = 0; index < 400; index++) {
        await input.push(speech);
        await vi.advanceTimersByTimeAsync(20);
      }
      await vi.waitFor(() => expect(audio(first)).toBe(400));

      first.drop(1011, 'Internal error');
      const second = await nextSocket(sockets, 1);
      second.open();
      second.message({ setupComplete: {} });
      expect(audio(second)).toBe(400);
      // A handle before Google transcribed the replay predates it.
      second.message(handleUpdate('handle-2'));

      second.drop(1011, 'Internal error');
      const third = await nextSocket(sockets, 2);
      third.open();
      expect(third.setup.sessionResumption).toEqual({ handle: 'handle-2' });
      third.message({ setupComplete: {} });
      expect(audio(third)).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps only the bounded tail of a replay without speech at the next handle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { sockets, processor, input } = await start();
      processorUnderTest = processor;
      const first = sockets[0] as FakeGeminiSocket;
      const audio = (socket: FakeGeminiSocket) =>
        socket.sent.filter((message) => message.realtimeInput?.audio).length;
      first.message(handleUpdate('handle-1'));
      for (let index = 0; index < 400; index++) {
        await input.push(frame());
        await vi.advanceTimersByTimeAsync(20);
      }
      await vi.waitFor(() => expect(audio(first)).toBe(400));

      first.drop(1011, 'Internal error');
      const second = await nextSocket(sockets, 1);
      second.open();
      second.message({ setupComplete: {} });
      expect(audio(second)).toBe(400);
      second.message(handleUpdate('handle-2'));

      second.drop(1011, 'Internal error');
      const third = await nextSocket(sockets, 2);
      third.open();
      third.message({ setupComplete: {} });
      expect(audio(third)).toBe(150);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps untranscribed input across a handle that follows a replayed repeat', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { sockets, processor, input } = await start();
      processorUnderTest = processor;
      const events = processor.events[Symbol.asyncIterator]();
      const first = sockets[0] as FakeGeminiSocket;
      const audio = (socket: FakeGeminiSocket) =>
        socket.sent.filter((message) => message.realtimeInput?.audio).length;
      const speech = { ...frame(), data: new Uint8Array(960 * 2).fill(16) };
      const speak = async (frames: number) => {
        const before = audio(first);
        for (let index = 0; index < frames; index++) {
          await input.push(speech);
          await vi.advanceTimersByTimeAsync(20);
        }
        await vi.waitFor(() => expect(audio(first)).toBe(before + frames));
      };
      const caller = (socket: FakeGeminiSocket, text: string) =>
        socket.message({ serverContent: { inputTranscription: { text } } });
      first.message(handleUpdate('handle-1'));
      await speak(50);
      caller(first, ' Book the hotel in Lisbon.');
      expect((await events.next()).value).toMatchObject({
        type: 'user-transcript',
      });
      await speak(100);

      first.drop(1011, 'Internal error');
      const second = await nextSocket(sockets, 1);
      second.open();
      second.message({ setupComplete: {} });
      // The repeat is dropped and says nothing about the 100 chunks after it.
      caller(second, ' Book the hotel in Lisbon.');
      second.message(handleUpdate('handle-2'));

      second.drop(1011, 'Internal error');
      const third = await nextSocket(sockets, 2);
      third.open();
      third.message({ setupComplete: {} });
      expect(audio(third)).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replays a long utterance whole and drops its repeat for as long as the replay lasts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { sockets, processor, input } = await start();
      processorUnderTest = processor;
      const events = processor.events[Symbol.asyncIterator]();
      const first = sockets[0] as FakeGeminiSocket;
      first.message(handleUpdate('handle-1'));
      const audio = (socket: FakeGeminiSocket) =>
        socket.sent.filter((message) => message.realtimeInput?.audio).length;
      // 20 s of speech with no handle, as while Google hears the caller.
      const speech = { ...frame(), data: new Uint8Array(960 * 2).fill(16) };
      for (let index = 0; index < 1_000; index++) {
        await input.push(speech);
        await vi.advanceTimersByTimeAsync(20);
      }
      await vi.advanceTimersByTimeAsync(200);
      const spoken = audio(first);
      expect(spoken).toBeGreaterThanOrEqual(990);
      const caller = (socket: FakeGeminiSocket, text: string) =>
        socket.message({ serverContent: { inputTranscription: { text } } });
      const opening =
        " I'm flying out on the twelfth and I land in the evening around eight,";
      const rest =
        ' then I come back on the nineteenth, mostly for a conference about renewable energy, but I also want one free day for sightseeing, a dinner with colleagues near the river, and a quiet morning in the old town before the flight home.';
      caller(first, opening + rest);
      expect((await events.next()).value).toMatchObject({
        type: 'user-transcript',
      });

      first.drop(1011, 'Internal error');
      const second = await nextSocket(sockets, 1);
      second.open();
      second.message({ setupComplete: {} });
      expect(audio(second)).toBe(spoken);

      // Google transcribes the whole replay again once it has played out.
      vi.setSystemTime(Date.now() + 25_000);
      caller(second, opening);
      caller(second, rest);
      caller(second, ' And a car.');
      expect((await events.next()).value).toMatchObject({
        type: 'user-transcript',
        text: ' And a car.',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to a fresh session seeded with history and the call so far when the handle is rejected', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message({
      serverContent: { inputTranscription: { text: 'What is ' } },
    });
    first.message({
      serverContent: { inputTranscription: { text: 'the weather?' } },
    });
    first.message({
      serverContent: {
        outputTranscription: { text: 'Sunny in Berlin.' },
        turnComplete: true,
      },
    });
    first.message(handleUpdate('expired-handle'));
    first.drop();

    const second = await nextSocket(sockets, 1);
    second.open();
    expect(second.setup.sessionResumption).toEqual({
      handle: 'expired-handle',
    });
    second.drop(1008, 'Invalid session resumption handle');

    const third = await nextSocket(sockets, 2);
    third.open();
    expect(third.setup.sessionResumption).toEqual({});
    third.message({ setupComplete: {} });
    const seed = third.after(1).filter((message) => message.clientContent);
    // Nothing is owed, so the whole history goes out without completing a turn.
    expect(seed.map((message) => message.clientContent?.turnComplete)).toEqual([
      false,
    ]);
    expect(seed.flatMap((message) => message.clientContent?.turns)).toEqual([
      { role: 'user', parts: [{ text: 'Earlier canonical message' }] },
      { role: 'user', parts: [{ text: 'What is the weather?' }] },
      { role: 'model', parts: [{ text: 'Sunny in Berlin.' }] },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ closeCode: 1008 }),
      'Gemini live resumption handle rejected, falling back to a fresh session',
    );
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'fresh' }),
      'Gemini live session restarted without resumption',
    );
  });

  it('reseeds a fresh gemini-live-1 session with user-role history only', async () => {
    const { sockets, processor } = await start({ modelId: 'gemini-live-1' });
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message({
      serverContent: { inputTranscription: { text: 'What is the weather?' } },
    });
    first.message({
      serverContent: {
        outputTranscription: { text: 'Sunny in Berlin.' },
        turnComplete: true,
      },
    });
    first.drop();

    const second = await nextSocket(sockets, 1);
    second.open();
    expect(second.setup.model).toBe('models/gemini-live-1');
    second.message({ setupComplete: {} });
    const seed = second.after(1).filter((message) => message.clientContent);
    expect(seed.flatMap((message) => message.clientContent?.turns)).toEqual([
      { role: 'user', parts: [{ text: 'Earlier canonical message' }] },
      { role: 'user', parts: [{ text: 'What is the weather?' }] },
      { role: 'user', parts: [{ text: '[Assistant]:\nSunny in Berlin.' }] },
    ]);
  });

  it('completes a pending request after gap audio when starting fresh', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message({
      serverContent: {
        outputTranscription: { text: 'Earlier answer.' },
        turnComplete: true,
      },
    });
    await processor.sendUpdate(update('Please answer this', true));
    first.drop();
    const second = await nextSocket(sockets, 1);
    await input.push(frame());
    await new Promise((resolve) => setTimeout(resolve, 80));
    second.open();
    second.message({ setupComplete: {} });

    const seeded = second.after(1);
    const contentIndexes = seeded.flatMap((message, index) =>
      message.clientContent ? [index] : [],
    );
    expect(
      contentIndexes.map((index) => seeded[index]?.clientContent?.turnComplete),
    ).toEqual([false, true]);
    const [historyIndex = -1, pendingIndex = -1] = contentIndexes;
    expect(seeded[historyIndex]?.clientContent?.turns.at(-1)).toEqual({
      role: 'model',
      parts: [{ text: 'Earlier answer.' }],
    });
    expect(texts([seeded[pendingIndex] as WireMessage])).toEqual([
      expect.stringContaining('Please answer this'),
    ]);
    const audioIndexes = seeded.flatMap((message, index) =>
      message.realtimeInput ? [index] : [],
    );
    expect(audioIndexes.length).toBeGreaterThan(0);
    expect(
      audioIndexes.every(
        (index) => index > historyIndex && index < pendingIndex,
      ),
    ).toBe(true);
  });

  it('bounds a single oversized entry in the fresh-session seed', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    await processor.sendUpdate(update(`start${'x'.repeat(200_000)}end`));
    sockets[0]?.drop();
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({ setupComplete: {} });
    const seeded = texts(second.after(1));
    expect(seeded.at(-1)?.length).toBe(120_000);
    expect(seeded.at(-1)).toContain('end');
    expect(seeded.at(-1)).not.toContain('start');
  });

  it('treats a provider error answering a resumed setup as a rejected handle', async () => {
    const { sockets, processor } = await start();
    processorUnderTest = processor;
    sockets[0]?.message(handleUpdate('handle-1'));
    sockets[0]?.drop();
    const second = await nextSocket(sockets, 1);
    second.open();
    second.message({
      error: { code: 400, message: 'Session handle not found' },
    });
    const third = await nextSocket(sockets, 2);
    third.open();
    expect(third.setup.sessionResumption).toEqual({});
  });

  it('reports the provider close reason, not a write racing the close', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    await input.push(frame());
    await vi.waitFor(() =>
      expect(first.sent.some((message) => message.realtimeInput)).toBe(true),
    );
    // The provider's close frame arrived; its close event has not yet.
    first.readyState = 2;
    await input.push(frame());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sockets).toHaveLength(1);

    first.drop(1007, "Invalid value at 'realtime_input.media_resolution'");
    await nextSocket(sockets, 1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'connection-lost',
        closeCode: 1007,
        closeReason: "Invalid value at 'realtime_input.media_resolution'",
      }),
      'Gemini live connection lost, reconnecting',
    );
    expect(String(warn.mock.calls.at(-1)?.[0]?.error)).toContain('code 1007');
    expect(
      warn.mock.calls.some((call) =>
        String(call[0]?.error).includes('is not open'),
      ),
    ).toBe(false);
  });

  it('declares a closing socket lost when its close event never arrives', async () => {
    const { sockets, processor, input } = await start();
    processorUnderTest = processor;
    const first = sockets[0] as FakeGeminiSocket;
    first.message(handleUpdate('handle-1'));
    first.readyState = 2;
    await input.push(frame());
    await vi.waitFor(() => expect(sockets).toHaveLength(2), {
      timeout: 5_000,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'Gemini live connection closed without a close event',
        }),
      }),
      'Gemini live connection lost, reconnecting',
    );
  }, 10_000);

  it('ends the call after the retry cap', async () => {
    const { sockets, processor } = await start();
    sockets[0]?.message(handleUpdate('handle-1'));
    sockets[0]?.drop();
    for (let index = 1; index <= 3; index += 1) {
      const socket = await nextSocket(sockets, index);
      socket.drop(1011, 'Unavailable');
    }
    const closure = await processor.closed;
    expect(closure.type).toBe('failed');
    expect(closure.type === 'failed' && String(closure.error)).toContain(
      'reconnect failed after 3 attempts',
    );
    expect(sockets).toHaveLength(4);
    // A later stale event must not reopen anything.
    sockets[0]?.message(handleUpdate('late'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sockets).toHaveLength(4);
  });

  it('can force goAway and drops through debug options', async () => {
    const { sockets, processor } = await start({
      debug: { goAwayAfterMs: 5 },
    });
    processorUnderTest = processor;
    sockets[0]?.message(handleUpdate('handle-1'));
    const second = await nextSocket(sockets, 1);
    second.open();
    expect(second.setup.sessionResumption).toEqual({ handle: 'handle-1' });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'debug' }),
      'Gemini live goAway received, reconnecting at the next resumable point',
    );

    const dropping = await start({ debug: { dropAfterMs: 5 } });
    const reopened = await nextSocket(dropping.sockets, 1);
    reopened.open();
    reopened.message({ setupComplete: {} });
    await dropping.processor.close();
  });
});

describe('Gemini live durability wire events and debug flags', () => {
  it('parses goAway durations and resumption updates', () => {
    expect(
      parseGeminiLiveServerEvents(
        JSON.stringify({ goAway: { timeLeft: '12.5s' } }),
      ),
    ).toEqual([{ type: 'go-away', timeLeftMs: 12_500 }]);
    expect(
      parseGeminiLiveServerEvents(
        JSON.stringify({ goAway: { timeLeft: { seconds: '3', nanos: 5e8 } } }),
      ),
    ).toEqual([{ type: 'go-away', timeLeftMs: 3_500 }]);
    for (const timeLeft of [`${'9'.repeat(400)}s`, { seconds: null }])
      expect(
        parseGeminiLiveServerEvents(JSON.stringify({ goAway: { timeLeft } })),
      ).toEqual([{ type: 'go-away' }]);
    expect(parseGeminiLiveServerEvents(JSON.stringify({ goAway: {} }))).toEqual(
      [{ type: 'go-away' }],
    );
    expect(
      parseGeminiLiveServerEvents(
        JSON.stringify({ sessionResumptionUpdate: { resumable: false } }),
      ),
    ).toEqual([{ type: 'session-resumption-update', resumable: false }]);
    expect(
      parseGeminiLiveServerEvents(
        JSON.stringify({
          sessionResumptionUpdate: { resumable: true, newHandle: 'h' },
        }),
      ),
    ).toEqual([
      { type: 'session-resumption-update', resumable: true, newHandle: 'h' },
    ]);
  });

  it('reads debug flags from the environment', () => {
    expect(
      geminiLiveDebugOptionsFromEnv({
        KLEX_DEBUG_GEMINI_LIVE_GOAWAY_AFTER_MS: '60000',
        KLEX_DEBUG_GEMINI_LIVE_DROP_AFTER_MS: 'soon',
      }),
    ).toEqual({ goAwayAfterMs: 60_000 });
    expect(
      geminiLiveDebugOptionsFromEnv({
        KLEX_DEBUG_GEMINI_LIVE_GOAWAY_AFTER_MS: '9'.repeat(30),
      }),
    ).toEqual({});
    expect(geminiLiveDebugOptionsFromEnv({})).toEqual({});
  });
});
