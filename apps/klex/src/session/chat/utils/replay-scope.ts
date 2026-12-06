import type { ExtendedUIMessage, MessageProducer } from '../message-types';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const METADATA_FIELDS = [
  'providerMetadata',
  'callProviderMetadata',
  'resultProviderMetadata',
] as const;

/** Records which configured provider and model produced an assistant message. */
export function stampMessageProducer(
  message: ExtendedUIMessage,
  producer: MessageProducer,
): void {
  message.metadata = {
    ...message.metadata,
    producer: { providerId: producer.providerId, modelId: producer.modelId },
  };
}

function isSameProducer(
  recorded: MessageProducer | undefined,
  target: MessageProducer | null,
): boolean {
  return (
    recorded !== undefined &&
    target !== null &&
    recorded.providerId === target.providerId &&
    recorded.modelId === target.modelId
  );
}

function withoutItemIds(
  metadata: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {};
  for (const [namespace, options] of Object.entries(metadata)) {
    if (!isRecord(options) || options.itemId === undefined) {
      result[namespace] = options;
      continue;
    }
    const { itemId: _itemId, ...rest } = options;
    if (Object.keys(rest).length > 0) result[namespace] = rest;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function scopePart(
  part: ExtendedUIMessage['parts'][number],
): ExtendedUIMessage['parts'] {
  if (part.type === 'reasoning') return [];
  const record = part as unknown as Record<string, unknown>;
  if (record.type === 'custom' && record.kind === 'openai.compaction')
    return [];
  let copy: Record<string, unknown> | null = null;
  for (const field of METADATA_FIELDS) {
    const metadata = record[field];
    if (
      !isRecord(metadata) ||
      !Object.values(metadata).some(
        (options) => isRecord(options) && options.itemId !== undefined,
      )
    )
      continue;
    copy ??= { ...record };
    const stripped = withoutItemIds(metadata);
    if (stripped === undefined) delete copy[field];
    else copy[field] = stripped;
  }
  return [(copy ?? part) as ExtendedUIMessage['parts'][number]];
}

/**
 * Reasoning items and Responses item ids are only meaningful to the model
 * (and deployment) that produced them; replaying them elsewhere can fail the
 * whole request. Returns `messages` with reasoning parts and item ids removed
 * from every assistant message not produced by `target`. Messages without a
 * recorded producer count as foreign. Visible text and tool calls stay.
 * Does not mutate its input.
 */
export function scopeReplayToProducer(
  messages: ExtendedUIMessage[],
  target: MessageProducer | null,
): ExtendedUIMessage[] {
  return messages.flatMap((message) => {
    if (
      message.role !== 'assistant' ||
      isSameProducer(message.metadata?.producer, target)
    )
      return [message];
    let changed = false;
    const parts = message.parts.flatMap((part) => {
      const scoped = scopePart(part);
      if (scoped.length !== 1 || scoped[0] !== part) changed = true;
      return scoped;
    });
    if (!changed) return [message];
    if (!parts.some((part) => part.type !== 'step-start')) return [];
    return [{ ...message, parts }];
  });
}
