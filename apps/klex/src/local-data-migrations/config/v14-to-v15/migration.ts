import type { JsonMigration } from '@/local-data';

import { configV14Schema } from './v14';
import { configV15Schema } from './v15';
export const configV14ToV15: JsonMigration = {
  from: 14,
  to: 15,
  name: 'add-mcp-server-approval-policy',
  up: (value) => {
    configV14Schema.parse(value);
    const next = structuredClone(value);
    configV15Schema.parse(next);
    return next;
  },
};
