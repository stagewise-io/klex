import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from 'ws';

import type { RootLogger } from '@stagewise/logger';

import type { ResolvedGeminiLiveConfig } from '@/config';
import type { AudioFrame, AudioSource } from '@/media-transport';
import { BoundedAsyncQueue } from '@/media-transport/async-queue';
import type { SessionInboxEvent } from '@/session/inbox';
import type { PreparedInferenceContext } from '@/session/interaction';

import type { RealtimeModelEvent } from '../model-session';
import type { GeminiRealtimeWebSocket } from './gemini-live-session';
import { createGeminiLiveInteractionsProcessorFactory } from './interactions-session';

class FakeSocket extends EventEmitter implements GeminiRealtimeWebSocket {
  readyState = 0;
  sent: string[] = [];
  close = vi.fn(() => {
    this.readyState = 3;
  });
  terminate = vi.fn(() => {
    this.readyState = 3;
  });
  pause = vi.fn();
  resume = vi.fn();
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
  remoteClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }
  events(): Record<string, unknown>[] {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
  ofType(type: string): Record<string, unknown>[] {
    return this.events().filter((event) => event.event_type === type);
  }
}

const warn = vi.fn();
const logging = {
  child: () => ({ warn, debug: vi.fn(), info: vi.fn() }),
} as unknown as RootLogger;

const config: ResolvedGeminiLiveConfig = {
  modelId: 'gemini-live-duplex-1',
  apiKey: 'test-google-key',
  api: 'live-interactions',
  websocketUrl:
    'wss://generativelanguage.googleapis.com/v1beta/interactions/live',
  headers: { 'x-goog-api-key': 'test-google-key' },
};

function context(
  override: Partial<PreparedInferenceContext> = {},
): PreparedInferenceContext {
  return {
    model: {
      modelId: 'gemini-live-duplex-1',
      inputCapabilities: {},
    },
    instructions: 'You are Klex Gemini.',
    tools: [],
    messages: [],
    historyRevision: 1,
    updateWatermark: 0,
    ...override,
  } as PreparedInferenceContext;
}

function setup(
  options: {
    configOverride?: Partial<ResolvedGeminiLiveConfig>;
    contextOverride?: Partial<PreparedInferenceContext>;
    sockets?: number;
    video?: boolean;
  } = {},
) {
  const sockets = Array.from(
    { length: options.sockets ?? 1 },
    () => new FakeSocket(),
  );
  const connections: { url: string; options: ClientOptions }[] = [];
  let next = 0;
  const factory = createGeminiLiveInteractionsProcessorFactory({
    logging,
    config: { ...config, ...options.configOverride },
    startupTimeoutMs: 1_000,
    reconnectPolicy: { initialDelayMs: 1, maxDelayMs: 1 },
    video: options.video ?? false,
    connect: (url, socketOptions) => {
      connections.push({ url, options: socketOptions });
      const socket = sockets[next++];
      if (!socket) throw new Error('No socket left');
      return socket;
    },
  });
  const controller = new AbortController();
  const promise = factory.create({
    namespace: 'test',
    sessionId: 'session',
    signal: controller.signal,
    context: context(options.contextOverride),
  });
  return { sockets, socket: sockets[0]!, connections, promise, controller };
}

async function ready(options: Parameters<typeof setup>[0] = {}) {
  const harness = setup(options);
  harness.socket.open();
  harness.socket.message({
    event_type: 'interaction.created',
    interaction_id: 'int-1',
  });
  const session = await harness.promise;
  return { ...harness, session };
}

function pcm(samples: number, value = 1_000): Uint8Array {
  const data = new Uint8Array(samples * 2);
  const view = new DataView(data.buffer);
  for (let index = 0; index < samples; index += 1)
    view.setInt16(index * 2, value, true);
  return data;
}

/** Sends `ms` of 24 kHz model audio as 40 ms deltas, like Duplex 1. */
function streamAudio(socket: FakeSocket, ms: number, value: number): void {
  for (let sent = 0; sent < ms; sent += 40)
    socket.message({
      event_type: 'output.audio.append',
      data: Buffer.from(pcm(Math.min(40, ms - sent) * 24, value)).toString(
        'base64',
      ),
    });
}

function lastSample(frame: AudioFrame): number {
  return new DataView(frame.data.buffer, frame.data.byteOffset).getInt16(
    frame.data.byteLength - 2,
    true,
  );
}

/** Reads frames until `until` matches one, returning the frames read. */
async function readUntil(
  iterator: AsyncIterator<AudioFrame>,
  until: (frame: AudioFrame) => boolean,
  limit = 500,
): Promise<AudioFrame[]> {
  const frames: AudioFrame[] = [];
  for (let index = 0; index < limit; index += 1) {
    const next = await iterator.next();
    if (next.done) break;
    frames.push(next.value);
    if (until(next.value)) break;
  }
  return frames;
}

function source(queue: BoundedAsyncQueue<AudioFrame>): AudioSource {
  return {
    id: 'microphone',
    metadata: { participantId: 'caller', trackId: 'microphone' },
    readable: queue,
    closed: new Promise(() => undefined),
  };
}

async function nextEvent(
  events: AsyncIterable<RealtimeModelEvent>,
): Promise<RealtimeModelEvent> {
  const iterator = events[Symbol.asyncIterator]();
  const result = await iterator.next();
  if (result.done) throw new Error('Event stream ended');
  return result.value;
}

afterEach(() => {
  warn.mockClear();
});

describe('GeminiLiveInteractionsSession', () => {
  it('creates an unstored interaction with the key header, tools and silent seeding', async () => {
    const { socket, connections, promise, controller } = setup({
      configOverride: {
        modelId: 'google/gemini-live-duplex-1',
        voiceId: 'Fola',
      },
      contextOverride: {
        messages: [
          { role: 'user', content: 'What is the weather today?' },
          { role: 'assistant', content: 'It is 22 degrees and sunny.' },
        ],
      },
    });
    expect(connections[0]).toEqual({
      url: 'wss://generativelanguage.googleapis.com/v1beta/interactions/live',
      options: { headers: { 'x-goog-api-key': 'test-google-key' } },
    });
    socket.open();
    const [create] = socket.events();
    expect(create).toMatchObject({
      event_type: 'interaction.create',
      model: 'gemini-live-duplex-1',
      store: false,
      system_instruction: 'You are Klex Gemini.',
      generation_config: {
        thinking_level: 'medium',
        speech_config: [{ voice: 'Fola' }],
      },
      input_mode: 'silent',
    });
    expect(create!.input).toBe(
      'Conversation so far:\n\n[User]:\nWhat is the weather today?\n\n[Assistant]:\nIt is 22 degrees and sunny.',
    );
    const tools = create!.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ type: 'function', name: 'act' });
    expect(tools[0]).toHaveProperty('parameters.type', 'object');
    expect(tools[0]).not.toHaveProperty('behavior');

    socket.message({
      event_type: 'interaction.created',
      interaction_id: 'int-1',
    });
    await expect(promise).resolves.toBeDefined();
    controller.abort();
  });

  it('omits seeding without history and fails setup with the provider close', async () => {
    const { socket, promise } = setup();
    socket.open();
    expect(socket.events()[0]).not.toHaveProperty('input');
    socket.remoteClose(1007, 'This model only supports Interactions API.');
    await expect(promise).rejects.toThrow(
      'Gemini live connection closed unexpectedly (code 1007: This model only supports Interactions API.)',
    );
  });

  it('fails setup on a provider error event', async () => {
    const { socket, promise } = setup();
    socket.open();
    socket.message({
      event_type: 'error',
      error: { code: 'invalid_argument', message: 'store must be false' },
    });
    await expect(promise).rejects.toThrow(
      'Gemini live provider error: store must be false',
    );
  });

  it('streams microphone audio at 16 kHz and keeps the stream alive with silence', async () => {
    const { socket, session, controller } = await ready();
    await vi.waitFor(() =>
      expect(socket.ofType('input.audio.append').length).toBeGreaterThan(0),
    );
    const silence = socket.ofType('input.audio.append')[0]!;
    expect(Buffer.from(silence.data as string, 'base64')).toEqual(
      Buffer.alloc(3_200),
    );

    const queue = new BoundedAsyncQueue<AudioFrame>(4);
    await session.audioInputs.attach(source(queue));
    const sentBefore = socket.ofType('input.audio.append').length;
    await queue.push({
      encoding: 'pcm-s16le',
      sampleRateHz: 48_000,
      channels: 1,
      sequence: 0,
      timestampUs: 0,
      data: pcm(960),
    });
    await vi.waitFor(() =>
      expect(
        socket
          .ofType('input.audio.append')
          .slice(sentBefore)
          .some(
            (event) =>
              Buffer.from(event.data as string, 'base64').byteLength === 640,
          ),
      ).toBe(true),
    );
    controller.abort();
  });

  it('plays 24 kHz model audio as 48 kHz frames and drops it on interruption', async () => {
    const { socket, session, controller } = await ready();
    streamAudio(socket, 120, 1_000);
    const iterator = session.audioOutput[Symbol.asyncIterator]();
    const frame = (await iterator.next()).value as AudioFrame;
    expect(frame).toMatchObject({ sampleRateHz: 48_000, channels: 1 });
    expect(frame.data.byteLength).toBe(1_920);

    streamAudio(socket, 120, 2_000);
    socket.message({ event_type: 'output.interrupted' });
    streamAudio(socket, 200, 3_000);
    const played = await readUntil(
      iterator,
      (next) => Math.abs(lastSample(next) - 3_000) < 50,
    );
    expect(played.some((next) => Math.abs(lastSample(next) - 2_000) < 50)).toBe(
      false,
    );
    expect(lastSample(played.at(-1)!)).toBeCloseTo(3_000, -2);
    controller.abort();
  });

  it('caps queued output and drops the oldest audio while the sink stalls', async () => {
    const { socket, session, controller } = await ready();
    streamAudio(socket, 1_000, 1_000);
    streamAudio(socket, 2_000, 2_000);
    expect(socket.pause).toHaveBeenCalledTimes(1);
    const iterator = session.audioOutput[Symbol.asyncIterator]();
    const played = await readUntil(
      iterator,
      (next) => lastSample(next) === 0,
      400,
    );
    const speech = played.filter((next) => lastSample(next) !== 0);
    // The playout buffer (160 ms), the frame in flight and at most 1 s held
    // behind it; the 1.8 s in between was stale and dropped.
    expect(speech.length * 20).toBeLessThanOrEqual(1_200);
    const oldest = speech.filter(
      (next) => Math.abs(lastSample(next) - 1_000) < 50,
    );
    expect(oldest.length * 20).toBeLessThanOrEqual(200);
    expect(socket.resume).toHaveBeenCalled();
    controller.abort();
  });

  it('pauses the socket while the playout buffer is full and plays every frame', async () => {
    const { socket, session, controller } = await ready();
    const iterator = session.audioOutput[Symbol.asyncIterator]();
    const reading = readUntil(iterator, (next) => lastSample(next) === 0, 200);
    streamAudio(socket, 600, 1_000);
    expect(socket.pause).toHaveBeenCalledTimes(1);
    expect(socket.resume).not.toHaveBeenCalled();
    const played = await reading;
    const speech = played.filter((next) => lastSample(next) !== 0);
    expect(speech.length).toBeGreaterThanOrEqual(29);
    expect(socket.resume).toHaveBeenCalledTimes(1);
    controller.abort();
  });

  it('trims queued silence so speech after a burst plays without the backlog', async () => {
    const { socket, session, controller } = await ready();
    const iterator = session.audioOutput[Symbol.asyncIterator]();
    streamAudio(socket, 120, 1_000);
    await iterator.next();
    streamAudio(socket, 1_500, 0);
    const sentAt = Date.now();
    streamAudio(socket, 200, 3_000);
    await readUntil(iterator, (next) => lastSample(next) > 2_500);
    // Playing the backlog in full would take 1.5 s.
    expect(Date.now() - sentAt).toBeLessThan(900);
    controller.abort();
  });

  it('fails on malformed model audio', async () => {
    const { socket, session } = await ready();
    socket.message({ event_type: 'output.audio.append', data: 'AAA*AAAA' });
    const closure = await session.closed;
    expect(String((closure as { error: unknown }).error)).toContain(
      'invalid PCM16',
    );
  });

  it('caps a single oversized update to the held-context budget', async () => {
    const { socket, session, controller } = await ready();
    await session.sendUpdate({
      sequence: 1,
      eventId: 'big',
      requestResponse: false,
      modelText: 'x'.repeat(40_000),
      event: {} as SessionInboxEvent,
    });
    socket.message({
      event_type: 'function_call',
      call_id: 'c1',
      name: 'act',
      arguments: {},
    });
    await session.sendToolResult({
      executionId: 'c1',
      status: 'success',
      output: {},
    });
    const [result] = socket.ofType('function_result');
    const updates = (result!.result as { updates: string[] }).updates;
    expect(updates).toHaveLength(1);
    expect(updates[0]!.length).toBeLessThanOrEqual(16_000);
    controller.abort();
  });

  it('completes the interaction on its own connection when closed mid-outage', async () => {
    const { sockets, socket, session } = await ready({ sockets: 3 });
    socket.remoteClose(1006);
    await vi.waitFor(() => expect(sockets[1]!.listenerCount('open')).toBe(1));
    await session.close();
    const detached = sockets[2]!;
    expect(detached.listenerCount('open')).toBe(0);
    sockets[1]!.remoteClose(1006);
    expect(detached.listenerCount('open')).toBe(1);
    detached.open();
    expect(detached.events()).toEqual([
      {
        event_type: 'interaction.connect',
        id: 'int-1',
        model: 'gemini-live-duplex-1',
      },
    ]);
    detached.message({ event_type: 'interaction.connected' });
    expect(detached.ofType('interaction.complete')).toHaveLength(1);
    detached.message({ event_type: 'interaction.completed' });
    expect(detached.close).toHaveBeenCalled();
  });

  it('waits for a dropped socket to close and retries a refused completion', async () => {
    const { sockets, socket, session } = await ready({ sockets: 3 });
    socket.emit('error', new Error('reset'));
    await session.close();
    const detached = sockets[1]!;
    expect(detached.listenerCount('open')).toBe(0);
    socket.emit('close', 1006, Buffer.from(''));
    expect(detached.listenerCount('open')).toBe(1);
    detached.open();
    detached.message({ event_type: 'error', error: { code: 409 } });
    const retry = sockets[2]!;
    await vi.waitFor(() => expect(retry.listenerCount('open')).toBe(1), {
      timeout: 2_000,
    });
    retry.open();
    retry.message({ event_type: 'interaction.connected' });
    expect(retry.ofType('interaction.complete')).toHaveLength(1);
    retry.message({ event_type: 'interaction.completed' });
    expect(retry.close).toHaveBeenCalled();
  });

  it('applies output backpressure to the replacement socket after a reconnect', async () => {
    const { sockets, socket, controller } = await ready({ sockets: 2 });
    streamAudio(socket, 1_000, 1_000);
    expect(socket.pause).toHaveBeenCalledTimes(1);
    socket.remoteClose(1006);
    const replacement = sockets[1]!;
    await vi.waitFor(() => expect(replacement.listenerCount('open')).toBe(1));
    replacement.open();
    replacement.message({ event_type: 'interaction.connected' });
    streamAudio(replacement, 200, 2_000);
    expect(replacement.pause).toHaveBeenCalledTimes(1);
    controller.abort();
  });

  it('emits final transcripts per stream and ignores interim deltas', async () => {
    const { socket, session, controller } = await ready();
    socket.message({
      event_type: 'output.transcript.start',
      transcript_id: 'u1',
      source: 'user',
    });
    socket.message({
      event_type: 'output.transcript.start',
      transcript_id: 'm1',
      source: 'model',
    });
    socket.message({
      event_type: 'output.transcript.delta',
      transcript_id: 'u1',
      text: 'Hel',
      transcription_type: 'interim',
    });
    socket.message({
      event_type: 'output.transcript.delta',
      transcript_id: 'm1',
      text: 'Hi there',
      transcription_type: 'final',
    });
    socket.message({
      event_type: 'output.transcript.delta',
      transcript_id: 'u1',
      text: 'Hello',
      transcription_type: 'final',
    });
    socket.message({
      event_type: 'output.transcript.stop',
      transcript_id: 'u1',
    });
    socket.message({
      event_type: 'output.transcript.stop',
      transcript_id: 'm1',
    });
    const iterator = session.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({
      type: 'user-transcript',
      text: 'Hello',
    });
    expect((await iterator.next()).value).toMatchObject({
      type: 'assistant-transcript',
      text: 'Hi there',
    });
    controller.abort();
  });

  it('holds updates and deliveries for the next function_result', async () => {
    const { socket, session, controller } = await ready();
    await session.sendUpdate({
      sequence: 1,
      eventId: 'evt-1',
      requestResponse: false,
      event: {
        context: {
          sourceEnv: 'system',
          metadata: {},
          content: [{ type: 'text', text: 'User prefers metric units' }],
        },
      } as unknown as SessionInboxEvent,
    });
    const deliveryUpdate = {
      eventId: 'done',
      callId: 'call',
      requestId: 'r1',
      revision: 1,
      sequence: 2,
      kind: 'result' as const,
      text: 'Booked the table',
      delivery: 'when-idle' as const,
    };
    await session.sendDelivery!(deliveryUpdate);
    await session.sendDelivery!(deliveryUpdate);
    expect(socket.ofType('input')).toHaveLength(0);

    socket.message({
      event_type: 'function_call',
      call_id: 'c1',
      name: 'act',
      arguments: { intent: 'task', text: 'Status?' },
    });
    socket.message({
      event_type: 'function_call',
      call_id: 'c1',
      name: 'act',
      arguments: { intent: 'task', text: 'Status?' },
    });
    expect(await nextEvent(session.events)).toEqual({
      type: 'tool-call',
      eventId: 'c1',
      request: {
        executionId: 'c1',
        name: 'act',
        input: { intent: 'task', text: 'Status?' },
      },
    });
    await session.sendToolResult({
      executionId: 'c1',
      status: 'success',
      output: { requestId: 'r2', status: 'accepted' },
    });
    const [result] = socket.ofType('function_result');
    expect(result).toMatchObject({
      call_id: 'c1',
      name: 'act',
      is_error: false,
      result: { result: { requestId: 'r2', status: 'accepted' } },
    });
    const updates = (result!.result as { updates: string[] }).updates;
    expect(updates).toHaveLength(2);
    expect(updates[0]).toContain('User prefers metric units');
    expect(updates[1]).toContain('Booked the table');

    await session.sendToolResult({
      executionId: 'c2',
      status: 'error',
      error: 'Denied',
    } as never);
    expect(socket.ofType('function_result')[1]).toEqual({
      event_type: 'function_result',
      call_id: 'c2',
      name: 'act',
      is_error: true,
      result: { error: 'Denied' },
    });
    controller.abort();
  });

  it('reconnects to the same interaction and flushes results held during the outage', async () => {
    const { sockets, socket, session, controller } = await ready({
      sockets: 2,
    });
    socket.message({ event_type: 'interaction.requires_reconnection' });
    socket.remoteClose(1000);
    await session.sendToolResult({
      executionId: 'c1',
      status: 'success',
      output: { status: 'accepted' },
    });
    const replacement = sockets[1]!;
    await vi.waitFor(() => expect(replacement.listenerCount('open')).toBe(1));
    replacement.open();
    expect(replacement.events()[0]).toEqual({
      event_type: 'interaction.connect',
      id: 'int-1',
      model: 'gemini-live-duplex-1',
    });
    expect(replacement.ofType('function_result')).toHaveLength(0);
    replacement.message({ event_type: 'interaction.connected' });
    expect(replacement.ofType('function_result')).toHaveLength(1);
    controller.abort();
  });

  it('ends the call on a terminal gateway close', async () => {
    const { socket, session } = await ready({ sockets: 2 });
    socket.message({
      event_type: 'error',
      error: { code: 'forbidden', message: 'Built-in tools are not allowed' },
    });
    socket.remoteClose(4403);
    const closure = await session.closed;
    expect(closure.type).toBe('failed');
    expect(String((closure as { error: unknown }).error)).toContain(
      'Gemini live gateway closed the session (code 4403: Built-in tools are not allowed)',
    );
  });

  it('completes the interaction on local close', async () => {
    const { socket, session } = await ready();
    await session.close();
    expect(socket.ofType('interaction.complete')).toHaveLength(1);
    await expect(session.closed).resolves.toEqual({
      type: 'closed',
      reason: 'local-close',
    });
  });

  it('completes the interaction when the call is aborted', async () => {
    const { socket, session, controller } = await ready();
    controller.abort();
    expect(socket.ofType('interaction.complete')).toHaveLength(1);
    await expect(session.closed).resolves.toEqual({
      type: 'closed',
      reason: 'aborted',
    });
  });

  it('settles without completing again when the server completes the interaction', async () => {
    const { socket, session } = await ready();
    socket.message({
      event_type: 'interaction.status_update',
      status: 'completed',
    });
    await expect(session.closed).resolves.toEqual({
      type: 'closed',
      reason: 'remote-complete',
    });
    expect(socket.ofType('interaction.complete')).toHaveLength(0);
  });

  it('never sends what the gateway refuses for Duplex 1', async () => {
    const { socket, session, controller } = await ready({
      configOverride: { thinkingLevel: 'minimal' },
    });
    expect(socket.events()[0]).toMatchObject({
      store: false,
      generation_config: { thinking_level: 'medium' },
    });
    expect(
      (socket.events()[0]!.tools as { type: string }[]).every(
        (tool) => tool.type === 'function',
      ),
    ).toBe(true);
    await session.sendUpdate({
      sequence: 1,
      eventId: 'evt-1',
      requestResponse: true,
      modelText: 'Urgent context',
      event: {} as SessionInboxEvent,
    });
    await session.sendDelivery!({
      eventId: 'now',
      callId: 'call',
      requestId: 'r1',
      revision: 1,
      sequence: 2,
      kind: 'result',
      text: 'Done',
      delivery: 'interrupt',
    });
    expect(socket.ofType('input')).toHaveLength(0);
    expect(socket.ofType('interaction.update')).toHaveLength(0);
    controller.abort();
  });

  it('sends video frames as input.video.append', async () => {
    const { socket, session, controller } = await ready({ video: true });
    await session.videoInput!.write({
      mimeType: 'image/jpeg',
      width: 640,
      height: 360,
      timestampUs: 0,
      detail: 'low',
      data: new Uint8Array([0xff, 0xd8, 0xff]),
    });
    expect(socket.ofType('input.video.append')).toEqual([
      {
        event_type: 'input.video.append',
        mime_type: 'image/jpeg',
        data: Buffer.from([0xff, 0xd8, 0xff]).toString('base64'),
      },
    ]);
    controller.abort();
  });
});
