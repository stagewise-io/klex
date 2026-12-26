import type { JsonMigration } from '@/local-data';

import { configV19Schema } from './v19';
import { configV20Schema } from './v20';

/** Adds no data: an absent `defaultContextSize` keeps the 200,000 guess. */
export const configV19ToV20: JsonMigration = {
  from: 19,
  to: 20,
  name: 'add-default-context-size',
  up: (value) => {
    configV19Schema.parse(value);
    const next = structuredClone(value);
    configV20Schema.parse(next);
    return next;
  },
};
