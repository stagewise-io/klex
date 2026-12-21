import type { JsonMigration } from '@/local-data';

import { configV18Schema } from './v18';
import { configV19Schema } from './v19';
export const configV18ToV19: JsonMigration = {
  from: 18,
  to: 19,
  name: 'add-neon-ai-gateway-provider',
  up: (value) => {
    configV18Schema.parse(value);
    const next = structuredClone(value);
    configV19Schema.parse(next);
    return next;
  },
};
