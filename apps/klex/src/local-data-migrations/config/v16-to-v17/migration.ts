import type { JsonMigration } from '@/local-data';

import { configV16Schema } from './v16';
import { configV17Schema } from './v17';
export const configV16ToV17: JsonMigration = {
  from: 16,
  to: 17,
  name: 'add-klex-cloud-google-generative',
  up: (value) => {
    configV16Schema.parse(value);
    const next = structuredClone(value);
    configV17Schema.parse(next);
    return next;
  },
};
