import { configV15Schema } from './v15';
import { preservingSchema } from './validation';
export const configV15 = {
  version: 15,
  schema: preservingSchema((value) => configV15Schema.parse(value)),
};
