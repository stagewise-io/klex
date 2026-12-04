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
  name: 'think',
  description:
    'Submit a specific question or caller intent to your internal thinking/action engine. Include relevant caller context, not execution-tool names. For correction/cancel supply current requestId and revision. Returns acceptance and request identity; answer arrives separately.',
  inputSchema: z.toJSONSchema(delegationSchema),
};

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
