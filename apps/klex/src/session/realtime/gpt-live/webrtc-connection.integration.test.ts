import OpusScript from 'opusscript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RtpHeader,
  RtpPacket,
} from 'werift';

import type { ModuleLogger } from '@stagewise/logger';

import { loadSharp } from '@/shared-utilities';

import {
  GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE,
  GPTLiveWebRTCConnection,
} from './webrtc-connection';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as ModuleLogger;

const codecs = () => ({
  audio: [
    new RTCRtpCodecParameters({
      mimeType: 'audio/opus',
      clockRate: 48_000,
      channels: 2,
    }),
  ],
  video: [
    new RTCRtpCodecParameters({
      mimeType: 'video/H264',
      clockRate: 90_000,
      parameters:
        'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    }),
  ],
});

async function gathered(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) =>
    peer.iceGatheringStateChange.subscribe(
      (state) => state === 'complete' && resolve(),
    ),
  );
}

/** Stands in for OpenAI: answers the offer and plays the server side. */
function fakeOpenAI(options: { connect?: boolean } = {}) {
  const peer = new RTCPeerConnection({ codecs: codecs() });
  const events: Array<{ type: string }> = [];
  const received = { audio: 0, video: 0, keyframe: false };
  const replyTrack = new MediaStreamTrack({ kind: 'audio' });
  let offer = '';
  let body: { session: Record<string, unknown> } | undefined;
  peer.onRemoteTransceiverAdded.subscribe((transceiver) => {
    if (transceiver.kind !== 'audio') return;
    transceiver.setDirection('sendrecv');
    void transceiver.sender.replaceTrack(replyTrack);
  });
  peer.onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe((packet) => {
      if (track.kind === 'audio') received.audio += 1;
      else {
        received.video += 1;
        const nal = packet.payload[0]! & 0x1f;
        // STAP-A carrying SPS/PPS precedes every intra frame.
        if (nal === 24 || nal === 7) received.keyframe = true;
      }
    });
  });
  peer.onDataChannel.subscribe((channel) => {
    channel.onMessage.subscribe((data) => {
      events.push(JSON.parse(data.toString()));
    });
    const started = () =>
      channel.send(
        JSON.stringify({ type: 'session.started', session: { id: 'live-1' } }),
      );
    if (channel.readyState === 'open') started();
    else
      channel.stateChanged.subscribe((state) => state === 'open' && started());
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    body = JSON.parse(String(init?.body));
    const transport = (body as unknown as { transport: { sdp: string } })
      .transport;
    offer = transport.sdp;
    await peer.setRemoteDescription({ type: 'offer', sdp: offer });
    await peer.setLocalDescription(await peer.createAnswer());
    await gathered(peer);
    const sdp = peer.localDescription!.sdp;
    // A peer that answers and then goes silent looks like blocked UDP.
    if (options.connect === false) await peer.close();
    return Response.json(
      { session: { id: 'live-1' }, transport: { type: 'webrtc', sdp } },
      { status: 201 },
    );
  });
  return {
    peer,
    fetch,
    events,
    received,
    replyTrack,
    offer: () => offer,
    body: () => body,
  };
}

const peers: RTCPeerConnection[] = [];
const connections: GPTLiveWebRTCConnection[] = [];
afterEach(async () => {
  for (const connection of connections.splice(0)) connection.terminate();
  await Promise.all(peers.splice(0).map((peer) => peer.close()));
});

describe('GPT-Live WebRTC connection', () => {
  it('starts the session over HTTP and carries events, Opus audio and H.264 video', async () => {
    const server = fakeOpenAI();
    peers.push(server.peer);
    const connection = new GPTLiveWebRTCConnection({
      url: 'https://gateway.test/v1/live/sessions',
      apiKey: 'sk_sw_test',
      video: true,
      logger,
      fetch: server.fetch,
    });
    connections.push(connection);
    const messages: string[] = [];
    connection.on('message', (data: Buffer) => messages.push(data.toString()));
    await new Promise<void>((resolve) => connection.on('open', resolve));
    connection.send(
      JSON.stringify({
        type: 'session.start',
        session: {
          model: 'gpt-live-1.2',
          audio: {
            format: { type: 'audio/pcm', rate: 24_000 },
            output: { voice: 'marin' },
          },
          speech_eagerness: 'low',
        },
      }),
    );
    connection.send(JSON.stringify({ type: 'session.thinking.append' }));
    await vi.waitFor(
      () => expect(messages.join()).toContain('session.started'),
      { timeout: 10_000 },
    );

    const [url, init] = server.fetch.mock.calls[0]!;
    expect(url).toBe('https://gateway.test/v1/live/sessions');
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer sk_sw_test',
    );
    expect(server.body()?.session).toEqual({
      model: 'gpt-live-1.2',
      audio: { output: { voice: 'marin' } },
      speech_eagerness: 'low',
    });
    expect(server.offer()).toMatch(/m=video[\s\S]*a=sendonly/);
    expect(server.offer()).toContain('m=application');
    await vi.waitFor(() =>
      expect(server.events.map(({ type }) => type)).toEqual([
        'session.thinking.append',
      ]),
    );

    for (let index = 0; index < 10; index += 1)
      connection.sendAudio(new Uint8Array(1920));
    await vi.waitFor(() => expect(server.received.audio).toBeGreaterThan(5), {
      timeout: 10_000,
    });

    const heard: Uint8Array[] = [];
    connection.onAudio((pcm) => heard.push(pcm));
    const encoder = new OpusScript(48_000, 1, OpusScript.Application.VOIP, {
      wasm: false,
    });
    const silence = encoder.encode(Buffer.alloc(1920), 960);
    let sequence = 0;
    // Media can flow a moment after the data channel opens.
    const replies = setInterval(() => {
      server.replyTrack.writeRtp(
        new RtpPacket(
          new RtpHeader({
            payloadType: 111,
            sequenceNumber: sequence,
            timestamp: sequence * 960,
          }),
          silence,
        ),
      );
      sequence += 1;
    }, 20);
    try {
      await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0), {
        timeout: 10_000,
      });
    } finally {
      clearInterval(replies);
      encoder.delete();
    }
    expect(heard[0]!.byteLength).toBe(1920);

    const sharp = loadSharp();
    expect(sharp).not.toBeNull();
    const jpeg = await sharp!({
      create: {
        width: 640,
        height: 360,
        channels: 3,
        background: { r: 200, g: 40, b: 40 },
      },
    })
      .jpeg()
      .toBuffer();
    connection.sendVideo({
      mimeType: 'image/jpeg',
      data: jpeg,
      width: 640,
      height: 360,
      timestampUs: 0,
      detail: 'high' as const,
    });
    await vi.waitFor(() => expect(server.received.keyframe).toBe(true), {
      timeout: 10_000,
    });
  }, 30_000);

  it('offers no video when the call cannot carry it', async () => {
    const server = fakeOpenAI();
    peers.push(server.peer);
    const connection = new GPTLiveWebRTCConnection({
      url: 'https://api.openai.com/v1/live/sessions',
      apiKey: 'sk-test',
      video: false,
      logger,
      fetch: server.fetch,
    });
    connections.push(connection);
    await new Promise<void>((resolve) => connection.on('open', resolve));
    connection.send(
      JSON.stringify({ type: 'session.start', session: { model: 'm' } }),
    );
    await vi.waitFor(() => expect(server.offer()).not.toBe(''), {
      timeout: 10_000,
    });
    expect(server.offer()).not.toContain('m=video');
  }, 30_000);

  it('keeps the audio track flowing with silence when no input arrives', async () => {
    const server = fakeOpenAI();
    peers.push(server.peer);
    const connection = new GPTLiveWebRTCConnection({
      url: 'https://api.openai.com/v1/live/sessions',
      apiKey: 'sk-test',
      video: false,
      logger,
      fetch: server.fetch,
    });
    connections.push(connection);
    await new Promise<void>((resolve) => connection.on('open', resolve));
    connection.send(
      JSON.stringify({ type: 'session.start', session: { model: 'm' } }),
    );
    await vi.waitFor(() => expect(server.received.audio).toBeGreaterThan(0), {
      timeout: 15_000,
    });
    const before = server.received.audio;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // Silence runs on the 20 ms RTP clock: about 50 frames a second.
    expect(server.received.audio - before).toBeGreaterThanOrEqual(40);
  }, 30_000);

  it('closes as unreachable when media never connects', async () => {
    const server = fakeOpenAI({ connect: false });
    peers.push(server.peer);
    const connection = new GPTLiveWebRTCConnection({
      url: 'https://gateway.test/v1/live/sessions',
      apiKey: 'sk_sw_test',
      video: true,
      logger,
      fetch: server.fetch,
      connectTimeoutMs: 1_500,
    });
    connections.push(connection);
    const closed = new Promise<number>((resolve) =>
      connection.on('close', resolve),
    );
    connection.on('error', () => undefined);
    await new Promise<void>((resolve) => connection.on('open', resolve));
    connection.send(
      JSON.stringify({ type: 'session.start', session: { model: 'm' } }),
    );
    expect(await closed).toBe(GPT_LIVE_MEDIA_UNREACHABLE_CLOSE_CODE);
    expect(connection.unreachable).toBe(true);
    expect(connection.failure?.message).toContain('UDP');
  }, 30_000);

  it('closes with a terminal code and a clear reason when the gateway rejects the offer', async () => {
    const connection = new GPTLiveWebRTCConnection({
      url: 'https://gateway.test/v1/live/sessions',
      apiKey: 'sk_sw_test',
      video: true,
      logger,
      fetch: async () =>
        Response.json(
          { error: { message: 'Video is not available for gpt-live-1.1' } },
          { status: 403 },
        ),
    });
    connections.push(connection);
    const closed = new Promise<number>((resolve) =>
      connection.on('close', resolve),
    );
    connection.on('error', () => undefined);
    await new Promise<void>((resolve) => connection.on('open', resolve));
    connection.send(
      JSON.stringify({ type: 'session.start', session: { model: 'm' } }),
    );
    expect(await closed).toBe(4403);
    expect(connection.unreachable).toBe(false);
    expect(connection.failure?.message).toBe(
      'GPT-Live call setup is not allowed for this model or account (403): Video is not available for gpt-live-1.1',
    );
  }, 30_000);
});
