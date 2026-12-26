#!/usr/bin/env node
// Generates the static voice preview samples served from
// https://www.klex.bot/voice-previews/<locale>/<model>/<voice>.mp3.
//
// Usage (from the repository root):
//   OPENAI_API_KEY=… GEMINI_API_KEY=… node apps/website/scripts/voice-previews/generate.mjs \
//     [--locale <code>]… [--model <id>]… [--voice <id>]… [--force] [--out <dir>]
//
// voices.json lists the locales (one line of text each), the models and their
// voices. Requires Node 22+ and ffmpeg/ffprobe on PATH. Existing samples are
// kept unless --force is passed. Every sample is transcribed with OpenAI and
// regenerated when the speech does not match the locale's line.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(await readFile(join(here, 'voices.json'), 'utf8'));
const { values } = parseArgs({
  options: {
    locale: { type: 'string', multiple: true },
    model: { type: 'string', multiple: true },
    voice: { type: 'string', multiple: true },
    force: { type: 'boolean', default: false },
    out: {
      type: 'string',
      default: resolve(here, '../../public/voice-previews'),
    },
  },
});
const out = resolve(values.out);
const RATE = 24_000;
const MAX_PCM_BYTES = RATE * 2 * 15;
const ATTEMPTS = 4;
const debug = process.env.DEBUG === '1';
const prompts = new Map();

for (const locale of values.locale ?? [])
  if (!config.locales[locale]) throw new Error(`Unknown locale ${locale}`);
const keys = {
  openai: process.env.OPENAI_API_KEY,
  gemini: process.env.GEMINI_API_KEY,
};
if (!keys.openai)
  throw new Error('OPENAI_API_KEY is required (generation and verification)');

const manifestPath = join(out, 'manifest.json');
const manifest = await readFile(manifestPath, 'utf8')
  .then(JSON.parse)
  .catch(() => ({ locales: {} }));

const failures = [];
for (const [locale, language] of Object.entries(config.locales)) {
  if (values.locale && !values.locale.includes(locale)) continue;
  manifest.locales[locale] ??= { models: {} };
  const entry = manifest.locales[locale];
  if (entry.line !== language.line) {
    if (values.model || values.voice)
      throw new Error(
        `The ${locale} line changed; regenerate the whole locale without --model or --voice.`,
      );
    entry.models = {};
  }
  entry.line = language.line;
  for (const [modelId, model] of Object.entries(config.models)) {
    if (values.model && !values.model.includes(modelId)) continue;
    const key = model.protocol.startsWith('gemini-live')
      ? keys.gemini
      : keys.openai;
    const voices = config.voiceSets[model.voiceSet].filter(
      (voice) => !values.voice || values.voice.includes(voice),
    );
    if (!key) {
      console.warn(`skip ${locale}/${modelId}: GEMINI_API_KEY is not set`);
      failures.push(
        ...voices.map((voice) => `${locale}/${modelId}/${voice}: no key`),
      );
      continue;
    }
    for (const voiceId of voices) {
      const name = `${locale}/${modelId}/${voiceId}`;
      const file = join(out, locale, modelId, `${voiceId}.mp3`);
      if (
        !values.force &&
        entry.models[modelId]?.[voiceId] &&
        (await exists(file))
      )
        continue;
      let lastError = 'no attempt';
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        try {
          const pcm = await synthesize(model, modelId, voiceId, key, language);
          const { mp3, durationMs } = await encode(pcm);
          if (durationMs < 2_000 || durationMs > 10_000)
            throw new Error(`duration ${durationMs} ms out of range`);
          const transcript = await transcribe(mp3, locale);
          if (!matchesLine(transcript, language.line))
            throw new Error(
              `transcript mismatch: ${JSON.stringify(transcript)}`,
            );
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, mp3);
          entry.models[modelId] ??= {};
          entry.models[modelId][voiceId] = {
            file: relative(out, file),
            bytes: mp3.length,
            durationMs,
            sha256: createHash('sha256').update(mp3).digest('hex'),
          };
          await saveManifest();
          console.log(`ok   ${name} ${durationMs} ms`);
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          console.warn(`fail ${name} (${attempt}): ${lastError}`);
        }
      }
      if (lastError) failures.push(`${name}: ${lastError}`);
    }
  }
}
await saveManifest();
if (failures.length) {
  console.error(
    `\n${failures.length} sample(s) missing:\n${failures.join('\n')}`,
  );
  process.exitCode = 1;
}

async function saveManifest() {
  const sorted = (record, map = (value) => value) =>
    Object.fromEntries(
      Object.entries(record)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, map(value)]),
    );
  const locales = sorted(
    Object.fromEntries(
      Object.entries(manifest.locales).filter(([code]) => config.locales[code]),
    ),
    ({ line, models }) => ({
      line,
      models: sorted(
        Object.fromEntries(
          Object.entries(models).filter(([modelId]) => config.models[modelId]),
        ),
        (voices) => sorted(voices),
      ),
    }),
  );
  // Drop entries for voices that were removed from their model's set.
  for (const { models } of Object.values(locales))
    for (const [modelId, voices] of Object.entries(models))
      for (const voiceId of Object.keys(voices))
        if (
          !config.voiceSets[config.models[modelId].voiceSet].includes(voiceId)
        )
          delete voices[voiceId];
  await mkdir(out, { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify({ locales }, null, 2)}\n`);
}

async function exists(path) {
  return readFile(path).then(
    () => true,
    () => false,
  );
}

/**
 * The locale's prompt as 16 kHz PCM16 mono user speech, for models that take
 * no text turns (Gemini Live Duplex 1).
 */
function spokenPrompt(language, key) {
  if (!prompts.has(language.prompt))
    prompts.set(
      language.prompt,
      (async () => {
        const response = await fetch(
          'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-goog-api-key': key,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: language.prompt }] }],
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  languageCode: language.speechLanguage,
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Charon' } },
                },
              },
            }),
          },
        );
        if (!response.ok)
          throw new Error(`prompt speech failed with HTTP ${response.status}`);
        const body = await response.json();
        const audio = body.candidates?.[0]?.content?.parts?.find(
          (part) => part.inlineData,
        )?.inlineData?.data;
        if (!audio) throw new Error('prompt speech returned no audio');
        return run(
          'ffmpeg',
          [
            ...['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0'],
            ...['-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'],
          ],
          Buffer.from(audio, 'base64'),
        );
      })().catch((error) => {
        prompts.delete(language.prompt);
        throw error;
      }),
    );
  return prompts.get(language.prompt);
}

/** Opens one session, asks for the fixed line and collects 24 kHz PCM16 mono. */
async function synthesize(model, modelId, voiceId, key, language) {
  const { protocol } = model;
  const instructions = `You are recording a short audition for a voice picker. Say only the following ${language.name} sentence, word for word, in a friendly voice at a natural pace. Do not add, translate or omit anything: ${language.line}`;
  const interactions = protocol === 'gemini-live-interactions';
  // Audio streams clocked PCM, including silence: wait for speech, then
  // finish after 1 s without voiced audio.
  const clocked = interactions || protocol === 'openai-live';
  const prompt = interactions ? await spokenPrompt(language, key) : undefined;
  const url =
    protocol === 'gemini-live'
      ? `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(key)}`
      : interactions
        ? 'wss://generativelanguage.googleapis.com/v1beta/interactions/live'
        : protocol === 'openai-live'
          ? 'wss://api.openai.com/v1/live/sessions'
          : `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(modelId)}`;
  const socket = new WebSocket(
    url,
    protocol === 'gemini-live'
      ? undefined
      : {
          headers: interactions
            ? { 'x-goog-api-key': key }
            : { Authorization: `Bearer ${key}` },
        },
  );
  return new Promise((resolvePcm, reject) => {
    const chunks = [];
    let bytes = 0;
    let started = false;
    let silence;
    let quiet;
    const timeout = setTimeout(() => done(new Error('timed out')), 25_000);
    const done = (error) => {
      clearTimeout(timeout);
      clearTimeout(quiet);
      clearInterval(silence);
      socket.onclose = socket.onerror = socket.onmessage = null;
      // An open interaction keeps billing until the provider's idle timeout.
      if (interactions && started && socket.readyState === WebSocket.OPEN)
        send({ event_type: 'interaction.complete' });
      socket.close();
      if (error) reject(error);
      else if (!bytes) reject(new Error('no audio'));
      else resolvePcm(Buffer.concat(chunks));
    };
    const send = (value) => socket.send(JSON.stringify(value));
    const append = (base64) => {
      const pcm = Buffer.from(base64, 'base64');
      if (clocked) {
        let energy = 0;
        for (let offset = 0; offset + 1 < pcm.length; offset += 2)
          energy += pcm.readInt16LE(offset) ** 2;
        const voiced = energy / (pcm.length / 2) > 100 * 100;
        if (!bytes && !voiced) return;
        if (voiced) {
          clearTimeout(quiet);
          quiet = setTimeout(() => done(), 1_000);
        }
      }
      bytes += pcm.length;
      if (bytes > MAX_PCM_BYTES) return done(new Error('audio too long'));
      chunks.push(pcm);
    };
    socket.onerror = () => done(new Error('connection failed'));
    socket.onclose = (event) =>
      done(new Error(`closed early (${event.code} ${event.reason})`));
    socket.onopen = () => {
      if (protocol === 'gemini-live')
        send({
          setup: {
            model: `models/${modelId}`,
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                languageCode: language.speechLanguage,
                voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceId } },
              },
            },
            systemInstruction: { parts: [{ text: instructions }] },
          },
        });
      else if (interactions)
        send({
          event_type: 'interaction.create',
          model: modelId,
          store: false,
          // Duplex 1 ignores greet-first instructions too often to rely on.
          system_instruction: `You are recording a short audition for a voice picker. Stay silent until the user speaks. When the user asks you to introduce yourself, reply with only the following ${language.name} sentence, word for word, in a friendly voice at a natural pace, then stop. Do not add, translate or omit anything: ${language.line}`,
          generation_config: {
            thinking_level: 'low',
            speech_config: [
              { voice: voiceId, language: language.speechLanguage },
            ],
          },
        });
      else if (protocol === 'openai-live')
        send({
          type: 'session.start',
          session: {
            model: modelId,
            store: false,
            // gpt-live-1 speaks commentary verbatim; gpt-live-1.1 stays silent
            // on commentary but greets when the instructions ask it to.
            instructions: model.commentary
              ? `Speak the supplied commentary word for word in ${language.name}. Say nothing else.`
              : `${instructions} Say it immediately when the session starts.`,
            input: [],
            delegation: { type: 'client' },
            audio: {
              format: { type: 'audio/pcm', rate: RATE },
              output: { voice: voiceId },
            },
          },
        });
      else
        send({
          type: 'session.update',
          session: {
            type: 'realtime',
            instructions,
            tools: [],
            audio: {
              input: { turn_detection: null },
              output: {
                format: { type: 'audio/pcm', rate: RATE },
                voice: voiceId,
              },
            },
          },
        });
    };
    socket.onmessage = async ({ data }) => {
      try {
        const event = JSON.parse(
          typeof data === 'string' ? data : await new Blob([data]).text(),
        );
        if (debug)
          console.debug(
            JSON.stringify(event, (_key, value) =>
              typeof value === 'string' && value.length > 120
                ? `${value.slice(0, 40)}…`
                : value,
            ).slice(0, 400),
          );
        if (
          event.error ||
          event.type === 'error' ||
          event.event_type === 'error'
        )
          throw new Error(
            `provider error: ${JSON.stringify(event.error ?? event).slice(0, 300)}`,
          );
        if (protocol === 'gemini-live') {
          if (event.setupComplete !== undefined && !started) {
            started = true;
            send(
              modelId.startsWith('gemini-2.5')
                ? {
                    clientContent: {
                      // 2.5 answers a bare line conversationally.
                      turns: [
                        {
                          role: 'user',
                          parts: [
                            {
                              text: `Read this sentence aloud exactly as written, and say nothing else: "${language.line}"`,
                            },
                          ],
                        },
                      ],
                      turnComplete: true,
                    },
                  }
                : { realtimeInput: { text: language.line } },
            );
          }
          const content = event.serverContent;
          for (const part of content?.modelTurn?.parts ?? [])
            if (part.inlineData?.mimeType?.startsWith('audio/pcm'))
              append(part.inlineData.data);
          if (content?.turnComplete) done();
        } else if (interactions) {
          if (event.event_type === 'interaction.created' && !started) {
            started = true;
            // Half a second of silence, the spoken prompt, then silence.
            const input = Buffer.concat([Buffer.alloc(16_000), prompt]);
            let offset = 0;
            silence = setInterval(() => {
              const chunk = Buffer.alloc(640);
              if (offset < input.length)
                input.copy(chunk, 0, offset, offset + 640);
              offset += 640;
              send({
                event_type: 'input.audio.append',
                data: chunk.toString('base64'),
              });
            }, 20);
          }
          if (event.event_type === 'output.audio.append') append(event.data);
        } else if (protocol === 'openai-live') {
          if (event.type === 'session.started' && !started) {
            started = true;
            if (model.commentary)
              send({
                type: 'session.commentary.append',
                delegation_id: null,
                content: language.line,
              });
            const clock = () =>
              send({
                type: 'session.input_audio.append',
                audio: Buffer.alloc(960).toString('base64'),
              });
            clock();
            silence = setInterval(clock, 20);
          }
          if (event.type === 'session.output_audio.delta') append(event.delta);
        } else {
          if (event.type === 'session.updated' && !started) {
            started = true;
            send({
              type: 'response.create',
              response: { output_modalities: ['audio'], instructions },
            });
          }
          if (event.type === 'response.output_audio.delta') append(event.delta);
          if (event.type === 'response.done') {
            if (event.response?.status !== 'completed')
              throw new Error(`response ${event.response?.status}`);
            done();
          }
        }
      } catch (error) {
        done(error);
      }
    };
  });
}

/** Trims silence, normalizes loudness and encodes mono 48 kbps MP3. */
async function encode(pcm) {
  // A seekable output lets ffmpeg write the Xing header browsers use for duration.
  const directory = await mkdtemp(join(tmpdir(), 'voice-preview-'));
  const file = join(directory, 'sample.mp3');
  try {
    await run(
      'ffmpeg',
      [
        ...['-hide_banner', '-loglevel', 'error'],
        ...['-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', 'pipe:0'],
        '-af',
        [
          'silenceremove=start_periods=1:start_threshold=-50dB',
          'areverse',
          'silenceremove=start_periods=1:start_threshold=-50dB',
          'areverse',
          'adelay=120',
          'apad=pad_dur=0.25',
          'loudnorm=I=-16:TP=-1.5:LRA=11',
          `aresample=${RATE}`,
        ].join(','),
        ...['-map_metadata', '-1', '-id3v2_version', '0'],
        ...['-c:a', 'libmp3lame', '-b:a', '48k', '-ac', '1', file],
      ],
      pcm,
    );
    const output = await run('ffprobe', [
      ...['-v', 'error', '-show_entries', 'format=duration'],
      ...['-of', 'default=noprint_wrappers=1:nokey=1', file],
    ]);
    const seconds = Number(output.toString().trim());
    if (!Number.isFinite(seconds)) throw new Error('ffprobe found no duration');
    return {
      mp3: await readFile(file),
      durationMs: Math.round(seconds * 1000),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function transcribe(mp3, locale) {
  const body = new FormData();
  body.set('model', 'gpt-4o-transcribe');
  body.set('language', locale);
  body.set('prompt', 'Klex Bot');
  body.set('file', new Blob([mp3], { type: 'audio/mpeg' }), 'sample.mp3');
  const response = await fetch(
    'https://api.openai.com/v1/audio/transcriptions',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${keys.openai}` },
      body,
    },
  );
  if (!response.ok)
    throw new Error(`transcription failed with HTTP ${response.status}`);
  return (await response.json()).text;
}

function words(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean);
}

/** Tolerates the transcriber merging or misspelling "Klex Bot", not paraphrases. */
function matchesLine(transcript, line) {
  const expected = words(line);
  const actual = words(transcript);
  const table = Array.from({ length: expected.length + 1 }, () =>
    new Array(actual.length + 1).fill(0),
  );
  for (let i = 1; i <= expected.length; i++)
    for (let j = 1; j <= actual.length; j++)
      table[i][j] =
        expected[i - 1] === actual[j - 1]
          ? table[i - 1][j - 1] + 1
          : Math.max(table[i - 1][j], table[i][j - 1]);
  return (
    table[expected.length][actual.length] >= expected.length - 2 &&
    actual.length <= expected.length + 2
  );
}

function run(command, args, input) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolveRun(Buffer.concat(stdout))
        : reject(
            new Error(
              `${command} exited ${code}: ${Buffer.concat(stderr).toString().slice(0, 300)}`,
            ),
          ),
    );
    child.stdin.end(input ?? null);
  });
}
