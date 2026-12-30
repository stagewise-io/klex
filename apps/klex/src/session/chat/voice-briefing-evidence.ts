import z from 'zod';

import type { InteractionLeaseRequest } from '@/session/interaction';

import type { DataPartTransformers } from './extensions/extension-api';
import { materializeMemories } from './extensions/memory/loading';
import type { ExtendedUIMessage } from './message-types';
import { createHistoryView } from './utils/history-view';

export function createCallerContext(
  request: InteractionLeaseRequest,
): ExtendedUIMessage {
  return {
    id: `realtime:${request.namespace}:${request.externalSessionId}:context`,
    role: 'user',
    parts: [
      {
        type: 'data-context',
        data: {
          sourceEnv: request.namespace,
          metadata: {
            origin: 'events',
            data: z.json().parse(request.externalContext?.metadata ?? {}),
          },
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                callId: request.externalSessionId,
                context: request.externalContext ?? null,
              }),
            },
          ],
        },
      },
    ],
  };
}

/** Bound caller matches and recent history independently. Always-loaded memory is supplied separately. */
export function renderVoiceBriefingEvidence(
  history: ExtendedUIMessage[],
  callerContext: ExtendedUIMessage,
  transformers: DataPartTransformers,
): { memory: string; text: string } {
  const presented = materializeMemories(structuredClone(history), undefined, {
    omitAlways: true,
  });
  const memory = createHistoryView({
    filter: {
      text: { roles: ['user'], limit: { max: 4_000, truncate: 'end' } },
      reasoning: false,
      tools: false,
      context: false,
      summary: false,
    },
    budget: { keep: 'newest', maxCharacters: 5_000 },
  }).render(
    materializeMemories([structuredClone(callerContext)], undefined, {
      omitAlways: true,
    }).filter((message) => message.id.endsWith('/memory-context')),
  ).text;
  const text = createHistoryView({
    filter: {
      text: {
        roles: ['user', 'assistant'],
        limit: { max: 500, truncate: 'end' },
      },
      reasoning: false,
      tools: { input: false, output: false, error: false },
      context: {
        metadata: false,
        text: { max: 300, truncate: 'end' },
        resources: 'placeholder',
        media: 'placeholder',
      },
      summary: {
        key: 'context-summary',
        limit: { max: 800, truncate: 'end' },
      },
      dataParts: {
        keys: ['todos'],
        limit: { max: 500, truncate: 'end' },
      },
    },
    transformers,
    budget: { keep: 'newest', maxCharacters: 5_000 },
  }).render(
    presented.filter(
      (message) =>
        message.id !== callerContext.id &&
        !message.id.endsWith('/memory-context'),
    ),
  ).text;
  return { memory, text };
}
