import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { ResolvedGeminiLiveConfig } from '@/config';
import type { AudioFrame, AudioSource } from '@/media-transport';
import { BoundedAsyncQueue } from '@/media-transport/async-queue';
import type { SessionInboxEvent } from '@/session/inbox';
import {
  appendExternalInteractionContext,
  type PreparedInferenceContext,
} from '@/session/interaction';
import {
  type RealtimeInterruption,
  setRealtimeInterruptionRecorder,
  setTelemetryActivityEnabled,
} from '@/telemetry-metrics';

import voiceSystemPrompt from '../system-prompt.md';
import type { RealtimeTurnGateOptions } from '../turn-gate';
import { toGeminiContentTurns } from './conversation-items';
import {
  createGeminiLiveProcessorFactory,
  type GeminiRealtimeWebSocket,
} from './gemini-live-session';

class FakeSocket extends EventEmitter implements GeminiRealtimeWebSocket {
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

const warn = vi.fn();
const debug = vi.fn();
const logging = {
  child: () => ({ warn, debug, info: vi.fn() }),
} as unknown as RootLogger;

const config = {
  modelId: 'gemini-3.8-live',
  apiKey: 'test-google-key',
  websocketUrl:
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=test-google-key',
};

function frame(sampleCount = 960): AudioFrame {
  const data = new Uint8Array(sampleCount * 2);
  const view = new DataView(data.buffer);
  for (let index = 0; index < sampleCount; index += 1)
    view.setInt16(index * 2, index % 100, true);
  return {
    encoding: 'pcm-s16le',
    sampleRateHz: 48_000,
    channels: 1,
    sequence: 0,
    timestampUs: 0,
    data,
  };
}

function source(queue: BoundedAsyncQueue<AudioFrame>): AudioSource {
  return {
    id: 'microphone',
    metadata: { participantId: 'caller', trackId: 'microphone' },
    readable: queue,
    closed: new Promise(() => undefined),
  };
}

async function setup(
  startupTimeoutMs = 1_000,
  contextOverride?: Partial<PreparedInferenceContext>,
  voiceId?: string,
  configOverride?: Partial<ResolvedGeminiLiveConfig>,
  turnGate: Partial<RealtimeTurnGateOptions> = { quietMs: 10 },
) {
  const socket = new FakeSocket();
  const factory = createGeminiLiveProcessorFactory({
    logging,
    config: {
      ...config,
      ...(voiceId !== undefined && { voiceId }),
      ...configOverride,
    },
    startupTimeoutMs,
    connect: () => socket,
    turnGate,
  });
  const controller = new AbortController();
  const promise = factory.create({
    namespace: 'test',
    sessionId: 'session',
    signal: controller.signal,
    context: {
      model: {
        modelId: 'gemini-3.8-live',
        contextSize: 131_072,
        inputCapabilities: {},
      },
      instructions: 'You are Klex Gemini.',
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather for a city',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: { city: { type: 'string' } },
          },
        },
      ],
      messages: [],
      historyRevision: 1,
      updateWatermark: 0,
      ...contextOverride,
    },
  });
  return { socket, promise, controller };
}

it('acknowledges blocking-only delegation once and delivers later facts as context', async () => {
  const { socket, promise, controller } = await setup(
    1_000,
    undefined,
    undefined,
    { modelId: 'gemini-3.1-flash-live-preview' },
  );
  socket.open();
  expect(
    JSON.parse(socket.sent[0]!).setup.tools[0].functionDeclarations[0],
  ).not.toHaveProperty('behavior');
  socket.message({ setupComplete: {} });
  const processor = await promise;
  socket.message({
    toolCall: {
      functionCalls: [
        {
          id: 'compat',
          name: 'act',
          args: { intent: 'task', text: 'Work' },
        },
      ],
    },
  });
  await processor.sendToolResult({
    executionId: 'compat',
    status: 'success',
    output: { requestId: 'r1', status: 'accepted' },
  });
  socket.message({ serverContent: { turnComplete: true } });
  await processor.sendDelivery!({
    eventId: 'done',
    callId: 'call',
    requestId: 'r1',
    revision: 1,
    sequence: 1,
    kind: 'result',
    text: 'Done',
    delivery: 'when-idle',
  });
  await vi.waitFor(() =>
    expect(JSON.parse(socket.sent.at(-1)!)).toHaveProperty(
      'clientContent.turnComplete',
      true,
    ),
  );
  const sent = socket.sent.map((raw) => JSON.parse(raw));
  expect(sent.filter((event) => event.toolResponse)).toHaveLength(1);
  controller.abort();
});

function delivery(
  text: string,
  mode: 'silent' | 'when-idle' | 'interrupt',
  sequence = 1,
) {
  return {
    eventId: `evt-${text}`,
    callId: 'call',
    requestId: 'r1',
    revision: 1,
    sequence,
    kind: 'result' as const,
    text,
    delivery: mode,
  };
}

function contentTexts(socket: FakeSocket): string[] {
  return socket.sent
    .map((raw) => JSON.parse(raw))
    .flatMap(
      (event) =>
        event.clientContent?.turns.flatMap(
          (turn: { parts: { text?: string }[] }) =>
            turn.parts.map((part) => part.text ?? ''),
        ) ?? [],
    );
}

it('holds facts while the model speaks and keeps spoken ones held through a barge-in', async () => {
  const { socket, processor, controller } = await activate();
  socket.message({ serverContent: { outputTranscription: { text: 'So' } } });
  await processor.sendDelivery!(delivery('Idle fact', 'when-idle', 2));
  await processor.sendDelivery!(delivery('Quiet fact', 'silent'));
  expect(contentTexts(socket).join('\n')).not.toContain('fact');
  socket.message({ serverContent: { interrupted: true } });
  // The caller just took the turn: context goes in, speech waits for a pause.
  const factBatches = () =>
    socket.sent
      .map((raw) => JSON.parse(raw))
      .filter((event) =>
        JSON.stringify(event.clientContent ?? {}).includes('fact'),
      );
  expect(factBatches()).toHaveLength(1);
  expect(JSON.stringify(factBatches()[0])).toContain('Quiet fact');
  expect(JSON.stringify(factBatches()[0])).not.toContain('Idle fact');
  expect(factBatches()[0]?.clientContent?.turnComplete).toBe(false);
  await vi.waitFor(() => expect(factBatches()).toHaveLength(2));
  expect(JSON.stringify(factBatches()[1])).toContain('Idle fact');
  expect(factBatches()[1]?.clientContent?.turnComplete).toBe(true);
  controller.abort();
});

describe('spoken deliveries', () => {
  const gate = { quietMs: 1_000, maxWaitMs: 10_000 };
  const spoken = (socket: FakeSocket) =>
    socket.sent
      .map((raw) => JSON.parse(raw))
      .filter((event) =>
        JSON.stringify(event.clientContent ?? {}).includes('Ticket created'),
      );
  const callerSays = (socket: FakeSocket, text: string) =>
    socket.message({ serverContent: { inputTranscription: { text } } });

  it('waits for the caller to pause before asking the model to speak', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      gate,
    );
    vi.useFakeTimers();
    try {
      callerSays(socket, 'Can you also');
      await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
      vi.advanceTimersByTime(600);
      callerSays(socket, ' check the backlog');
      vi.advanceTimersByTime(900);
      expect(spoken(socket)).toHaveLength(0);
      vi.advanceTimersByTime(100);
      expect(spoken(socket)).toHaveLength(1);
      expect(spoken(socket)[0].clientContent.turnComplete).toBe(true);
    } finally {
      vi.useRealTimers();
      controller.abort();
    }
  });

  it('waits until the model finished its reply', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      gate,
    );
    vi.useFakeTimers();
    try {
      socket.message({
        serverContent: { outputTranscription: { text: 'So' } },
      });
      await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
      vi.advanceTimersByTime(5_000);
      expect(spoken(socket)).toHaveLength(0);
      socket.message({ serverContent: { turnComplete: true } });
      vi.advanceTimersByTime(999);
      expect(spoken(socket)).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(spoken(socket)[0].clientContent.turnComplete).toBe(true);
    } finally {
      vi.useRealTimers();
      controller.abort();
    }
  });

  it('waits until queued reply audio has played', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      { quietMs: 10 },
    );
    const audio = Buffer.from(new Uint8Array(960 * 2).fill(8)).toString(
      'base64',
    );
    socket.message({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm', data: audio } }],
        },
      },
    });
    socket.message({ serverContent: { turnComplete: true } });
    await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The second output frame waits for playback to take the first.
    expect(spoken(socket)).toHaveLength(0);
    const playback = processor.audioOutput[Symbol.asyncIterator]();
    await playback.next();
    await playback.next();
    await vi.waitFor(() => expect(spoken(socket)).toHaveLength(1));
    controller.abort();
  });

  it('starts the quiet window after a turn that completes within one message', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      gate,
    );
    vi.useFakeTimers();
    try {
      callerSays(socket, 'Thanks');
      await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
      vi.advanceTimersByTime(500);
      socket.message({
        serverContent: {
          modelTurn: { parts: [{ thought: true, text: 'Thinking' }] },
          turnComplete: true,
        },
      });
      vi.advanceTimersByTime(999);
      expect(spoken(socket)).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(spoken(socket)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      controller.abort();
    }
  });

  it('waits for handed-off reply audio to finish playing', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      { quietMs: 10 },
    );
    const playback = (async () => {
      for await (const _frame of processor.audioOutput);
    })();
    const audio = Buffer.from(new Uint8Array(12_000 * 2).fill(8)).toString(
      'base64',
    );
    socket.message({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm', data: audio } }],
        },
        turnComplete: true,
      },
    });
    await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(spoken(socket)).toHaveLength(0);
    await vi.waitFor(() => expect(spoken(socket)).toHaveLength(1), {
      timeout: 2_000,
    });
    controller.abort();
    await playback;
  });

  it('adds a result that timed out during model speech as context on barge-in', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      gate,
    );
    vi.useFakeTimers();
    try {
      socket.message({
        serverContent: { outputTranscription: { text: 'So' } },
      });
      await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
      vi.advanceTimersByTime(10_000);
      expect(spoken(socket)).toHaveLength(0);
      socket.message({ serverContent: { interrupted: true } });
      expect(spoken(socket)).toHaveLength(1);
      expect(spoken(socket)[0].clientContent.turnComplete).toBe(false);
      // No reply is owed, so the next result waits only for the quiet window.
      await processor.sendDelivery!(delivery('Follow-up', 'when-idle'));
      const followUp = () =>
        socket.sent.filter((raw) => raw.includes('Follow-up'));
      vi.advanceTimersByTime(999);
      expect(followUp()).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(followUp()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      controller.abort();
    }
  });

  it('releases held results into a queue already full of silent context', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      gate,
    );
    vi.useFakeTimers();
    try {
      socket.message({
        serverContent: { outputTranscription: { text: 'So' } },
      });
      await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
      for (let index = 0; index < 256; index++)
        await processor.sendDelivery!(delivery(`note ${index}`, 'silent'));
      vi.advanceTimersByTime(10_000);
      socket.message({ serverContent: { turnComplete: true } });
      expect(spoken(socket)).toHaveLength(1);
      expect(spoken(socket)[0].clientContent.turnComplete).toBe(true);
    } finally {
      vi.useRealTimers();
      controller.abort();
    }
  });

  it('accepts silent context while released results fill the queue', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      gate,
    );
    vi.useFakeTimers();
    try {
      socket.message({
        serverContent: { outputTranscription: { text: 'So' } },
      });
      for (let index = 0; index < 256; index++)
        await processor.sendDelivery!(
          delivery(`Ticket created ${index}`, 'when-idle'),
        );
      vi.advanceTimersByTime(10_000);
      await expect(
        processor.sendDelivery!(delivery('note', 'silent')),
      ).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      controller.abort();
    }
  });

  it('adds the fact as silent context when the caller talks past the max wait', async () => {
    const { socket, processor, controller } = await activate(
      undefined,
      undefined,
      gate,
    );
    vi.useFakeTimers();
    try {
      callerSays(socket, 'So');
      await processor.sendDelivery!(delivery('Ticket created', 'when-idle'));
      for (let elapsed = 0; elapsed < 10_000; elapsed += 500) {
        callerSays(socket, ' and');
        vi.advanceTimersByTime(500);
      }
      expect(spoken(socket)).toHaveLength(1);
      expect(spoken(socket)[0].clientContent.turnComplete).toBe(false);
    } finally {
      vi.useRealTimers();
      controller.abort();
    }
  });
});

it('treats output after a barge-in in the same message as cut off', async () => {
  const { socket, processor, controller } = await activate();
  const eventsIterator = processor.events[Symbol.asyncIterator]();
  socket.message({ serverContent: { outputTranscription: { text: 'So' } } });
  socket.message({
    serverContent: {
      interrupted: true,
      outputTranscription: { text: ' anyway' },
    },
  });
  const event = await eventsIterator.next();
  expect(event.value).toMatchObject({
    type: 'assistant-transcript',
    text: 'So',
  });
  await processor.sendDelivery!(delivery('After barge-in', 'silent'));
  expect(contentTexts(socket).join('\n')).toContain('After barge-in');
  controller.abort();
});

it('sends interrupt facts while the model speaks', async () => {
  const { socket, processor, controller } = await activate();
  socket.message({ serverContent: { outputTranscription: { text: 'So' } } });
  await processor.sendDelivery!(delivery('Urgent fact', 'interrupt'));
  expect(contentTexts(socket).join('\n')).toContain('Urgent fact');
  controller.abort();
});

it('keeps the receipt of a cancelled delegation silent', async () => {
  const { socket, processor, controller } = await activate();
  socket.message({
    toolCall: {
      functionCalls: [
        { id: 'cancelled', name: 'act', args: { intent: 'task', text: 'X' } },
      ],
    },
  });
  socket.message({ toolCallCancellation: { ids: ['cancelled'] } });
  await processor.sendToolResult({
    executionId: 'cancelled',
    status: 'success',
    output: { requestId: 'r1', status: 'accepted' },
  });
  const sent = socket.sent.map((raw) => JSON.parse(raw));
  expect(sent.some((event) => event.toolResponse)).toBe(false);
  expect(sent.at(-1)).toHaveProperty('clientContent.turnComplete', false);
  controller.abort();
});

it('closes non-blocking delegation immediately and delivers eventual facts separately', async () => {
  const { setupMsg, socket, processor, controller } = await activate();
  expect(setupMsg.setup.tools[0].functionDeclarations).toHaveLength(1);
  expect(setupMsg.setup.tools[0].functionDeclarations[0]).toMatchObject({
    name: 'act',
    behavior: 'NON_BLOCKING',
  });
  socket.message({
    toolCall: {
      functionCalls: [
        {
          id: 'delegate',
          name: 'act',
          args: { intent: 'task', text: 'Look up a train' },
        },
      ],
    },
  });
  await processor.sendToolResult({
    executionId: 'delegate',
    status: 'success',
    output: { requestId: 'r1', status: 'accepted' },
  });
  const receipt = socket.sent
    .map((raw) => JSON.parse(raw))
    .filter((event) => event.toolResponse);
  expect(receipt).toHaveLength(1);
  expect(receipt[0].toolResponse.functionResponses[0]).toMatchObject({
    id: 'delegate',
    response: {
      scheduling: 'SILENT',
      result: { requestId: 'r1', status: 'accepted' },
    },
  });
  socket.message({ serverContent: { turnComplete: true } });
  // A new caller turn and spoken response can happen before Chat completes.
  socket.message({
    serverContent: {
      inputTranscription: { text: 'While you remember, hello' },
      outputTranscription: { text: 'Hello.' },
      turnComplete: true,
    },
  });
  await processor.sendDelivery!({
    eventId: 'result',
    callId: 'call',
    requestId: 'r1',
    revision: 1,
    sequence: 1,
    kind: 'result',
    text: 'Noon train',
    delivery: 'when-idle',
  });
  await vi.waitFor(() => expect(socket.sent.at(-1)).toContain('Noon train'));
  const responses = socket.sent
    .map((raw) => JSON.parse(raw))
    .filter((event) => event.toolResponse);
  expect(responses).toHaveLength(1);
  expect(
    JSON.stringify(socket.sent.map((raw) => JSON.parse(raw)).at(-1)),
  ).toContain('Noon train');
  expect(socket.sent.map((raw) => JSON.parse(raw)).at(-1)).toHaveProperty(
    'clientContent.turnComplete',
    true,
  );
  controller.abort();
});

async function activate(
  contextOverride?: Partial<PreparedInferenceContext>,
  configOverride?: Partial<ResolvedGeminiLiveConfig>,
  turnGate?: Partial<RealtimeTurnGateOptions>,
) {
  const harness = await setup(
    1_000,
    contextOverride,
    undefined,
    configOverride,
    turnGate,
  );
  harness.socket.open();
  const setupMsg = JSON.parse(harness.socket.sent[0] ?? '{}');
  harness.socket.message({ setupComplete: {} });
  const processor = await harness.promise;
  return { ...harness, setupMsg, processor };
}

describe('Gemini live processor', () => {
  it('sends a selected prebuilt voice and omits speechConfig for the default', async () => {
    for (const voiceId of [undefined, 'Puck']) {
      const harness = await setup(1_000, undefined, voiceId);
      harness.socket.open();
      const setupMsg = JSON.parse(harness.socket.sent[0] ?? '{}');
      if (voiceId)
        expect(
          setupMsg.setup.generationConfig.speechConfig.voiceConfig
            .prebuiltVoiceConfig.voiceName,
        ).toBe(voiceId);
      else
        expect(setupMsg.setup.generationConfig).not.toHaveProperty(
          'speechConfig',
        );
      harness.socket.message({ setupComplete: {} });
      await (await harness.promise).close();
    }
  });
  it('sends setup message with model, instructions, transcription, and tools on open', async () => {
    const harness = await setup();
    let settled = false;
    void harness.promise.then(() => {
      settled = true;
    });
    harness.socket.open();
    await Promise.resolve();
    expect(settled).toBe(false);

    expect(harness.socket.sent.length).toBe(1);
    const setupMsg = JSON.parse(harness.socket.sent[0] ?? '{}');
    expect(setupMsg.setup.model).toBe('models/gemini-3.8-live');
    expect(setupMsg.setup.generationConfig.responseModalities).toEqual([
      'AUDIO',
    ]);
    expect(setupMsg.setup.inputAudioTranscription).toEqual({});
    expect(setupMsg.setup.outputAudioTranscription).toEqual({});
    expect(setupMsg.setup.systemInstruction.parts[0].text).toBe(
      'You are Klex Gemini.',
    );
    const declaration = setupMsg.setup.tools[0].functionDeclarations[0];
    expect(declaration.name).toBe('act');
    expect(declaration.parameters).toBeUndefined();
    expect(declaration.parametersJsonSchema.properties).toHaveProperty(
      'intent',
    );

    harness.socket.message({ setupComplete: {} });
    await expect(harness.promise).resolves.toBeDefined();
  });

  it('declares recursive JSON-value tool inputs without required ref loops', async () => {
    // Slack's useSlackApi body field, as z.json() emits it.
    const json = {
      anyOf: [
        { type: 'string' },
        { type: 'number' },
        { type: 'boolean' },
        { type: 'null' },
        { type: 'array', items: { $ref: '#/$defs/__schema0' } },
        {
          type: 'object',
          propertyNames: { type: 'string' },
          additionalProperties: { $ref: '#/$defs/__schema0' },
        },
      ],
    };
    const inputSchema = {
      type: 'object',
      properties: { body: { $ref: '#/$defs/__schema0' } },
      $defs: { __schema0: json },
    };
    const { setupMsg, processor } = await activate({
      tools: [{ name: 'useSlackApi', inputSchema }],
    });
    const declaration = setupMsg.setup.tools[0].functionDeclarations[0];
    expect(declaration.name).toBe('act');
    expect(declaration.parametersJsonSchema).not.toHaveProperty('$defs');
    expect(JSON.stringify(declaration.parametersJsonSchema)).not.toContain(
      '"additionalProperties":{"$ref"',
    );
    expect(inputSchema.$defs.__schema0).toBe(json);
    await processor.close();
  });

  it('includes voice visibility rules without a prepared context', async () => {
    const socket = new FakeSocket();
    const factory = createGeminiLiveProcessorFactory({
      logging,
      config,
      connect: () => socket,
    });
    const promise = factory.create({
      namespace: 'test',
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    socket.open();
    const setupMsg = JSON.parse(socket.sent[0] ?? '{}');
    expect(setupMsg.setup.systemInstruction.parts[0].text).toBe(
      voiceSystemPrompt,
    );
    socket.message({ setupComplete: {} });
    await (await promise).close();
  });

  it('seeds external session data as a user turn without completing it', async () => {
    const messages = appendExternalInteractionContext([], {
      namespace: 'voice',
      externalSessionId: 'call-1',
      externalContext: { text: 'external session facts' },
    });
    const { socket, processor } = await activate({ messages });
    expect(JSON.parse(socket.sent[1] ?? '{}')).toEqual({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text: messages[0]?.content }] }],
        turnComplete: false,
      },
    });
    await processor.close();
  });

  it('seeds prior canonical conversation history on setupComplete', async () => {
    const harness = await setup(1_000, {
      messages: [
        { role: 'user', content: 'What is the weather today?' },
        { role: 'assistant', content: 'It is 22 degrees and sunny.' },
      ],
    });
    harness.socket.open();
    expect(harness.socket.sent.length).toBe(1);

    harness.socket.message({ setupComplete: {} });
    await harness.promise;

    expect(harness.socket.sent.length).toBe(2);
    const seedMsg = JSON.parse(harness.socket.sent[1] ?? '{}');
    expect(seedMsg.clientContent).toBeDefined();
    expect(seedMsg.clientContent.turnComplete).toBe(false);
    expect(seedMsg.clientContent.turns).toEqual([
      {
        role: 'user',
        parts: [{ text: 'What is the weather today?' }],
      },
      {
        role: 'model',
        parts: [{ text: 'It is 22 degrees and sunny.' }],
      },
    ]);
  });

  it('sends background context update as clientContent with turnComplete: false', async () => {
    const { socket, processor } = await activate();
    await processor.sendUpdate({
      sequence: 1,
      eventId: 'evt-1',
      requestResponse: false,
      event: {
        context: {
          sourceEnv: 'system',
          metadata: { memoryId: 'mem-1' },
          content: [{ type: 'text', text: 'User prefers metric units' }],
        },
      } as unknown as SessionInboxEvent,
    });

    const updateMsg = JSON.parse(socket.sent.at(-1) ?? '{}');
    expect(updateMsg.clientContent).toBeDefined();
    expect(updateMsg.clientContent.turnComplete).toBe(false);
    expect(updateMsg.clientContent.turns[0].role).toBe('user');
    expect(updateMsg.clientContent.turns[0].parts[0].text).toContain(
      'User prefers metric units',
    );
    await processor.close();
  });

  it('sends responsive context update as clientContent with turnComplete: true', async () => {
    const { socket, processor } = await activate();
    await processor.sendUpdate({
      sequence: 2,
      eventId: 'evt-2',
      requestResponse: true,
      event: {
        context: {
          sourceEnv: 'system',
          metadata: { reminderId: 'rem-1' },
          content: [{ type: 'text', text: 'New urgent reminder' }],
        },
      } as unknown as SessionInboxEvent,
    });

    const updateMsg = JSON.parse(socket.sent.at(-1) ?? '{}');
    expect(updateMsg.clientContent).toBeDefined();
    expect(updateMsg.clientContent.turnComplete).toBe(true);
    expect(updateMsg.clientContent.turns[0].role).toBe('user');
    expect(updateMsg.clientContent.turns[0].parts[0].text).toContain(
      'New urgent reminder',
    );
    await processor.close();
  });

  it('downsamples incoming 48kHz audio to 24kHz and sends realtimeInput', async () => {
    const { socket, processor } = await activate();
    const input = new BoundedAsyncQueue<AudioFrame>(1);
    await processor.audioInputs.attach(source(input));
    await input.push(frame());
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(1));

    const audioMsg = JSON.parse(socket.sent.at(-1) ?? '{}');
    expect(audioMsg.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=24000');
    expect(
      Buffer.from(audioMsg.realtimeInput.audio.data, 'base64'),
    ).toHaveLength(960);
    await processor.close();
  });

  it('packetizes incoming 24kHz audio from model into 48kHz 20ms frames', async () => {
    const { socket, processor } = await activate();
    const audio24 = Buffer.alloc(480 * 2, 1).toString('base64');
    socket.message({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio24 } },
          ],
        },
      },
    });

    const output = await processor.audioOutput[Symbol.asyncIterator]().next();
    expect(output.value).toMatchObject({
      sampleRateHz: 48_000,
      channels: 1,
      sequence: 0,
      timestampUs: 0,
    });
    expect(output.value?.data).toHaveLength(1_920);
    await processor.close();
  });

  it('handles server interruptions, clears queued audio, and emits interrupted transcript', async () => {
    const { socket, processor } = await activate();
    const eventsIterator = processor.events[Symbol.asyncIterator]();

    const audio24 = Buffer.alloc(480 * 2 * 5, 2).toString('base64');
    socket.message({
      serverContent: {
        outputTranscription: { text: 'Speaking something...' },
        modelTurn: {
          parts: [
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio24 } },
          ],
        },
      },
    });

    // An interruption arrives
    socket.message({
      serverContent: {
        interrupted: true,
      },
    });

    const event = await eventsIterator.next();
    expect(event.value).toMatchObject({
      type: 'assistant-transcript',
      text: 'Speaking something...',
      interrupted: true,
    });

    await processor.close();
  });

  it('records interruptions with the model audio they discard', async () => {
    const interruptions: RealtimeInterruption[] = [];
    setTelemetryActivityEnabled(true);
    setRealtimeInterruptionRecorder((interruption) =>
      interruptions.push(interruption),
    );
    try {
      const { socket, processor } = await activate();
      // 300 ms of 24 kHz audio; the output queue takes one 20 ms frame.
      const audio24 = Buffer.alloc(7_200 * 2, 2).toString('base64');
      socket.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio24 },
              },
            ],
          },
        },
      });
      const output = processor.audioOutput[Symbol.asyncIterator]();
      await output.next();
      socket.message({ serverContent: { interrupted: true } });
      socket.message({ serverContent: { interrupted: true } });

      expect(interruptions).toEqual([
        { provider: 'gemini', discardedMs: 280 },
        { provider: 'gemini', discardedMs: 0 },
      ]);
      await processor.close();
    } finally {
      setRealtimeInterruptionRecorder(null);
      setTelemetryActivityEnabled(false);
    }
  });

  it('commits only the spoken greeting after a thought part', async () => {
    const { socket, processor } = await activate();
    const eventsIterator = processor.events[Symbol.asyncIterator]();

    socket.message({
      serverContent: {
        modelTurn: {
          parts: [{ thought: true, text: 'Hmm. I should say a quick hello.' }],
        },
      },
    });
    socket.message({
      serverContent: {
        outputTranscription: { text: 'Hey everyone!' },
        turnComplete: true,
      },
    });

    const event = await eventsIterator.next();
    expect(event.value).toMatchObject({
      type: 'assistant-transcript',
      text: 'Hey everyone!',
    });
    await processor.close();
  });

  it('defers goAway during a thought-only turn without emitting a transcript', async () => {
    const { socket, processor } = await activate();
    const eventsIterator = processor.events[Symbol.asyncIterator]();
    const handleUpdate = {
      sessionResumptionUpdate: { resumable: true, newHandle: 'handle-1' },
    };

    try {
      socket.message(handleUpdate);
      socket.message({
        serverContent: {
          modelTurn: {
            parts: [{ thought: true, text: 'I should say a quick hello.' }],
          },
        },
      });
      socket.message({ goAway: { timeLeft: '30s' } });
      expect(socket.close).not.toHaveBeenCalled();

      // Even a fresh resumption handle must not interrupt an active turn.
      socket.message(handleUpdate);
      expect(socket.close).not.toHaveBeenCalled();

      socket.message({ serverContent: { turnComplete: true } });
      socket.message(handleUpdate);
      expect(socket.close).toHaveBeenCalledOnce();
    } finally {
      await processor.close();
    }
    expect(await eventsIterator.next()).toMatchObject({ done: true });
  });

  it('omits thinkingConfig but keeps non-blocking delegation for gemini-3.8-live', async () => {
    const { setupMsg, processor } = await activate(undefined, {
      thinkingLevel: 'high',
    });
    expect(setupMsg.setup.generationConfig).not.toHaveProperty(
      'thinkingConfig',
    );
    expect(setupMsg.setup.tools[0].functionDeclarations[0]).toHaveProperty(
      'behavior',
      'NON_BLOCKING',
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'gemini-3.8-live' }),
      expect.stringContaining('does not accept thinkingLevel'),
    );
    await processor.close();
  });

  it('sends the required thinking level and non-blocking tools for extended thinking', async () => {
    for (const [thinkingLevel, expected] of [
      [undefined, 'LOW'],
      ['high', 'HIGH'],
    ] as const) {
      const { setupMsg, processor } = await activate(undefined, {
        modelId: 'gemini-3.8-live-extended-thinking',
        ...(thinkingLevel !== undefined && { thinkingLevel }),
      });
      expect(setupMsg.setup.model).toBe(
        'models/gemini-3.8-live-extended-thinking',
      );
      expect(setupMsg.setup.generationConfig.thinkingConfig).toEqual({
        thinkingLevel: expected,
      });
      expect(setupMsg.setup.tools[0].functionDeclarations[0].behavior).toBe(
        'NON_BLOCKING',
      );
      await processor.close();
    }
  });

  it('keeps the turn open while background reasoning is in progress', async () => {
    const { socket, processor } = await activate(undefined, {
      modelId: 'gemini-3.8-live-extended-thinking',
    });
    const eventsIterator = processor.events[Symbol.asyncIterator]();
    const handleUpdate = {
      sessionResumptionUpdate: { resumable: true, newHandle: 'handle-1' },
    };
    try {
      socket.message({
        serverContent: {
          outputTranscription: { text: 'Checking now.' },
          turnComplete: true,
          interactionStatus: 'IN_PROGRESS',
        },
      });
      expect(await eventsIterator.next()).toMatchObject({
        value: { type: 'assistant-transcript', text: 'Checking now.' },
      });

      socket.message({ goAway: { timeLeft: '30s' } });
      socket.message(handleUpdate);
      expect(socket.close).not.toHaveBeenCalled();

      socket.message({
        serverContent: {
          outputTranscription: { text: 'It is sunny.' },
        },
      });
      socket.message(handleUpdate);
      socket.message({
        serverContent: { turnComplete: true, interactionStatus: 'IDLE' },
      });
      expect(await eventsIterator.next()).toMatchObject({
        value: { type: 'assistant-transcript', text: 'It is sunny.' },
      });
      expect(socket.close).toHaveBeenCalledOnce();
    } finally {
      await processor.close();
    }
  });

  it('handles the rest of an idle message before a pending goAway switch', async () => {
    const { socket, processor } = await activate(undefined, {
      modelId: 'gemini-3.8-live-extended-thinking',
    });
    const eventsIterator = processor.events[Symbol.asyncIterator]();
    try {
      socket.message({ serverContent: { interactionStatus: 'IN_PROGRESS' } });
      socket.message({ goAway: { timeLeft: '30s' } });
      socket.message({
        sessionResumptionUpdate: { resumable: true, newHandle: 'handle-1' },
      });
      socket.message({
        serverContent: { interactionStatus: 'IDLE' },
        toolCall: {
          functionCalls: [
            { id: 'call-1', name: 'get_weather', args: { city: 'Berlin' } },
          ],
        },
      });
      expect(await eventsIterator.next()).toMatchObject({
        value: { type: 'tool-call', eventId: 'call-1' },
      });
      // The tool call is pending, so the switch waits for its result.
      expect(socket.close).not.toHaveBeenCalled();
    } finally {
      await processor.close();
    }
  });

  it('ends background reasoning on interruption', async () => {
    const { socket, processor } = await activate(undefined, {
      modelId: 'gemini-3.8-live-extended-thinking',
    });
    const handleUpdate = {
      sessionResumptionUpdate: { resumable: true, newHandle: 'handle-1' },
    };
    try {
      socket.message({ serverContent: { interactionStatus: 'IN_PROGRESS' } });
      socket.message({ serverContent: { interrupted: true } });
      socket.message({
        serverContent: {
          outputTranscription: { text: 'Sure.' },
          turnComplete: true,
        },
      });
      socket.message({ goAway: { timeLeft: '30s' } });
      socket.message(handleUpdate);
      expect(socket.close).toHaveBeenCalledOnce();
    } finally {
      await processor.close();
    }
  });

  it('handles turn completion with full assistant transcript', async () => {
    const { socket, processor } = await activate();
    const eventsIterator = processor.events[Symbol.asyncIterator]();

    socket.message({
      serverContent: {
        outputTranscription: { text: 'Hello from Gemini!' },
        turnComplete: true,
      },
    });

    const event = await eventsIterator.next();
    expect(event.value).toMatchObject({
      type: 'assistant-transcript',
      text: 'Hello from Gemini!',
    });
    await processor.close();
  });

  it('keeps Gemini protocol envelopes but sends only the recall answer payload', async () => {
    const { socket, processor } = await activate();
    socket.message({
      toolCall: {
        functionCalls: [
          {
            id: 'recall-1',
            name: 'recallFromMemory',
            args: { question: 'Owner?' },
          },
        ],
      },
    });
    await processor.events[Symbol.asyncIterator]().next();
    await processor.sendToolResult({
      executionId: 'recall-1',
      status: 'success',
      toolName: 'recallFromMemory',
      output: { answer: 'Ada owns deployment.', entities: ['Ada'], skills: [] },
    });
    expect(
      JSON.parse(socket.sent.at(-1) ?? '{}').toolResponse.functionResponses[0],
    ).toMatchObject({
      id: 'recall-1',
      response: { result: 'Ada owns deployment.' },
    });
    await processor.close();
  });

  it('handles tool calls and sends tool responses back to session', async () => {
    const { socket, processor } = await activate();
    const eventsIterator = processor.events[Symbol.asyncIterator]();

    socket.message({
      toolCall: {
        functionCalls: [
          {
            id: 'call-123',
            name: 'get_weather',
            args: { city: 'Berlin' },
          },
        ],
      },
    });

    const event = await eventsIterator.next();
    expect(event.value).toMatchObject({
      type: 'tool-call',
      eventId: 'call-123',
      request: {
        executionId: 'call-123',
        name: 'get_weather',
        input: { city: 'Berlin' },
      },
    });

    await processor.sendToolResult({
      executionId: 'call-123',
      status: 'success',
      output: { temperature: 18, unit: 'C' },
    });

    const toolResponseMsg = JSON.parse(socket.sent.at(-1) ?? '{}');
    expect(toolResponseMsg.toolResponse.functionResponses[0]).toEqual({
      id: 'call-123',
      name: 'get_weather',
      response: {
        result: { temperature: 18, unit: 'C' },
        scheduling: 'SILENT',
      },
    });
    await processor.close();
  });

  it('sends gateway headers and stops on terminal gateway closes', async () => {
    for (const code of [4402, 4403]) {
      const sockets: FakeSocket[] = [];
      const connect = vi.fn(() => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      });
      const factory = createGeminiLiveProcessorFactory({
        logging,
        config: {
          ...config,
          websocketUrl:
            'wss://gateway.example/v1/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
          headers: { Authorization: 'Bearer sk_sw_synthetic' },
        },
        connect,
        reconnectPolicy: { initialDelayMs: 1 },
      });
      const promise = factory.create({
        namespace: 'test',
        sessionId: 'session',
        signal: new AbortController().signal,
      });
      sockets[0]?.open();
      sockets[0]?.message({ setupComplete: {} });
      const processor = await promise;
      expect(connect).toHaveBeenCalledWith(
        'wss://gateway.example/v1/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
        { headers: { Authorization: 'Bearer sk_sw_synthetic' } },
      );

      sockets[0]?.emit('close', code, Buffer.from('insufficient_credits'));
      await expect(processor.closed).resolves.toMatchObject({
        type: 'failed',
      });
      expect(connect).toHaveBeenCalledTimes(1);
    }
  });

  it('fails on a terminal gateway close after a reconnect error frame', async () => {
    const sockets: FakeSocket[] = [];
    const connect = vi.fn(() => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const factory = createGeminiLiveProcessorFactory({
      logging,
      config,
      connect,
      reconnectPolicy: { initialDelayMs: 1 },
    });
    const promise = factory.create({
      namespace: 'test',
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    sockets[0]?.open();
    sockets[0]?.message({ setupComplete: {} });
    const processor = await promise;

    sockets[0]?.emit('close', 1006, Buffer.from(''));
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    sockets[1]?.open();
    sockets[1]?.message({ error: { message: 'Rejected' } });
    sockets[1]?.emit('close', 4402, Buffer.from('insufficient_credits'));

    await expect(processor.closed).resolves.toMatchObject({ type: 'failed' });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('handles provider error and reports failure', async () => {
    const harness = await setup();
    harness.socket.open();
    harness.socket.message({
      error: {
        code: 400,
        message: 'Invalid model parameter',
        status: 'INVALID_ARGUMENT',
      },
    });
    await expect(harness.promise).rejects.toThrow('Invalid model parameter');
  });

  it('has no video lane unless video is enabled', async () => {
    const { processor } = await activate();
    expect(processor.videoInput).toBeUndefined();
    await processor.close();
  });

  it('sends video once setup completes', async () => {
    const socket = new FakeSocket();
    const factory = createGeminiLiveProcessorFactory({
      logging,
      config,
      video: true,
      connect: () => socket,
    });
    const promise = factory.create({
      namespace: 'test',
      sessionId: 'session',
      signal: new AbortController().signal,
    });
    socket.open();
    socket.message({ setupComplete: {} });
    const processor = await promise;
    const input = processor.videoInput;
    expect(input?.maxFps).toBe(1);
    await input?.write({
      mimeType: 'image/jpeg',
      width: 2,
      height: 2,
      timestampUs: 0,
      detail: 'high',
      data: new Uint8Array([1]),
    });
    expect(JSON.parse(socket.sent.at(-1) ?? '{}')).toEqual({
      realtimeInput: {
        video: { data: 'AQ==', mimeType: 'image/jpeg' },
        mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
      },
    });
    await processor.close();
  });

  it('handles abort signal and closes socket cleanly', async () => {
    const { controller, socket, processor } = await activate();
    controller.abort();
    await vi.waitFor(() => expect(socket.close).toHaveBeenCalled());
    await expect(processor.closed).resolves.toMatchObject({
      type: 'closed',
      reason: 'aborted',
    });
  });
});

describe('toGeminiContentTurns', () => {
  it('converts user, assistant, system, and tool messages to Gemini Content turns', () => {
    const turns = toGeminiContentTurns([
      { role: 'system', content: 'Act as a concise assistant.' },
      { role: 'user', content: 'What is the capital of France?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check.' },
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'search',
            input: { query: 'capital of France' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'search',
            output: { type: 'json', value: { result: 'Paris' } },
          },
        ],
      },
      { role: 'assistant', content: 'The capital of France is Paris.' },
    ]);

    expect(turns).toEqual([
      {
        role: 'user',
        parts: [{ text: '[System Instruction]:\nAct as a concise assistant.' }],
      },
      {
        role: 'user',
        parts: [{ text: 'What is the capital of France?' }],
      },
      {
        role: 'model',
        parts: [
          { text: 'Let me check.' },
          {
            functionCall: {
              id: 'call_1',
              name: 'search',
              args: { query: 'capital of France' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_1',
              name: 'search',
              response: { result: 'Paris' },
            },
          },
        ],
      },
      {
        role: 'model',
        parts: [{ text: 'The capital of France is Paris.' }],
      },
    ]);
  });
});
