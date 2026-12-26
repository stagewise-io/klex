import type { JsonMigration } from '@/local-data';

import { configV17Schema } from './v17';
import { configV18Schema } from './v18';

export const configV17ToV18: JsonMigration = {
  from: 17,
  to: 18,
  name: 'add-ai-disclosure',
  up: (value) => {
    configV17Schema.parse(value);
    const next = structuredClone(value);
    const parsed = configV18Schema.parse(next);
    next.aiDisclosure = parsed.aiDisclosure;
    return next;
  },
};
