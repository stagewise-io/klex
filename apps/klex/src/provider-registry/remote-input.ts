import type {
  LanguageModelV4,
  LanguageModelV4FilePart,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';
import type { ToolResultPart } from 'ai';

import type { ModelInputCapabilities, ProviderType } from '@/config';

import { googleInputSchema } from './google-input-schema';

export const REMOTE_INPUT_UNAVAILABLE =
  'Remote media unavailable or unsupported.';

export const REMOTE_INPUT_REJECTED =
  'Remote media could not be fetched by the model provider.';

/** JSON-safe tool output. URLs are private content, never diagnostic text. */
export type RemoteInputResult =
  | {
      type: 'error-text';
      value: typeof REMOTE_INPUT_UNAVAILABLE | typeof REMOTE_INPUT_REJECTED;
    }
  | {
      type: 'content';
      value: [
        { type: 'file'; mediaType: string; data: { type: 'url'; url: string } },
      ];
    };

export const remoteInputUnavailable = (): RemoteInputResult => ({
  type: 'error-text',
  value: REMOTE_INPUT_UNAVAILABLE,
});

/** The provider rejected a request carrying this media; it is no longer sent. */
export const remoteInputRejected = (): RemoteInputResult => ({
  type: 'error-text',
  value: REMOTE_INPUT_REJECTED,
});

const extensionMediaTypes = new Map([
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['pdf', 'application/pdf'],
  ['mp3', 'audio/mpeg'],
  ['wav', 'audio/wav'],
  ['ogg', 'audio/ogg'],
  ['flac', 'audio/flac'],
  ['m4a', 'audio/mp4'],
  ['aac', 'audio/aac'],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['mpeg', 'video/mpeg'],
  ['mpg', 'video/mpeg'],
  ['m4v', 'video/mp4'],
  ['avi', 'video/avi'],
  ['flv', 'video/x-flv'],
  ['wmv', 'video/wmv'],
  ['3gp', 'video/3gpp'],
  ['bmp', 'image/bmp'],
]);

/**
 * Common non-canonical names for types that providers declare under another
 * name. Tried only when the original type matches no provider rule.
 */
const mediaTypeAliases = new Map([
  ['video/x-msvideo', 'video/avi'],
  ['video/msvideo', 'video/avi'],
  ['video/x-ms-wmv', 'video/wmv'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/wave', 'audio/wav'],
  ['audio/mp3', 'audio/mpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/pjpeg', 'image/jpeg'],
]);

function candidateMediaTypes(mediaType: string): string[] {
  const alias = mediaTypeAliases.get(mediaType);
  return alias && alias !== mediaType ? [mediaType, alias] : [mediaType];
}

function inferMediaType(url: URL): string | undefined {
  // pathname excludes query/fragment. Inspect only the final filename, without
  // percent-decoding or treating a bare dotfile as an extension.
  const filename = url.pathname.split('/').at(-1) ?? '';
  const dot = filename.lastIndexOf('.');
  return dot > 0
    ? extensionMediaTypes.get(filename.slice(dot + 1).toLowerCase())
    : undefined;
}

/**
 * Pure capability check: no HEAD, fetch, inference request, or byte inspection.
 *
 * The provider adapter's `supportedUrls` is the source of truth for accepted
 * media types, and must stay a hard gate: URLs it doesn't match would be
 * downloaded inside Klex by the AI SDK. Klex only infers a type from the file
 * extension when none is given, and falls back to a canonical alias when the
 * original type matches no provider rule. The first matching type is sent.
 */
export async function prepareRemoteInput(
  model: LanguageModelV4,
  capabilities: ModelInputCapabilities,
  input: { url: string; mediaType?: string },
): Promise<RemoteInputResult> {
  try {
    const url = new URL(input.url);
    const mediaType =
      input.mediaType === undefined
        ? inferMediaType(url)
        : input.mediaType.toLowerCase();
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      !/^https?:\/\//i.test(input.url) ||
      /[\s\\]/.test(input.url) ||
      url.username ||
      url.password ||
      input.url !== input.url.trim() ||
      !mediaType ||
      !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(
        mediaType,
      )
    ) {
      return remoteInputUnavailable();
    }
    const supportedUrls = await model.supportedUrls;
    const accepted = candidateMediaTypes(mediaType).find((candidate) => {
      const family = candidate.split('/')[0];
      if (family === 'image' || family === 'audio') {
        const capability = capabilities[family];
        if (
          !capability ||
          (capability.mediaTypes && !capability.mediaTypes.includes(candidate))
        ) {
          return false;
        }
      }
      return Object.entries(supportedUrls).some(
        ([type, patterns]) =>
          (type === '*' ||
            type === '*/*' ||
            type === candidate ||
            type === `${family}/*`) &&
          patterns.some((pattern) =>
            new RegExp(pattern.source, pattern.flags).test(
              url.href.toLowerCase(),
            ),
          ),
      );
    });
    if (!accepted) return remoteInputUnavailable();
    return {
      type: 'content',
      value: [
        {
          type: 'file',
          mediaType: accepted,
          data: { type: 'url', url: url.href },
        },
      ],
    };
  } catch {
    return remoteInputUnavailable();
  }
}

export function remoteInputModelOutput(
  result: RemoteInputResult,
): ToolResultPart['output'] {
  if (result.type === 'error-text') return result;
  const file = result.value[0];
  return {
    type: 'content',
    value: [{ ...file, data: { type: 'url', url: new URL(file.data.url) } }],
  };
}

function containsSchemaRef(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsSchemaRef);
  return Object.entries(value).some(
    ([key, nested]) => key === '$ref' || containsSchemaRef(nested),
  );
}

/**
 * Google only accepts inline bytes inside functionResponse. Carry remote files
 * as adjacent native user input instead, keeping the tool result paired with its
 * call. Other adapters already map supported tool URLs natively (Responses,
 * Anthropic), or declare no supported HTTP URLs (compatible chat, Bedrock).
 * JSON containing $ref is sent as text: Google can interpret literal response
 * keys as schema references. Preserve the complete JSON as inert model input.
 */
export function withRemoteInputMapping(
  model: LanguageModelV4,
  type: ProviderType,
): LanguageModelV4 {
  if (isChatCompletionsAdapter(model)) return withToolImagesAsUserInput(model);
  if (!['google-gemini', 'google-generative', 'google-vertex'].includes(type))
    return model;
  const map = (prompt: LanguageModelV4Prompt): LanguageModelV4Prompt =>
    prompt.flatMap((message): LanguageModelV4Prompt => {
      if (message.role !== 'tool') return [message];
      const files: LanguageModelV4FilePart[] = [];
      const content = message.content.map((part) => {
        if (part.type !== 'tool-result') return part;
        const output = part.output;
        if (
          (output.type === 'json' || output.type === 'error-json') &&
          containsSchemaRef(output.value)
        ) {
          return {
            ...part,
            output: {
              ...output,
              type:
                output.type === 'json'
                  ? ('text' as const)
                  : ('error-text' as const),
              value: JSON.stringify(output.value),
            },
          };
        }
        if (part.output.type !== 'content') return part;
        const value = part.output.value.filter((item) => {
          if (item.type !== 'file' || item.data.type !== 'url') return true;
          files.push(item);
          return false;
        });
        return {
          ...part,
          output: {
            type: 'content' as const,
            value: value.length
              ? value
              : [{ type: 'text' as const, text: 'Remote media supplied.' }],
          },
        };
      });
      return [
        { ...message, content },
        ...(files.length ? [{ role: 'user' as const, content: files }] : []),
      ];
    });
  return {
    specificationVersion: 'v4',
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls;
    },
    doGenerate: (options) =>
      model.doGenerate({
        ...options,
        tools: options.tools?.map((tool) =>
          tool.type === 'function'
            ? { ...tool, inputSchema: googleInputSchema(tool.inputSchema) }
            : tool,
        ),
        prompt: map(options.prompt),
      }),
    doStream: (options) =>
      model.doStream({
        ...options,
        tools: options.tools?.map((tool) =>
          tool.type === 'function'
            ? { ...tool, inputSchema: googleInputSchema(tool.inputSchema) }
            : tool,
        ),
        prompt: map(options.prompt),
      }),
  };
}

/** OpenAI and OpenAI-compatible Chat Completions; Vertex Gemini is not one. */
function isChatCompletionsAdapter(model: LanguageModelV4): boolean {
  const provider = model.provider ?? '';
  return provider.endsWith('.chat') && !provider.startsWith('google.');
}

export const TOOL_IMAGE_MOVED = 'Image attached in the next user message.';
const TOOL_IMAGES_INTRO = 'Images returned by the preceding tool results:';

/**
 * Chat Completions tool messages carry only text, so the compatible adapters
 * serialize tool-result images into the tool message as base64 JSON, which
 * the model cannot see and which can exceed the context window. Send them as
 * adjacent native user images instead, keeping each tool result paired with
 * its call.
 */
function withToolImagesAsUserInput(model: LanguageModelV4): LanguageModelV4 {
  // Tool messages answering one assistant turn must stay contiguous, so the
  // images follow the last of them.
  const map = (prompt: LanguageModelV4Prompt): LanguageModelV4Prompt => {
    const mapped: LanguageModelV4Prompt = [];
    let files: LanguageModelV4FilePart[] = [];
    const flush = () => {
      if (files.length === 0) return;
      mapped.push({
        role: 'user',
        content: [{ type: 'text', text: TOOL_IMAGES_INTRO }, ...files],
      });
      files = [];
    };
    for (const message of prompt) {
      if (message.role !== 'tool') {
        flush();
        mapped.push(message);
        continue;
      }
      const content = message.content.map((part) => {
        if (part.type !== 'tool-result' || part.output.type !== 'content')
          return part;
        let moved = false;
        const value = part.output.value.map((item) => {
          if (
            item.type !== 'file' ||
            item.data.type !== 'data' ||
            !item.mediaType.startsWith('image/')
          )
            return item;
          files.push(item);
          moved = true;
          return { type: 'text' as const, text: TOOL_IMAGE_MOVED };
        });
        return moved
          ? { ...part, output: { type: 'content' as const, value } }
          : part;
      });
      mapped.push({ ...message, content });
    }
    flush();
    return mapped;
  };
  return {
    specificationVersion: 'v4',
    provider: model.provider,
    modelId: model.modelId,
    get supportedUrls() {
      return model.supportedUrls;
    },
    doGenerate: (options) =>
      model.doGenerate({ ...options, prompt: map(options.prompt) }),
    doStream: (options) =>
      model.doStream({ ...options, prompt: map(options.prompt) }),
  };
}
