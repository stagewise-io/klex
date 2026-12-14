import type { FilePart, ImagePart, ModelMessage } from 'ai';

import { isReadableInlineMedia } from '../../utils/outgoing-request-guard';

/** Normalize SDK/MCP tool media into ordinary input parts without serializing payloads. */
export function projectToolMedia(
  value: unknown,
  includeRemote = false,
): FilePart | ImagePart | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  if (item.type === 'image-url' && typeof item.url === 'string') {
    try {
      return { type: 'image', image: new URL(item.url) };
    } catch {
      return null;
    }
  }
  const mediaType = item.mediaType ?? item.mimeType;
  if (typeof mediaType !== 'string') return null;
  if (
    ![
      'file',
      'file-data',
      'file-url',
      'image-data',
      'image-url',
      'audio',
      'image',
    ].includes(String(item.type))
  )
    return null;
  if (typeof item.data === 'string' || item.data instanceof Uint8Array) {
    return { type: 'file', mediaType, data: item.data };
  }
  if (typeof item.url === 'string') {
    try {
      return { type: 'file', mediaType, data: new URL(item.url) };
    } catch {
      return null;
    }
  }
  if (
    typeof item.data === 'object' &&
    item.data !== null &&
    'type' in item.data &&
    (item.data as { type?: unknown }).type === 'url'
  )
    return includeRemote
      ? ({ type: 'file', mediaType, data: item.data } as FilePart)
      : null;
  if (item.type === 'file' && item.data !== undefined)
    return { ...(value as FilePart) };
  return null;
}

/** Unwrap only recognized tool envelopes, never arbitrary result/metadata fields. */
function toolContent(output: unknown): unknown[] {
  const seen = new Set<unknown>();
  while (output && typeof output === 'object' && !seen.has(output)) {
    seen.add(output);
    const envelope = output as Record<string, unknown>;
    if (Array.isArray(envelope.content)) return envelope.content;
    if (envelope.type === 'content' && Array.isArray(envelope.value))
      return envelope.value;
    if (envelope.type !== 'json' && envelope.type !== 'error-json') break;
    output = envelope.value;
  }
  return [];
}

/**
 * Collect only media; the history view remains the authority for safe
 * transcript text. Media that cannot be decoded is left out without a note,
 * because a provider rejects the whole request for it; the transcript keeps
 * its usual media placeholder.
 */
export function collectMedia(
  messages: readonly ModelMessage[],
): Array<FilePart | ImagePart> {
  const media: Array<FilePart | ImagePart> = [];
  const add = (part: FilePart | ImagePart) => {
    if (isReadableInlineMedia(part)) media.push(part);
  };
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'file' || part.type === 'image') add(part);
      if (part.type !== 'tool-result' || part.toolName === 'readAttachment')
        continue;
      for (const item of toolContent(part.output)) {
        const projected = projectToolMedia(item);
        if (projected) add(projected);
      }
    }
  }
  return media;
}
