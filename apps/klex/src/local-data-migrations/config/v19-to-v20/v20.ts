import { z } from 'zod';

import { configV19OutputSchema } from './v19';

/** Schema 20 adds the optional per-bot guess for unknown model windows. */
export const configV20OutputSchema = configV19OutputSchema.extend({
  defaultContextSize: z.number().int().min(16_384).max(10_000_000).optional(),
});
// Persisted validation requires configVersion.
export const configV20Schema = configV20OutputSchema
  .extend({
    configVersion: z.literal(2),
    aiDisclosure: z.boolean().default(false),
  })
  .strict();
export type ConfigV20 = z.infer<typeof configV20OutputSchema>;
