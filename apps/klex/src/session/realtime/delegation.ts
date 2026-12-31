import z from 'zod';

import type {
  InteractionToolDescriptor,
  InteractionUpdateEnvelope,
  RealtimeDelivery,
} from '@/session/interaction';

export const delegationSchema = z.object({
  intent: z.enum(['task', 'correction', 'cancel']),
  text: z.string().trim().min(1).max(16_000),
  requestId: z.string().min(1).max(512).optional(),
  revision: z.number().int().positive().optional(),
});

export const DELEGATION_TOOL: InteractionToolDescriptor = {
  name: 'act',
  description:
    'Hands work to your full agent with access to all tools and integrations in this session. Pass the specific request and relevant caller context, not execution-tool names. For correction/cancel supply current requestId and revision. Returns acceptance and request identity; the result arrives separately.',
  inputSchema: z.toJSONSchema(delegationSchema),
};

// Without it, voice models answer status questions from the receipt alone.
export const DELEGATION_RECEIPT_NOTE =
  'Not done yet. Status checks and changes go through act.';

export function deliveryEnvelope(
  update: RealtimeDelivery,
): InteractionUpdateEnvelope {
  return {
    sequence: update.sequence,
    eventId: update.eventId,
    requestResponse: update.delivery !== 'silent',
    modelText: JSON.stringify({
      requestId: update.requestId,
      revision: update.revision,
      kind: update.kind,
      facts: update.text,
    }),
    event: {
      sourceEnv: 'default-session',
      urgency: 1,
      context: {
        sourceEnv: 'default-session',
        metadata: { kind: 'voice-facts' },
        content: [{ type: 'text', text: update.text }],
      },
    },
  };
}
