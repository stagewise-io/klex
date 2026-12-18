import { describe, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import type { AudioFrame, AudioSource } from '@/media-transport';
import type { PreparedInferenceContext } from '@/session/interaction';
import { loadSharp } from '@/shared-utilities';

import type { RealtimeModelSession } from '../model-session';
import { createGPTLiveProcessorFactory } from './gpt-live-session';

const enabled = process.env.GPT_LIVE_INTEGRATION === '1';
const openAIKey = process.env.OPENAI_API_KEY;
// Klex Cloud: GPT_LIVE_BASE_URL={gateway}/v1 and GPT_LIVE_TOKEN=sk_sw_...
const baseUrl = process.env.GPT_LIVE_BASE_URL ?? 'https://api.openai.com/v1';
const token = process.env.GPT_LIVE_TOKEN ?? openAIKey;
const integrationTest = enabled && openAIKey && token ? it : it.skip;

const log = (level: string) => (data: unknown, message?: string) =>
  console.log(level, message ?? '', JSON.stringify(data)?.slice(0, 400));
const logger = {
  debug: () => undefined,
  info: log('info'),
  warn: log('warn'),
  error: log('error'),
};
const logging = { child: () => logger } as unknown as RootLogger;

const context: PreparedInferenceContext = {
  instructions: 'Answer in a few words.',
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

/** 24 kHz PCM16 speech from OpenAI TTS, upsampled to the 48 kHz mixer rate. */
async function speech(text: string): Promise<Buffer> {
  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${openAIKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
      input: text,
      response_format: 'pcm',
    }),
  });
  if (!response.ok) throw new Error(`TTS failed: ${response.status}`);
  const pcm24 = Buffer.from(await response.arrayBuffer());
  const pcm48 = Buffer.alloc(pcm24.byteLength * 2);
  for (let index = 0; index < pcm24.byteLength / 2; index += 1) {
    const sample = pcm24.readInt16LE(index * 2);
    pcm48.writeInt16LE(sample, index * 4);
    pcm48.writeInt16LE(sample, index * 4 + 2);
  }
  return pcm48;
}

/** Paces speech in real time after a second of silence, then stays silent. */
function caller(pcm: Buffer, signal: AbortSignal): AudioSource {
  const frameBytes = 1920;
  const lead = Buffer.alloc(48_000 * 2);
  const audio = Buffer.concat([lead, pcm]);
  return {
    id: 'caller',
    metadata: { participantId: 'caller', trackId: 'mic' },
    readable: (async function* () {
      const start = performance.now();
      for (let sequence = 0; !signal.aborted; sequence += 1) {
        const due = start + sequence * 20;
        const wait = due - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        const offset = sequence * frameBytes;
        const data = new Uint8Array(frameBytes);
        if (offset < audio.byteLength)
          data.set(audio.subarray(offset, offset + frameBytes));
        const frame: AudioFrame = {
          encoding: 'pcm-s16le',
          sampleRateHz: 48_000,
          channels: 1,
          sequence,
          timestampUs: sequence * 20_000,
          data,
        };
        yield frame;
      }
    })(),
    closed: new Promise(() => undefined),
  };
}

/**
 * Speaks the prompt and waits for an answer. Transcript groups are emitted
 * when a later fragment or the final flush closes them, so events are read
 * through close.
 */
async function converse(
  session: RealtimeModelSession,
  prompt: string,
  until: (assistant: string) => boolean,
): Promise<{ assistant: string; outputFrames: number }> {
  const controller = new AbortController();
  let outputFrames = 0;
  void (async () => {
    for await (const _frame of session.audioOutput) outputFrames += 1;
  })();
  let assistant = '';
  let answered: () => void = () => undefined;
  const answer = new Promise<void>((resolve) => {
    answered = resolve;
  });
  const events = (async () => {
    for await (const event of session.events) {
      if (
        event.type === 'approximate-transcript-group' &&
        event.speaker === 'assistant'
      ) {
        assistant += event.text;
        if (until(assistant)) answered();
      }
    }
  })();
  await session.audioInputs.attach(
    caller(await speech(prompt), controller.signal),
  );
  // Long enough for the question and a short spoken answer.
  await Promise.race([
    answer,
    new Promise((resolve) => setTimeout(resolve, 15_000)),
  ]);
  controller.abort();
  await session.close();
  await events.catch(() => undefined);
  console.log('assistant said:', JSON.stringify(assistant), outputFrames);
  return { assistant, outputFrames };
}

async function sign(word: string): Promise<Uint8Array> {
  const sharp = loadSharp();
  if (!sharp) throw new Error('sharp is unavailable');
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="100%" height="100%" fill="white"/><text x="480" y="300" font-size="140" font-family="sans-serif" text-anchor="middle" fill="black">${word}</text></svg>`,
    ),
  )
    .jpeg()
    .toBuffer();
}

describe('GPT-Live-1.2 real provider', () => {
  integrationTest(
    'talks over the WebSocket when the call carries no video',
    async () => {
      const factory = createGPTLiveProcessorFactory({
        logging,
        config: {
          modelId: 'gpt-live-1.2',
          apiKey: token!,
          baseUrl,
          speechEagerness: 'high',
          voiceId: 'tanyang',
        },
        video: true,
      });
      const session = await factory.create({
        namespace: 'integration',
        sessionId: 'audio',
        signal: new AbortController().signal,
        context,
        video: false,
      });
      expect(session.videoInput).toBeUndefined();
      const result = await converse(
        session,
        'Please say the word banana.',
        (text) => /banana/i.test(text),
      );
      expect(result.assistant).toMatch(/banana/i);
      expect(result.outputFrames).toBeGreaterThan(10);
    },
    90_000,
  );

  integrationTest(
    'sees the shared camera over WebRTC',
    async () => {
      const factory = createGPTLiveProcessorFactory({
        logging,
        config: {
          modelId: 'gpt-live-1.2',
          apiKey: token!,
          baseUrl,
          speechEagerness: 'high',
        },
        video: true,
      });
      const session = await factory.create({
        namespace: 'integration',
        sessionId: 'video',
        signal: new AbortController().signal,
        context,
        video: true,
      });
      const video = session.videoInput;
      expect(video).toBeDefined();
      const jpeg = await sign('PINEAPPLE');
      const frame = {
        mimeType: 'image/jpeg' as const,
        data: jpeg,
        width: 960,
        height: 540,
        timestampUs: 0,
        detail: 'high' as const,
      };
      await video!.write(frame);
      await video!.describe('Camera: the caller holds up a sign.');
      const frames = setInterval(() => void video!.write(frame), 1_000);
      try {
        const result = await converse(
          session,
          'What word is written on the sign you can see right now? Just read it out.',
          (text) => /pineapple/i.test(text),
        );
        expect(result.assistant).toMatch(/pineapple/i);
        expect(result.outputFrames).toBeGreaterThan(10);
      } finally {
        clearInterval(frames);
      }
    },
    90_000,
  );
});
