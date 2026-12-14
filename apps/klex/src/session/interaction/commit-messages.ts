import { createDataPart } from '@/session/chat/extensions/extension-api';
import { detailResultSchema } from '@/session/chat/extensions/memory/loading';
import { parseRecallAnswer } from '@/session/chat/extensions/memory/recall';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import type { ContextDataUIPart } from '@/session/inbox';

import type { RealtimeCommitEvent } from './types';

/**
 * Source environment recorded on canonical history entries that were
 * produced by a leased realtime interaction.
 */
export const REALTIME_SOURCE_ENV = 'realtime-voice';

function contextMessage(
  id: string,
  metadata: ContextDataUIPart['metadata'],
  text: string,
): ExtendedUIMessage {
  return {
    id,
    role: 'user',
    parts: [
      {
        type: 'data-context',
        data: {
          sourceEnv: REALTIME_SOURCE_ENV,
          metadata,
          content: [{ type: 'text', text }],
        },
      },
    ],
  };
}

/**
 * Projects a realtime commit event onto canonical chat history.
 *
 * Everything said or done on the call becomes a context entry. Chat acts on
 * delegations, not on speech, and a spoken assistant turn saved as an
 * assistant message would end Chat's turn mid-tool-loop: the step loop treats
 * a trailing text-only assistant message as a finished answer.
 */
export function toCanonicalMessage(
  event: RealtimeCommitEvent,
): ExtendedUIMessage {
  switch (event.type) {
    case 'user-transcript':
    case 'assistant-transcript': {
      const speaker = event.type === 'user-transcript' ? 'user' : 'assistant';
      return contextMessage(
        event.eventId,
        {
          kind: 'realtime-transcript',
          timestamp: event.timestamp,
          speaker,
          ...(event.interrupted && { interrupted: true }),
        },
        `[Realtime ${speaker} transcript${event.interrupted ? ', interrupted' : ''}]\n${event.text}`,
      );
    }
    case 'session-started':
      return contextMessage(
        event.eventId,
        { kind: 'realtime-session-started', timestamp: event.timestamp },
        'A realtime voice call started. Spoken turns are appended to this conversation.',
      );
    case 'session-ended':
      return contextMessage(
        event.eventId,
        {
          kind: 'realtime-session-ended',
          timestamp: event.timestamp,
          ...(event.reason !== undefined && { reason: event.reason }),
        },
        `The realtime voice call ended${event.reason ? ` (${event.reason})` : ''}.`,
      );
    case 'approximate-transcript-group':
      return contextMessage(
        event.eventId,
        {
          kind: 'realtime-approximate-transcript',
          timestamp: event.timestamp,
          provider: 'gpt-live',
          speaker: event.speaker,
          startMs: event.startMs,
          endMs: event.endMs,
          groupingPolicy: 'provider-grouped-time-interval',
          approximate: true,
        },
        `[Approximate ${event.speaker} realtime transcript, ${event.startMs}-${event.endMs} ms]\n${event.text}`,
      );
    case 'tool-call':
      return contextMessage(
        event.eventId,
        {
          kind: 'realtime-tool-call',
          timestamp: event.timestamp,
          toolName: event.request.name,
          executionId: event.request.executionId,
        },
        `Tool ${event.request.name} was called during the call with input ${JSON.stringify(event.request.input)}.`,
      );
    case 'tool-result': {
      const recall =
        event.result.status === 'success' &&
        event.result.toolName === 'recallFromMemory'
          ? parseRecallAnswer(event.result.output)
          : null;
      if (recall)
        return {
          id: event.eventId,
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'recallFromMemory',
              toolCallId: event.result.executionId,
              state: 'output-available',
              input: {},
              output: recall,
            },
          ],
        };
      // Section reads must remain structured so the next context assembly can
      // refresh the subscription and apply the same bounded detail renderer.
      const detail =
        event.result.status === 'success' &&
        event.result.toolName === 'readMemorySection'
          ? detailResultSchema.safeParse(event.result.output)
          : null;
      if (detail?.success)
        return {
          id: event.eventId,
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'readMemorySection',
              toolCallId: event.result.executionId,
              state: 'output-available',
              input: {
                filename: detail.data.filename,
                sectionName: detail.data.sectionName,
              },
              output: detail.data,
            },
          ],
        };
      const message = contextMessage(
        event.eventId,
        {
          kind: 'realtime-tool-result',
          timestamp: event.timestamp,
          executionId: event.result.executionId,
          status: event.result.status,
        },
        event.result.status === 'success'
          ? `Tool result: ${JSON.stringify(event.result.output)}`
          : `Tool failed (${event.result.code}): ${event.result.error}`,
      );
      if (event.result.mcpInvocations?.length)
        message.parts.push(
          createDataPart(
            'mcpInvocations',
            event.result.mcpInvocations,
          ) as ExtendedUIMessage['parts'][number],
        );
      return message;
    }
  }
}
