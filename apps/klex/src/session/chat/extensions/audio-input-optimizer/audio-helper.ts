import type { FilePart, ModelMessage, TextPart } from 'ai';

import type { ModelSelectionEntry } from '@/config';
import { extractToolResultText } from '@/shared-utilities';

import type { AdaptationModel } from '../content-adaptation/file-adaptation';
import type { ExtensionDeps } from '../extension-api';
import {
  CHUNK_DURATION_SECONDS,
  cache,
  descriptionCache,
  type EffectiveAudio,
  extractAudioBuffer,
  formatAudioTimestamp,
  inflightDescriptions,
  optimizeAudioChunks,
  probeAudio,
  resolveEffectiveAudio,
  runOptimization,
} from './audio-processing';

export const LISTEN_AUDIO_TOOL_NAME = 'listenAudio';
export const MAX_CONCURRENT_AUDIO_CHUNKS = 3;

export const UNSUPPORTED_AUDIO_TEXT =
  "Can't hear this audio. Audio input isn't supported.";

/**
 * Resolves the configured audio-vision helper models, filtering to only
 * those whose metadata confirms audio input capability. Models that fail
 * to resolve (e.g. broken provider references) are silently excluded.
 */
export function resolveAudioModels(
  deps: Pick<ExtensionDeps, 'config' | 'modelResolver'>,
  fallbackModel?: AdaptationModel,
): readonly ModelSelectionEntry[] {
  const entries = deps.config.getModelSelection('audioListening');
  const helpers = entries.filter((entry) => {
    try {
      const info = deps.modelResolver.resolveModelInfo(entry);
      return info.inputCapabilities?.audio !== undefined;
    } catch {
      return false;
    }
  });
  if (
    fallbackModel?.reference &&
    resolveEffectiveAudio(fallbackModel.inputCapabilities).supports &&
    !helpers.some((entry) => entry.modelId === fallbackModel.modelId)
  ) {
    helpers.push(fallbackModel.reference);
  }
  return helpers;
}

/**
 * Optimizes an audio part for the first configured audio helper
 * model's input capabilities. Uses the same optimization pipeline
 * as the main audio processing path (format conversion, size
 * reduction). Failed optimization skips the candidate rather than sending
 * audio that may violate its limits. References remain provider-managed.
 */
export async function optimizeForAudioHelper(
  deps: ExtensionDeps,
  part: FilePart,
  buffer: Buffer | null,
  audioModelIds: readonly ModelSelectionEntry[],
  audioHash: string | null,
): Promise<FilePart | null> {
  if (buffer === null || !audioHash) return part;
  if (audioModelIds.length === 0) return part;

  const firstEntry = audioModelIds[0];
  if (!firstEntry) return part;
  const audioModelId = firstEntry.modelId;
  let settings: EffectiveAudio;
  try {
    const info = deps.modelResolver.resolveModelInfo(firstEntry);
    settings = resolveEffectiveAudio(info.inputCapabilities);
  } catch {
    return null;
  }

  if (!settings.supports) return null;

  const cacheKey = `${audioHash}:${firstEntry.providerId}:${audioModelId}:${JSON.stringify(settings)}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined && cached.type !== 'text') return cached;

  try {
    const filePart = await runOptimization(buffer, part, settings);
    cache.set(cacheKey, filePart);
    return filePart;
  } catch (error) {
    deps.logger.error({ error }, 'Failed to optimize audio for audio model');
    return null;
  }
}

/**
 * Calls an audio-capable model to produce a textual description of
 * the audio. Falls back to chat models with audio capability if all
 * audio-vision models fail. Returns null if all attempts fail. General
 * descriptions (no lookFor) are cached by audio hash so they are not
 * regenerated on every step. Targeted descriptions (with lookFor) are
 * not cached — their results live in the chat history as tool results.
 */
export async function describeAudio(
  deps: ExtensionDeps,
  audioPart: FilePart,
  audioModelIds: readonly ModelSelectionEntry[],
  buffer: Buffer | null,
  audioHash: string | null,
  lookFor: string | undefined,
  systemPrompt: string,
  timeRange?: { startSeconds?: number; endSeconds?: number },
): Promise<string | null> {
  // Only deduplicate general descriptions (no lookFor). Targeted
  // descriptions from the listenAudio tool are not cached here — their
  // results live in the chat history as tool results.
  if (
    audioHash &&
    !lookFor &&
    !timeRange?.startSeconds &&
    !timeRange?.endSeconds
  ) {
    const cached = descriptionCache.get(audioHash);
    if (cached !== undefined) return cached;

    const inflight = inflightDescriptions.get(audioHash);
    if (inflight) return inflight;
  }

  const promise = runDescribeAudio(
    deps,
    audioPart,
    audioModelIds,
    buffer,
    audioHash,
    lookFor,
    systemPrompt,
    timeRange,
  );

  if (
    audioHash &&
    !lookFor &&
    !timeRange?.startSeconds &&
    !timeRange?.endSeconds
  ) {
    inflightDescriptions.set(audioHash, promise);
    void promise.then(
      () => inflightDescriptions.delete(audioHash),
      () => inflightDescriptions.delete(audioHash),
    );
  }

  return promise;
}

async function runDescribeAudio(
  deps: ExtensionDeps,
  audioPart: FilePart,
  audioModelIds: readonly ModelSelectionEntry[],
  buffer: Buffer | null,
  audioHash: string | null,
  lookFor: string | undefined,
  systemPrompt: string,
  timeRange?: { startSeconds?: number; endSeconds?: number },
): Promise<string | null> {
  const chatEntries = deps.config.getModelSelection('chat').filter((entry) => {
    try {
      return (
        deps.modelResolver.resolveModelInfo(entry).inputCapabilities?.audio !==
        undefined
      );
    } catch {
      return false;
    }
  });
  // Re-project from the original for every helper candidate, including chat fallback.
  const helpers = [...audioModelIds, ...chatEntries].filter(
    (entry, index, entries) =>
      entries.findIndex(
        (candidate) => JSON.stringify(candidate) === JSON.stringify(entry),
      ) === index,
  );
  for (const entry of helpers) {
    try {
      const settings = resolveEffectiveAudio(
        deps.modelResolver.resolveModelInfo(entry).inputCapabilities,
      );
      if (!settings.supports) continue;
      const optimizationKey = audioHash
        ? `${audioHash}:${entry.providerId}:${entry.modelId}:${JSON.stringify(settings)}`
        : null;
      const duration = buffer !== null ? await probeAudio(buffer) : undefined;
      const cached =
        optimizationKey &&
        !timeRange &&
        duration !== undefined &&
        duration <= Math.min(CHUNK_DURATION_SECONDS, settings.maxLengthSeconds)
          ? cache.get(optimizationKey)
          : undefined;
      const chunks =
        cached?.type === 'file'
          ? [
              {
                part: cached,
                startSeconds: 0,
                endSeconds: 0,
                totalDurationSeconds: 0,
              },
            ]
          : buffer !== null
            ? await optimizeAudioChunks(buffer, audioPart, settings, {
                preProbedDuration: duration,
                startSeconds: timeRange?.startSeconds,
                endSeconds: timeRange?.endSeconds,
              })
            : [
                {
                  part: audioPart,
                  startSeconds: 0,
                  endSeconds: 0,
                  totalDurationSeconds: 0,
                },
              ];
      const singleChunk = chunks.length === 1 ? chunks[0] : undefined;
      if (optimizationKey && singleChunk && buffer !== null && !timeRange)
        cache.set(optimizationKey, singleChunk.part);
      const descriptions: string[] = new Array(chunks.length);
      const showRange =
        chunks.length > 1 ||
        timeRange?.startSeconds !== undefined ||
        timeRange?.endSeconds !== undefined;
      let nextIndex = 0;
      let failed = false;
      let aborted = false;
      const worker = async () => {
        while (!failed && nextIndex < chunks.length) {
          const index = nextIndex++;
          const chunk = chunks[index];
          if (!chunk) return;
          try {
            const range = `${formatAudioTimestamp(chunk.startSeconds)}–${formatAudioTimestamp(chunk.endSeconds)}`;
            const userContent: Array<FilePart | TextPart> = [chunk.part];
            const prompt = lookFor ? `Specifically listen for: ${lookFor}` : '';
            if (showRange || prompt)
              userContent.push({
                type: 'text',
                text: showRange
                  ? `${prompt}\n\n[Audio segment ${range} of ${formatAudioTimestamp(chunk.totalDurationSeconds)} total]`
                  : prompt,
              });
            const result = await deps.generateText({
              modelIds: [entry],
              system: systemPrompt,
              messages: [{ role: 'user', content: userContent }],
            });
            if (!result.success) {
              if (result.failureReason === 'aborted') aborted = true;
              throw new Error(`Audio helper failed: ${result.failureReason}`);
            }
            descriptions[index] = showRange
              ? `[${range}]\n${result.text}`
              : result.text;
          } catch (error) {
            failed = true;
            throw error;
          }
        }
      };
      const results = await Promise.allSettled(
        Array.from(
          { length: Math.min(MAX_CONCURRENT_AUDIO_CHUNKS, chunks.length) },
          worker,
        ),
      );
      if (aborted) return null;
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      const description = descriptions.join('\n\n');
      if (
        audioHash &&
        !lookFor &&
        !timeRange?.startSeconds &&
        !timeRange?.endSeconds
      )
        descriptionCache.set(audioHash, description);
      return description;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'Invalid audio time range'
      ) {
        throw error;
      }
      deps.logger.warn(
        { error, modelId: entry.modelId },
        'Failed to describe audio; trying next helper',
      );
    }
  }
  return null;
}

/**
 * Strips listenAudio tool-call and tool-result parts from the history.
 * Tool results are inlined as text into the assistant message where the
 * tool-call originated, and the corresponding tool-result parts are
 * removed from tool messages. Tool messages that become empty are
 * dropped entirely. This prevents a model that doesn't have the
 * listenAudio tool from seeing calls to an unknown tool (e.g. after a
 * model fallback to an audio-capable model).
 */
export function stripListenAudioFromHistory(
  history: ModelMessage[],
): ModelMessage[] {
  // Collect listenAudio tool results by toolCallId so we can inline them
  // into the assistant messages where the tool-calls originated.
  const listenAudioResults = new Map<string, string>();
  for (const msg of history) {
    if (msg.role === 'tool' && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          part.type === 'tool-result' &&
          part.toolName === LISTEN_AUDIO_TOOL_NAME
        ) {
          listenAudioResults.set(part.toolCallId, extractToolResultText(part));
        }
      }
    }
  }

  if (listenAudioResults.size === 0) return history;

  return history
    .map((msg): ModelMessage | null => {
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        const content = msg.content.map((part) => {
          if (
            part.type === 'tool-call' &&
            part.toolName === LISTEN_AUDIO_TOOL_NAME
          ) {
            const resultText = listenAudioResults.get(part.toolCallId) ?? '';
            return {
              type: 'text' as const,
              text: `[listenAudio result: ${resultText}]`,
            } satisfies TextPart;
          }
          return part;
        });
        return { ...msg, content };
      }

      if (msg.role === 'tool' && Array.isArray(msg.content)) {
        const content = msg.content.filter(
          (part) =>
            part.type !== 'tool-result' ||
            part.toolName !== LISTEN_AUDIO_TOOL_NAME,
        );
        if (content.length === 0) {
          // All results were listenAudio — already inlined into the
          // preceding assistant message. Drop this empty tool message.
          return null;
        }
        return { ...msg, content };
      }

      return msg;
    })
    .filter((msg): msg is ModelMessage => msg !== null);
}

// Re-export for use by the main module
export { extractAudioBuffer };
