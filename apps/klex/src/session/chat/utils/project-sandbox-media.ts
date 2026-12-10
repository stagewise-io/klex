import type { JSONValue, ModelMessage, ToolResultPart } from 'ai';

export const SANDBOX_TOOL_NAME = 'runInSandbox';
/** Bounds model input per sandbox result; extra images stay as JSON text. */
export const MAX_PROJECTED_SANDBOX_IMAGES = 8;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

type ContentOutputItem = Extract<
  ToolResultPart['output'],
  { type: 'content' }
>['value'][number];

/**
 * Bounds the sandbox images one request replays from history. Providers
 * restrict many-image requests (Bedrock takes 20 images, Anthropic limits each
 * to 2000 px above 20), so older payloads are dropped, newest kept.
 */
export const MAX_HISTORY_SANDBOX_IMAGES = 16;

interface Projection {
  value: JSONValue;
  images: Array<{ mediaType: string; data: string }>;
  /** Images already attached by earlier values of the same result. */
  offset: number;
  /** Images this result may attach; at most {@link MAX_PROJECTED_SANDBOX_IMAGES}. */
  limit: number;
  /** Images over `limit` whose payload was dropped. */
  dropped: number;
}

export const OMITTED_ATTACHMENT = 'omitted: older image no longer attached';

export interface SandboxOutputSize {
  /** UTF-8 bytes of the JSON text sent to the model, without image payloads. */
  textBytes: number;
  /** Base64 characters of the payloads attached as native images. */
  imageBytes: number;
  images: number;
}

/**
 * Measures `value` as {@link projectSandboxToolMedia} sends it. Pass the
 * number of images earlier emissions of the same result already attach.
 */
export function measureSandboxOutput(
  value: JSONValue,
  projectedImages = 0,
): SandboxOutputSize {
  const projection: Projection = {
    value: null,
    images: [],
    offset: projectedImages,
    limit: MAX_PROJECTED_SANDBOX_IMAGES,
    dropped: 0,
  };
  projection.value = project(value, projection);
  return {
    textBytes: Buffer.byteLength(JSON.stringify(projection.value), 'utf8'),
    imageBytes: projection.images.reduce(
      (total, image) => total + image.data.length,
      0,
    ),
    images: projection.images.length,
  };
}

/**
 * Projects MCP image content returned through `runInSandbox` into native image
 * parts. The sandbox only emits JSON, so an MCP `CallToolResult` with an image
 * would otherwise reach the model as base64 text. Each projected payload is
 * replaced in the JSON by a reference to the attached image.
 */
export function projectSandboxToolMedia(
  messages: ModelMessage[],
): ModelMessage[] {
  let remaining = MAX_HISTORY_SANDBOX_IMAGES;
  return messages
    .toReversed()
    .map((message) => {
      if (message.role !== 'tool') return message;
      let changed = false;
      const content = message.content.toReversed().map((part) => {
        if (
          part.type !== 'tool-result' ||
          part.toolName !== SANDBOX_TOOL_NAME ||
          part.output.type !== 'json'
        )
          return part;
        const projection: Projection = {
          value: null,
          images: [],
          offset: 0,
          limit: Math.min(MAX_PROJECTED_SANDBOX_IMAGES, remaining),
          dropped: 0,
        };
        projection.value = project(part.output.value, projection);
        remaining -= projection.images.length;
        if (projection.images.length === 0 && projection.dropped === 0)
          return part;
        changed = true;
        return { ...part, output: projectedOutput(projection) };
      });
      return changed ? { ...message, content: content.toReversed() } : message;
    })
    .toReversed();
}

function projectedOutput(projection: Projection): ToolResultPart['output'] {
  if (projection.images.length === 0)
    return { type: 'json', value: projection.value };
  const value: ContentOutputItem[] = [
    {
      type: 'text',
      text: `${JSON.stringify(projection.value)}\n\nImages referenced by "attachment" follow in order.`,
    },
  ];
  projection.images.forEach((image, index) => {
    value.push({ type: 'text', text: `Attachment ${index + 1}:` });
    value.push({
      type: 'file',
      mediaType: image.mediaType,
      data: { type: 'data', data: image.data },
    });
  });
  return { type: 'content', value };
}

type JsonObject = { [key: string]: JSONValue | undefined };

function isJsonObject(value: JSONValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function project(value: JSONValue, projection: Projection): JSONValue {
  if (Array.isArray(value))
    return value.map((item: JSONValue) => project(item, projection));
  if (!isJsonObject(value)) return value;
  if (
    projection.offset + projection.images.length + projection.dropped <
    MAX_PROJECTED_SANDBOX_IMAGES
  ) {
    const image = imageBlock(value);
    if (image) {
      const { data: _data, ...rest } = value;
      return { ...rest, attachment: attach(image, projection) };
    }
    const resource = value.type === 'resource' ? value.resource : undefined;
    if (isJsonObject(resource)) {
      const blob = imageData(resource.blob, resource.mimeType);
      if (blob) {
        const { blob: _blob, ...rest } = resource;
        return {
          ...value,
          resource: { ...rest, attachment: attach(blob, projection) },
        };
      }
    }
  }
  // A null prototype keeps an own "__proto__" key as data.
  const result: Record<string, JSONValue> = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) result[key] = project(item, projection);
  }
  return result;
}

/** Returns the attachment number, or a marker once the history budget is spent. */
function attach(
  image: { mediaType: string; data: string },
  projection: Projection,
): number | string {
  if (projection.offset + projection.images.length >= projection.limit) {
    projection.dropped += 1;
    return OMITTED_ATTACHMENT;
  }
  projection.images.push(image);
  return projection.offset + projection.images.length;
}

function imageBlock(
  value: JsonObject,
): { mediaType: string; data: string } | null {
  if (value.type !== 'image') return null;
  return imageData(value.data, value.mimeType);
}

function imageData(
  data: JSONValue | undefined,
  mimeType: JSONValue | undefined,
): { mediaType: string; data: string } | null {
  if (typeof data !== 'string' || typeof mimeType !== 'string') return null;
  const mediaType = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!/^image\/[a-z0-9.+-]+$/.test(mediaType)) return null;
  const compact = data.replaceAll(/\s/g, '');
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64.test(compact))
    return null;
  return { mediaType, data: compact };
}
