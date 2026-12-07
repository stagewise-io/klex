import type { JsonMigration } from '@/local-data';

import { configV15Schema } from './v15';
import { configV16Schema } from './v16';
export const configV15ToV16: JsonMigration = {
  from: 15,
  to: 16,
  name: 'add-diagnostics-access-override',
  up: (value) => {
    configV15Schema.parse(value);
    const next = structuredClone(value);
    configV16Schema.parse(next);
    return next;
  },
};
