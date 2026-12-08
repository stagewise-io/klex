import type { JsonMigration } from '@/local-data';

import { configV16Schema } from './v16';
import { configV17Schema } from './v17';

// Schema 17 only adds an optional MCP server `addedAt`. Every valid schema-16
// payload is a valid schema-17 payload; the bump blocks strict older readers.
export const configV16ToV17: JsonMigration = {
  from: 16,
  to: 17,
  name: 'add-mcp-server-added-at',
  up: (value) => {
    configV16Schema.parse(value);
    const next = structuredClone(value);
    configV17Schema.parse(next);
    return next;
  },
};
