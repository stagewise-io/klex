import { createHash } from 'node:crypto';

import type { FilePart, ImagePart, ModelMessage, TextPart } from 'ai';

import { field, renderDataBlock } from '@/session/chat/utils/history-view';
import { describeMediaContent } from '@/shared-utilities/tool-result';

import {
  describeAudio,
  resolveAudioModels,
  UNSUPPORTED_AUDIO_TEXT,
} from '../audio-input-optimizer/audio-helper';
import {
  CHUNK_DURATION_SECONDS,
  cache,
  extractAudioBuffer,
  type ProcessedPart,
  probeAudio,
  resolveEffectiveAudio,
  runOptimization,
} from '../audio-input-optimizer/audio-processing';
import audioSystemPrompt from '../audio-input-optimizer/audio-system-prompt.md';
import type { ExtensionDeps } from '../extension-api';
import {
  canDecodeImage,
  extractImageBuffer,
  runOptimization as optimizeImage,
  resolveEffectiveVision,
} from '../image-input-optimizer/image-processing';
import {
  describeImage,
  resolveVisionModels,
  UNSUPPORTED_IMAGE_TEXT,
} from '../image-input-optimizer/vision-helper';
import visionSystemPrompt from '../image-input-optimizer/vision-system-prompt.md';
import {
  type AdaptationModel,
  adaptFilePart,
  adaptRemoteMedia,
  normalizeMediaType,
} from './file-adaptation';
import { projectToolMedia } from './media-projection';

/** Media-only projections can use this entry point without interactive tool policy. */
export async function adaptContent(
  history: readonly ModelMessage[],
  deps: ExtensionDeps,
  model: AdaptationModel,
): Promise<ModelMessage[]> {
  let aborted = false;
  const trackedDeps: ExtensionDeps = {
    ...deps,
    generateText: async (args) => {
      if (aborted) return { success: false, failureReason: 'aborted' };
      const result = await deps.generateText(args);
      if (!result.success && result.failureReason === 'aborted') aborted = true;
      return result;
    },
  };
  const audio = await adaptAudioContent(
    history,
    trackedDeps,
    model,
    undefined,
    true,
    true,
  );
  if (aborted)
    throw new Error('Media adaptation aborted', { cause: 'aborted' });
  return Promise.all(
    audio.map(async (message) => {
      if (message.role !== 'user' || !Array.isArray(message.content))
        return message;
      const content = await Promise.all(
        message.content.map(async (part) => {
          // A checkpoint must not discard audio that no candidate could hear.
          // Interactive callers use adaptAudioContent and can retry via their tool.
          if (part.type === 'text' && part.text === UNSUPPORTED_AUDIO_TEXT) {
            if (aborted)
              throw new Error('Media adaptation aborted', { cause: 'aborted' });
            throw new Error('Audio could not be adapted for compaction');
          }
          if (part.type !== 'image' && part.type !== 'file') return part;
          if (part.type === 'file' && part.mediaType.startsWith('audio/'))
            return part;
          if (part.type === 'file' && !part.mediaType.startsWith('image/')) {
            return { type: 'text' as const, text: describeMediaContent(part) };
          }
          const adapted = await adaptImagePart(part, trackedDeps, model);
          if (aborted)
            throw new Error('Media adaptation aborted', { cause: 'aborted' });
          if (
            adapted.type === 'text' &&
            adapted.text === UNSUPPORTED_IMAGE_TEXT
          )
            throw new Error('Image could not be adapted for compaction');
          return adapted;
        }),
      );
      return { ...message, content };
    }),
  );
}

async function adaptImagePart(
  part: FilePart | ImagePart,
  deps: ExtensionDeps,
  model: AdaptationModel,
): Promise<FilePart | ImagePart | TextPart> {
  const settings = resolveEffectiveVision(model.inputCapabilities);
  const buffer = extractImageBuffer(part);
  if (settings.supports) {
    if (!buffer)
      return (
        (await adaptRemoteMedia(part, deps, model, 'image')) ?? {
          type: 'text',
          text: UNSUPPORTED_IMAGE_TEXT,
        }
      );
    try {
      return await optimizeImage(buffer, part, settings);
    } catch (error) {
      deps.logger.warn({ error }, 'Could not adapt image');
    }
    if (!(await canDecodeImage(buffer))) {
      // The local decoder can be stricter than the provider (e.g. libheif limits).
      const mediaType = part.mediaType && normalizeMediaType(part.mediaType);
      const maxBytes = model.inputCapabilities?.image?.maxBytes;
      if (
        mediaType &&
        settings.supportedMediaTypes.includes(mediaType) &&
        (maxBytes === undefined || buffer.length <= maxBytes)
      )
        return part;
      return undecodableImageNote(part);
    }
  } else {
    const hash = buffer
      ? createHash('sha1').update(buffer).digest('hex').slice(0, 16)
      : null;
    const helpers = resolveVisionModels(deps);
    const description = helpers.length
      ? await describeImage(
          deps,
          part,
          helpers,
          buffer,
          hash,
          undefined,
          visionSystemPrompt,
        )
      : null;
    if (description !== null)
      return {
        type: 'text',
        text: renderDataBlock({
          type: 'derived-content',
          fields: [
            field('source', 'image', 'trusted'),
            field('kind', 'description', 'trusted'),
            field('content', description),
          ],
        }),
      };
    if (buffer && !(await canDecodeImage(buffer)))
      return undecodableImageNote(part);
  }
  return { type: 'text', text: UNSUPPORTED_IMAGE_TEXT };
}

// Failing the candidate here would block every later compaction attempt too.
function undecodableImageNote(part: FilePart | ImagePart): TextPart {
  return {
    type: 'text',
    text: `${describeMediaContent(part)} The image data could not be decoded, so no model can view it.`,
  };
}

/** A target projection. Neither source parts nor canonical history are modified. */
export async function adaptAudioPart(
  deps: ExtensionDeps,
  part: FilePart,
  model: AdaptationModel,
  describeReferences = true,
): Promise<ProcessedPart> {
  const settings = resolveEffectiveAudio(model.inputCapabilities);
  const buffer = extractAudioBuffer(part);
  const hash = buffer
    ? createHash('sha1').update(buffer).digest('hex').slice(0, 16)
    : null;
  let durationSeconds: number | undefined;
  if (settings.supports && buffer !== null) {
    try {
      durationSeconds = await probeAudio(buffer);
    } catch (error) {
      deps.logger.warn({ error }, 'Could not probe audio');
      return { type: 'text', text: UNSUPPORTED_AUDIO_TEXT };
    }
  }
  if (
    !settings.supports ||
    (durationSeconds !== undefined &&
      durationSeconds >
        Math.min(CHUNK_DURATION_SECONDS, settings.maxLengthSeconds))
  ) {
    if (!buffer && !describeReferences)
      return { type: 'text', text: UNSUPPORTED_AUDIO_TEXT };
    const helpers = resolveAudioModels(deps, model);
    const description =
      helpers.length > 0
        ? await describeAudio(
            deps,
            part,
            helpers,
            buffer,
            hash,
            undefined,
            audioSystemPrompt,
          )
        : null;
    if (description !== null)
      return {
        type: 'text',
        text: renderDataBlock({
          type: 'derived-content',
          fields: [
            field('source', 'audio', 'trusted'),
            field('kind', 'transcription-description', 'trusted'),
            field('content', description),
          ],
        }),
      };
    return { type: 'text', text: UNSUPPORTED_AUDIO_TEXT };
  }
  if (buffer === null)
    return (
      ((await adaptRemoteMedia(
        part,
        deps,
        model,
        'audio',
      )) as FilePart | null) ?? { type: 'text', text: UNSUPPORTED_AUDIO_TEXT }
    );
  // Include capabilities: a provider override can change limits for the same model ID.
  const key = `${hash}:${model.modelId}:${JSON.stringify(settings)}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  try {
    const optimized = await runOptimization(
      buffer,
      part,
      settings,
      durationSeconds,
    );
    cache.set(key, optimized);
    return optimized;
  } catch (error) {
    deps.logger.error({ error }, 'Failed to process audio');
    const fallback: TextPart = { type: 'text', text: UNSUPPORTED_AUDIO_TEXT };
    cache.set(key, fallback);
    return fallback;
  }
}

/** Shared traversal; callers own tool registration and any interactive hints. */
export async function adaptAudioContent(
  history: readonly ModelMessage[],
  deps: ExtensionDeps,
  model: AdaptationModel,
  decorate?: (
    original: FilePart,
    adapted: ProcessedPart,
    id: string,
  ) => ProcessedPart,
  describeReferences = true,
  compaction = false,
): Promise<ModelMessage[]> {
  const process = async (part: FilePart, id: string) => {
    const adapted = await adaptAudioPart(deps, part, model, describeReferences);
    return decorate ? decorate(part, adapted, id) : adapted;
  };
  return Promise.all(
    history.map(async (message, messageIndex) => {
      if (!Array.isArray(message.content)) return message;

      // User messages: process FilePart with audio media types
      if (message.role === 'user') {
        const content = await Promise.all(
          message.content.map(async (part, partIndex) => {
            if (part.type === 'file')
              part = { ...part, mediaType: normalizeMediaType(part.mediaType) };
            if (
              part.type === 'file' &&
              !part.mediaType.startsWith('image') &&
              !part.mediaType.startsWith('audio')
            )
              return adaptFilePart(part, message.role, deps, model, compaction);
            if (part.type === 'file' && part.mediaType.startsWith('audio')) {
              return process(part, `${messageIndex}-${partIndex}`);
            }
            return part;
          }),
        );
        return { ...message, content };
      }

      // Assistant messages: process FilePart with audio media types
      if (message.role === 'assistant') {
        const content = await Promise.all(
          message.content.map(async (part, partIndex) => {
            if (part.type === 'file')
              part = { ...part, mediaType: normalizeMediaType(part.mediaType) };
            if (
              part.type === 'file' &&
              !part.mediaType.startsWith('image') &&
              !part.mediaType.startsWith('audio')
            )
              return adaptFilePart(part, message.role, deps, model, compaction);
            if (part.type === 'file' && part.mediaType.startsWith('audio')) {
              return process(
                part,
                `${messageIndex}-${partIndex}`,
              ) as unknown as typeof part;
            }
            return part;
          }),
        );
        return { ...message, content };
      }

      // Tool messages: process audio file items inside tool-result outputs
      if (message.role === 'tool') {
        const content = await Promise.all(
          message.content.map(async (part, partIndex) => {
            if (
              part.type !== 'tool-result' ||
              part.toolName === 'readAttachment'
            )
              return part;
            const output = part.output;
            if (
              !output ||
              typeof output !== 'object' ||
              output.type !== 'content' ||
              !Array.isArray(output.value)
            ) {
              return part;
            }
            const newValue = await Promise.all(
              output.value.map(async (item, valueIndex) => {
                const audio = projectToolMedia(item, true);
                if (audio?.type === 'file') {
                  audio.mediaType = normalizeMediaType(audio.mediaType);
                  if (
                    !audio.mediaType.startsWith('image') &&
                    !audio.mediaType.startsWith('audio')
                  ) {
                    const adapted = await adaptFilePart(
                      audio,
                      'tool',
                      deps,
                      model,
                      compaction,
                    );
                    return adapted.type === 'text'
                      ? adapted
                      : { ...item, mediaType: adapted.mediaType };
                  }
                }
                if (
                  audio?.type !== 'file' ||
                  !audio.mediaType.startsWith('audio/')
                )
                  return item;
                const adapted = await process(
                  audio,
                  `${messageIndex}-${partIndex}-${valueIndex}`,
                );
                if (adapted.type === 'text') return adapted;
                if (item.type === 'file')
                  return adapted as unknown as typeof item;
                const buffer = extractAudioBuffer(adapted);
                return buffer
                  ? {
                      type: 'file-data' as const,
                      mediaType: adapted.mediaType,
                      data: buffer.toString('base64'),
                    }
                  : { ...item, mediaType: adapted.mediaType };
              }),
            );
            return {
              ...part,
              output: { ...output, value: newValue } as typeof output,
            };
          }),
        );
        return { ...message, content };
      }

      return message;
    }),
  );
}
