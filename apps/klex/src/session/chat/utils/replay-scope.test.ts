import { describe, expect, it } from 'vitest';

import type { ExtendedUIMessage, MessageProducer } from '../message-types';
import { scopeReplayToProducer, stampMessageProducer } from './replay-scope';

const terra: MessageProducer = { providerId: 'cloud', modelId: 'terra' };
const sol: MessageProducer = { providerId: 'cloud', modelId: 'sol' };

const assistant = (
  parts: unknown[],
  producer?: MessageProducer,
): ExtendedUIMessage =>
  ({
    id: 'a',
    role: 'assistant',
    parts,
    ...(producer !== undefined && { metadata: { producer } }),
  }) as ExtendedUIMessage;

const replayed = () => [
  { type: 'step-start' },
  {
    type: 'reasoning',
    text: 'thinking',
    providerMetadata: {
      'klex-cloud': { itemId: 'rs_1', reasoningEncryptedContent: 'cipher' },
    },
  },
  {
    type: 'text',
    text: 'answer',
    providerMetadata: {
      'klex-cloud': { itemId: 'msg_1' },
      other: { note: 'kept' },
    },
  },
  {
    type: 'dynamic-tool',
    toolName: 'lookup',
    toolCallId: 'call_1',
    state: 'output-available',
    input: {},
    output: 'ok',
    callProviderMetadata: {
      'klex-cloud': { itemId: 'fc_1', parallelToolCall: true },
    },
  },
];

const scoped = [
  { type: 'step-start' },
  {
    type: 'text',
    text: 'answer',
    providerMetadata: { other: { note: 'kept' } },
  },
  {
    type: 'dynamic-tool',
    toolName: 'lookup',
    toolCallId: 'call_1',
    state: 'output-available',
    input: {},
    output: 'ok',
    callProviderMetadata: { 'klex-cloud': { parallelToolCall: true } },
  },
];

describe('scopeReplayToProducer', () => {
  it('keeps reasoning and item ids for the producing model', () => {
    const messages = [assistant(replayed(), terra)];
    expect(scopeReplayToProducer(messages, terra)[0]).toBe(messages[0]);
  });

  it.each([
    ['another model', sol, terra],
    ['another provider', { ...terra, providerId: 'direct' }, terra],
    ['a message without a recorded producer', terra, undefined],
    ['a realtime lease', null, terra],
  ] as const)(
    'drops reasoning and item ids when replaying to %s',
    (_name, target, producer) => {
      const original = assistant(replayed(), producer);
      const before = structuredClone(original);
      const [result] = scopeReplayToProducer([original], target);
      expect(result!.parts).toEqual(scoped);
      expect(original).toEqual(before);
    },
  );

  it('drops a foreign message left with nothing but step boundaries', () => {
    const user = { id: 'u', role: 'user', parts: [] } as ExtendedUIMessage;
    const messages = [
      user,
      assistant([{ type: 'step-start' }, { type: 'reasoning', text: 'r' }]),
    ];
    expect(scopeReplayToProducer(messages, sol)).toEqual([user]);
  });

  it('returns foreign messages without replay state unchanged', () => {
    const message = assistant([{ type: 'text', text: 'plain' }]);
    expect(scopeReplayToProducer([message], sol)[0]).toBe(message);
  });
});

describe('stampMessageProducer', () => {
  it('records only the provider and model ids', () => {
    const message = assistant([]);
    stampMessageProducer(message, {
      ...terra,
      providerType: 'klex-cloud',
    } as MessageProducer);
    expect(message.metadata).toEqual({ producer: terra });
  });
});
