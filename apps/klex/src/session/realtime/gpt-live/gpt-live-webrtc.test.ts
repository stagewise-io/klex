import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { ResolvedOpenAILiveConfig } from '@/config';
import type { AudioFrame, AudioSource } from '@/media-transport';
import type { PreparedInferenceContext } from '@/session/interaction';

import {
  createGPTLiveProcessorFactory,
  type GPTLiveWebSocket,
} from './gpt-live-session';
import { FlvVideoParser } from './h264-encoder';
import {
  GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE,
  type GPTLiveMediaChannel,
  type GPTLiveWebRTCOptions,
  webRTCRejectionCloseCode,
  webRTCRejectionMessage,
} from './webrtc-connection';

class FakeConnection
  extends EventEmitter
  implements GPTLiveWebSocket, GPTLiveMediaChannel
{
  readyState = 0;
  sent: string[] = [];
  audioSent: Uint8Array[] = [];
  videoSent: unknown[] = [];
  failure: Error | undefined;
  unreachable = false;
  private readonly audioListeners: Array<(pcm: Uint8Array) => void> = [];
  readonly media: GPTLiveMediaChannel = this;
  close = vi.fn(() => {
    this.readyState = 3;
  });
  terminate = vi.fn(() => {
    this.readyState = 3;
  });
  send(data: string): void {
    this.sent.push(data);
  }
  sendAudio(pcm: Uint8Array): void {
    this.audioSent.push(pcm);
  }
  onAudio(listener: (pcm: Uint8Array) => void): void {
    this.audioListeners.push(listener);
  }
  sendVideo(frame: unknown): void {
    this.videoSent.push(frame);
  }
  open(): void {
    this.readyState = 1;
    this.emit('open');
  }
  message(event: object): void {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }
  playAudio(pcm: Uint8Array): void {
    for (const listener of this.audioListeners) listener(pcm);
  }
  fail(error: Error, code: number, unreachable = false): void {
    this.failure = error;
    this.unreachable = unreachable;
    this.readyState = 3;
    this.emit('error', error);
    this.emit('close', code, Buffer.from(error.message.slice(0, 120)));
  }
}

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
  messages: [],
  tools: [],
  model: {
    modelId: 'gpt-live-1.2',
    contextSize: 128_000,
    inputCapabilities: { image: {}, audio: {} },
  },
  historyRevision: 1,
  updateWatermark: 0,
};
const config: ResolvedOpenAILiveConfig = {
  modelId: 'gpt-live-1.2',
  apiKey: 'test',
  baseUrl: 'https://gateway.test/v1',
  speechEagerness: 'high',
};

function prepare(
  options: {
    video?: boolean;
    capable?: boolean;
    config?: ResolvedOpenAILiveConfig;
  } = {},
) {
  const connections: FakeConnection[] = [];
  const sockets: FakeSocket[] = [];
  const webRTCOptions: GPTLiveWebRTCOptions[] = [];
  const socketUrls: string[] = [];
  const controller = new AbortController();
  const factory = createGPTLiveProcessorFactory({
    logging,
    config: options.config ?? config,
    video: options.capable ?? true,
    connect: (url) => {
      socketUrls.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    connectWebRTC: (connectionOptions) => {
      webRTCOptions.push(connectionOptions);
      const connection = new FakeConnection();
      connections.push(connection);
      return connection;
    },
    startupTimeoutMs: 1000,
  });
  const creating = factory.create({
    namespace: 'test',
    sessionId: 'call',
    signal: controller.signal,
    context,
    video: options.video ?? true,
  });
  return { creating, connections, sockets, webRTCOptions, socketUrls };
}

function audioSource(frames: AudioFrame[]): AudioSource {
  return {
    id: 'caller-mic',
    metadata: { participantId: 'caller', trackId: 'mic' },
    readable: (async function* () {
      for (const frame of frames) yield frame;
    })(),
    closed: new Promise(() => undefined),
  };
}

describe('GPT-Live over WebRTC', () => {
  it('offers video only when the call can carry it and the model accepts it', async () => {
    for (const options of [
      { video: false },
      { capable: false },
      { config: { ...config, video: false } },
    ]) {
      const { creating, connections, sockets, socketUrls } = prepare(options);
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      expect(connections).toHaveLength(0);
      expect(socketUrls).toEqual(['wss://gateway.test/v1/live/sessions']);
      sockets[0]!.open();
      sockets[0]!.message({ type: 'session.started', session: { id: 's' } });
      const session = await creating;
      expect(session.videoInput).toBeUndefined();
      const closing = session.close();
      sockets[0]!.message({
        type: 'session.closed',
        session: { id: 's' },
        reason: 'close_requested',
        usage: { seconds: 1 },
      });
      await closing;
    }
  });

  it('starts with one config, streams audio and video on tracks, and notes sources silently', async () => {
    const { creating, connections, webRTCOptions } = prepare();
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    const connection = connections[0]!;
    expect(webRTCOptions[0]).toMatchObject({
      url: 'https://gateway.test/v1/live/sessions',
      apiKey: 'test',
      video: true,
    });
    connection.open();
    const start = JSON.parse(connection.sent[0]!);
    expect(start).toMatchObject({
      type: 'session.start',
      session: {
        model: 'gpt-live-1.2',
        speech_eagerness: 'high',
        delegation: { type: 'client' },
      },
    });
    connection.message({ type: 'session.started', session: { id: 's' } });
    const session = await creating;
    expect(session.videoInput?.maxFps).toBe(1);

    await session.audioInputs.attach(
      audioSource([
        {
          encoding: 'pcm-s16le',
          sampleRateHz: 48_000,
          channels: 1,
          sequence: 0,
          timestampUs: 0,
          data: new Uint8Array(1920).fill(1),
        },
      ]),
    );
    await vi.waitFor(() => expect(connection.audioSent.length).toBe(1));
    expect(connection.audioSent[0]!.byteLength).toBe(1920);
    expect(
      connection.sent.some((raw) => raw.includes('input_audio.append')),
    ).toBe(false);

    const output = session.audioOutput[Symbol.asyncIterator]();
    for (let index = 0; index < 10; index += 1)
      connection.playAudio(new Uint8Array(1920).fill(2));
    const played = await output.next();
    expect(played.value).toMatchObject({ sampleRateHz: 48_000, channels: 1 });

    const frame = {
      mimeType: 'image/jpeg' as const,
      data: new Uint8Array([0xff, 0xd8, 0xff]),
      width: 640,
      height: 360,
      timestampUs: 0,
      detail: 'high' as const,
    };
    await session.videoInput?.write(frame);
    expect(connection.videoSent).toEqual([frame]);
    await session.videoInput?.describe('Screen: Ada shares a spreadsheet');
    expect(JSON.parse(connection.sent.at(-1)!)).toMatchObject({
      type: 'session.thinking.append',
      delegation_id: null,
      content: 'Screen: Ada shares a spreadsheet',
    });

    const closing = session.close();
    connection.message({
      type: 'session.closed',
      session: { id: 's' },
      reason: 'close_requested',
      usage: { seconds: 1 },
    });
    await closing;
  });

  it('surfaces a gateway rejection as the call failure without retrying', async () => {
    const { creating, connections } = prepare();
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    connections[0]!.open();
    connections[0]!.fail(
      new Error(
        webRTCRejectionMessage(402, '{"error":{"message":"No credits"}}'),
      ),
      webRTCRejectionCloseCode(402),
    );
    await expect(creating).rejects.toThrow(
      'Out of Klex Cloud credits; GPT-Live cannot start the call (402): No credits',
    );
    expect(connections).toHaveLength(1);
  });

  it('falls back to audio over the WebSocket when media cannot connect', async () => {
    const { creating, connections, sockets } = prepare();
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    connections[0]!.open();
    connections[0]!.fail(
      new Error('GPT-Live media could not connect'),
      GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE,
      true,
    );
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(connections).toHaveLength(1);
    sockets[0]!.open();
    expect(JSON.parse(sockets[0]!.sent[0]!).session.audio.format).toEqual({
      type: 'audio/pcm',
      rate: 24_000,
    });
    sockets[0]!.message({ type: 'session.started', session: { id: 's' } });
    const session = await creating;
    expect(session.videoInput).toBeUndefined();
    const closing = session.close();
    sockets[0]!.message({
      type: 'session.closed',
      session: { id: 's' },
      reason: 'close_requested',
      usage: { seconds: 1 },
    });
    await closing;
  });
});

describe('GPT-Live WebRTC rejections', () => {
  it.each([
    [400, 4400],
    [401, 4400],
    [402, 4402],
    [403, 4403],
    [408, 1011],
    [429, 1011],
    [500, 1011],
    [502, 1011],
  ])('maps HTTP %i to close code %i', (status, code) => {
    expect(webRTCRejectionCloseCode(status)).toBe(code);
  });

  it('names the cause and keeps provider detail short', () => {
    expect(
      webRTCRejectionMessage(
        403,
        '{"error":{"message":"Video is not available for gpt-live-1.1"}}',
      ),
    ).toBe(
      'GPT-Live call setup is not allowed for this model or account (403): Video is not available for gpt-live-1.1',
    );
    expect(webRTCRejectionMessage(502, '')).toBe(
      'Klex Cloud could not attach to the GPT-Live session (502)',
    );
    expect(webRTCRejectionMessage(400, 'x'.repeat(1000)).length).toBeLessThan(
      400,
    );
  });
});

describe('FLV video parser', () => {
  function tag(type: number, body: Buffer): Buffer {
    const header = Buffer.alloc(11);
    header.writeUInt8(type, 0);
    header.writeUIntBE(body.byteLength, 1, 3);
    const previous = Buffer.alloc(4);
    previous.writeUInt32BE(11 + body.byteLength);
    return Buffer.concat([header, body, previous]);
  }
  const sps = Buffer.from([0x67, 0x42, 0xe0, 0x1f]);
  const pps = Buffer.from([0x68, 0xce, 0x38, 0x80]);
  const avcC = Buffer.concat([
    Buffer.from([1, 0x42, 0xe0, 0x1f, 0xff, 0xe1, 0, sps.byteLength]),
    sps,
    Buffer.from([1, 0, pps.byteLength]),
    pps,
  ]);
  const nalu = Buffer.from([0, 0, 0, 3, 0x65, 0x88, 0x84]);
  const stream = Buffer.concat([
    Buffer.from('FLV'),
    Buffer.from([1, 1, 0, 0, 0, 9, 0, 0, 0, 0]),
    tag(18, Buffer.from('metadata')),
    tag(9, Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), avcC])),
    tag(9, Buffer.concat([Buffer.from([0x17, 1, 0, 0, 0]), nalu])),
  ]);

  it('returns each access unit with its parameter sets across chunk splits', () => {
    const parser = new FlvVideoParser();
    const units = [];
    for (let offset = 0; offset < stream.byteLength; offset += 7)
      units.push(...parser.push(stream.subarray(offset, offset + 7)));
    expect(units).toHaveLength(1);
    expect(units[0]!.data).toEqual(nalu);
    expect(units[0]!.parameterSets).toEqual([sps, pps]);
  });
});
